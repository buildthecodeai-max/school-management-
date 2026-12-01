import "server-only";
import { prisma } from "./db";
import { Prisma } from "@prisma/client";

// Compute one student's invoice figures from a fee structure + their discount.
export function computeInvoiceFromStructure(
  lines: { amount: number; feeHead: { taxRatePct: number } }[],
  discountPct: number,
) {
  const subtotal = lines.reduce((s, l) => s + l.amount, 0);
  const taxTotal = lines.reduce(
    (s, l) => s + Math.round((l.amount * l.feeHead.taxRatePct) / 100),
    0,
  );
  const discountTotal = Math.round((subtotal * discountPct) / 100);
  const total = subtotal - discountTotal + taxTotal;
  return { subtotal, taxTotal, discountTotal, total };
}

export interface BillingPreviewRow {
  studentId: string;
  name: string;
  admissionNumber: string;
  discountPct: number;
  total: number;
  alreadyInvoiced: boolean;
}

// Resolve eligible students for a fee structure and compute their invoices,
// flagging any already invoiced for the given period (idempotency preview).
export async function resolveBillingPreview(
  tenantId: string,
  feeStructureId: string,
  periodLabel: string,
): Promise<{ rows: BillingPreviewRow[]; structure: { id: string; name: string; campusId: string; gradeLevelId: string | null } } | null> {
  const structure = await prisma.feeStructure.findFirst({
    where: { id: feeStructureId, tenantId },
    include: { lines: { include: { feeHead: true } } },
  });
  if (!structure) return null;

  const enrollments = await prisma.enrollment.findMany({
    where: {
      tenantId,
      status: "ACTIVE",
      campusId: structure.campusId,
      ...(structure.gradeLevelId ? { gradeLevelId: structure.gradeLevelId } : {}),
    },
    include: { student: { include: { person: true, feeAssignments: true } } },
  });

  const existing = await prisma.invoice.findMany({
    where: { tenantId, feeStructureId, periodLabel },
    select: { studentId: true },
  });
  const invoicedSet = new Set(existing.map((e) => e.studentId));

  const rows: BillingPreviewRow[] = enrollments.map((e) => {
    const assignment = e.student.feeAssignments.find(
      (a) => a.feeStructureId === feeStructureId,
    );
    const discountPct = assignment?.discountPct ?? 0;
    const { total } = computeInvoiceFromStructure(structure.lines, discountPct);
    return {
      studentId: e.student.id,
      name: `${e.student.person.firstName} ${e.student.person.lastName}`,
      admissionNumber: e.student.admissionNumber,
      discountPct,
      total,
      alreadyInvoiced: invoicedSet.has(e.student.id),
    };
  });

  return {
    rows,
    structure: {
      id: structure.id,
      name: structure.name,
      campusId: structure.campusId,
      gradeLevelId: structure.gradeLevelId,
    },
  };
}

// Next sequential document number for a tenant, e.g. INV-000042.
export async function nextInvoiceNumber(tenantId: string): Promise<number> {
  return (await prisma.invoice.count({ where: { tenantId } })) + 1;
}
// Counting rows is not enough on its own: if a payment is ever deleted (a student
// removed, say) the count falls behind the highest number and the next receipt
// would collide for ever. Use whichever is higher, the count or the latest suffix.
export async function nextPaymentNumber(tenantId: string): Promise<number> {
  const [count, last] = await Promise.all([
    prisma.payment.count({ where: { tenantId } }),
    prisma.payment.findFirst({ where: { tenantId }, orderBy: { createdAt: "desc" }, select: { number: true } }),
  ]);
  const suffix = last?.number.match(/(\d+)$/);
  return Math.max(count, suffix ? Number(suffix[1]) : 0) + 1;
}

function isReceiptNumberClash(e: unknown): boolean {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== "P2002") return false;
  const target = e.meta?.target;
  return Array.isArray(target) ? target.includes("number") : String(target ?? "").includes("number");
}

export interface PostedPayment {
  paymentId: string;
  number: string;
  applied: number;
  credit: number;
  invoices: number;
}

// Records a confirmed payment and allocates it to the student's open invoices on
// that campus, the preferred invoice first and then oldest due. Whatever is left
// stays on the payment as advance credit. The student's open invoices are locked
// for the transaction, so two payments arriving together each see the balance the
// other left rather than both paying the same amount off; a receipt-number clash
// between concurrent payments is retried with a fresh number.
export async function postPayment(o: {
  tenantId: string;
  campusId: string;
  studentId: string;
  method: Prisma.PaymentCreateInput["method"];
  amount: number;
  prefix: string;
  reference?: string | null;
  note?: string | null;
  collectedByUserId?: string | null;
  preferInvoiceId?: string | null;
}): Promise<PostedPayment> {
  for (let attempt = 0; ; attempt++) {
    try {
      const seq = await nextPaymentNumber(o.tenantId);
      return await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM invoices WHERE "tenantId" = ${o.tenantId} AND "studentId" = ${o.studentId} AND "campusId" = ${o.campusId} AND status IN ('OPEN', 'PARTIAL') ORDER BY "dueDate" FOR UPDATE`;
        const payment = await tx.payment.create({
          data: {
            tenantId: o.tenantId,
            campusId: o.campusId,
            studentId: o.studentId,
            number: rcpNo(seq, o.prefix),
            method: o.method,
            amount: o.amount,
            reference: o.reference ?? null,
            note: o.note ?? null,
            status: "CONFIRMED",
            collectedByUserId: o.collectedByUserId ?? null,
          },
        });
        const open = await tx.invoice.findMany({
          where: { tenantId: o.tenantId, studentId: o.studentId, campusId: o.campusId, status: { in: ["OPEN", "PARTIAL"] } },
          orderBy: { dueDate: "asc" },
        });
        open.sort((a, b) => Number(b.id === o.preferInvoiceId) - Number(a.id === o.preferInvoiceId));

        let remaining = o.amount;
        let invoices = 0;
        for (const inv of open) {
          if (remaining <= 0) break;
          const apply = Math.min(remaining, inv.balance);
          if (apply <= 0) continue;
          await tx.allocation.create({ data: { tenantId: o.tenantId, paymentId: payment.id, invoiceId: inv.id, amount: apply } });
          remaining -= apply;
          invoices++;
          await recomputeInvoice(tx, inv.id);
        }
        return { paymentId: payment.id, number: payment.number, applied: o.amount - remaining, credit: remaining, invoices };
      });
    } catch (e) {
      if (attempt < 4 && isReceiptNumberClash(e)) continue;
      throw e;
    }
  }
}

export function invNo(n: number, prefix = "INV"): string {
  return `${prefix}-${String(n).padStart(6, "0")}`;
}
export function rcpNo(n: number, prefix = "RCP"): string {
  return `${prefix}-${String(n).padStart(6, "0")}`;
}

// FEE-001: Splits a line total into installments based on installmentPlan or
// equal distribution over installmentCount months from baseDate.
export interface InstallmentSchedule {
  dueDate: Date;
  amount: number; // cents
  label: string; // e.g. "Installment 1/3"
}
export function buildInstallmentSchedule(
  lineAmount: number, // cents
  installmentCount: number,
  installmentPlan: unknown, // [{dueDate: ISO, pct: number}] | null
  baseDate: Date,
): InstallmentSchedule[] {
  if (installmentCount <= 1) return [];

  // Use explicit plan if provided and has the right number of entries
  if (Array.isArray(installmentPlan) && installmentPlan.length === installmentCount) {
    let remaining = lineAmount;
    return (installmentPlan as { dueDate: string; pct: number }[]).map((p, i) => {
      const isLast = i === installmentPlan.length - 1;
      const amount = isLast ? remaining : Math.round((lineAmount * p.pct) / 100);
      remaining -= amount;
      return { dueDate: new Date(p.dueDate), amount, label: `Installment ${i + 1}/${installmentCount}` };
    });
  }

  // Fall back to equal split, one installment per month from baseDate
  const amountEach = Math.floor(lineAmount / installmentCount);
  const remainder = lineAmount - amountEach * installmentCount;
  return Array.from({ length: installmentCount }, (_, i) => {
    const due = new Date(baseDate);
    due.setMonth(due.getMonth() + i);
    return {
      dueDate: due,
      amount: amountEach + (i === installmentCount - 1 ? remainder : 0),
      label: `Installment ${i + 1}/${installmentCount}`,
    };
  });
}

// Recompute an invoice's balance/status from its allocations and credit notes.
export async function recomputeInvoice(
  tx: Prisma.TransactionClient,
  invoiceId: string,
) {
  const inv = await tx.invoice.findUniqueOrThrow({
    where: { id: invoiceId },
    include: { allocations: true, creditNotes: true },
  });
  const paid = inv.allocations.reduce((s, a) => s + a.amount, 0);
  const credited = inv.creditNotes.reduce((s, c) => s + c.amount, 0);
  const balance = Math.max(0, inv.total - paid - credited);
  const status =
    balance === 0 ? "PAID" : balance < inv.total ? "PARTIAL" : "OPEN";
  await tx.invoice.update({
    where: { id: invoiceId },
    data: { balance, status },
  });
  return balance;
}
