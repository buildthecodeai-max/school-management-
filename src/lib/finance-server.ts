import "server-only";
import { prisma } from "./db";
import { Prisma } from "@prisma/client";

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
  await syncPaymentPlan(tx, invoiceId, balance);
  return balance;
}

// A payment plan is just a schedule agreed for what was owed when it was made, so
// its progress is worked out from the invoice rather than tracked separately:
// whatever has been paid off since then fills the instalments, oldest first. It is
// complete when the invoice is, and open again if a payment is reversed.
export async function syncPaymentPlan(tx: Prisma.TransactionClient, invoiceId: string, balance: number) {
  const plans = await tx.paymentPlan.findMany({ where: { invoiceId, status: { in: ["ACTIVE", "COMPLETED"] } }, include: { installments: { orderBy: { dueDate: "asc" } } } });
  for (const plan of plans) {
    let left = Math.min(Math.max(plan.totalAmount - balance, 0), plan.totalAmount);
    const paidTotal = left;
    for (const i of plan.installments) {
      const paid = Math.min(left, i.amount);
      left -= paid;
      const status = paid >= i.amount ? "PAID" : "PENDING";
      if (paid !== i.paidAmount || status !== i.status) await tx.paymentPlanInstallment.update({ where: { id: i.id }, data: { paidAmount: paid, status } });
    }
    const status = balance === 0 ? "COMPLETED" : "ACTIVE";
    if (paidTotal !== plan.paidAmount || status !== plan.status) await tx.paymentPlan.update({ where: { id: plan.id }, data: { paidAmount: paidTotal, status } });
  }
}
