import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import { effectiveSetting } from "@/lib/settings";
import { ENROLLED_STATUSES } from "@/lib/entitlements";
import { invNo } from "@/lib/finance-server";
import { INSTALLMENT_MARK, planInvoices } from "@/lib/billing-plan";

// A student counts as invoiced for a period when they have the plain invoice or
// any of its instalments ("Term 1 — Installment 2/3"). Checking only the plain
// label let a second run bill every instalment student all over again.
export function periodInvoiceFilter(periodLabel: string): Prisma.InvoiceWhereInput {
  return { OR: [{ periodLabel }, { periodLabel: { startsWith: `${periodLabel}${INSTALLMENT_MARK}` } }] };
}

export class BillingBlocked extends Error {}

type Db = Prisma.TransactionClient | typeof prisma;

export async function loadBillingStructure(db: Db, tenantId: string, feeStructureId: string) {
  return db.feeStructure.findFirst({ where: { id: feeStructureId, tenantId }, include: { lines: { include: { feeHead: true } } } });
}

// Active students on the structure's campus (and grade, when it names one),
// once each even if they hold two enrolment rows.
export async function loadBillable(db: Db, tenantId: string, structure: { campusId: string; gradeLevelId: string | null }) {
  const enrollments = await db.enrollment.findMany({
    where: {
      tenantId,
      status: { in: [...ENROLLED_STATUSES] },
      campusId: structure.campusId,
      ...(structure.gradeLevelId ? { gradeLevelId: structure.gradeLevelId } : {}),
    },
    include: {
      student: {
        include: {
          person: true,
          feeAssignments: true,
          guardianLinks: { where: { financiallyResponsible: true, receivesNotifications: true }, include: { guardian: { include: { person: { include: { user: true } } } } } },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  const seen = new Set<string>();
  return enrollments.filter((e) => (seen.has(e.studentId) ? false : (seen.add(e.studentId), true)));
}

export async function invoicedStudentIds(db: Db, tenantId: string, feeStructureId: string, periodLabel: string) {
  const rows = await db.invoice.findMany({ where: { tenantId, feeStructureId, ...periodInvoiceFilter(periodLabel) }, select: { studentId: true } });
  return new Set(rows.map((r) => r.studentId));
}

export function structureUsable(s: { active: boolean; effectiveFrom: Date; effectiveTo: Date | null }, now = new Date()) {
  return s.active && s.effectiveFrom <= now && (!s.effectiveTo || s.effectiveTo >= now);
}

// The next invoice number: the higher of the row count and the latest suffix, so
// deleted rows never make it fall behind. Callers hold the tenant's numbering lock.
async function nextInvoiceSeq(tx: Prisma.TransactionClient, tenantId: string) {
  const [count, last] = await Promise.all([
    tx.invoice.count({ where: { tenantId } }),
    tx.invoice.findFirst({ where: { tenantId }, orderBy: { createdAt: "desc" }, select: { number: true } }),
  ]);
  const suffix = last?.number.match(/(\d+)$/);
  return Math.max(count, suffix ? Number(suffix[1]) : 0) + 1;
}

export interface BillingPreviewRow {
  studentId: string;
  name: string;
  admissionNumber: string;
  discountPct: number;
  total: number;
  invoices: number;
  alreadyInvoiced: boolean;
}

// Who would be billed, and for how much, flagging students already invoiced for the period.
export async function resolveBillingPreview(
  tenantId: string,
  feeStructureId: string,
  periodLabel: string,
): Promise<{ rows: BillingPreviewRow[]; structure: { id: string; name: string; campusId: string; gradeLevelId: string | null; usable: boolean } } | null> {
  const structure = await loadBillingStructure(prisma, tenantId, feeStructureId);
  if (!structure) return null;
  const [enrollments, done] = await Promise.all([loadBillable(prisma, tenantId, structure), invoicedStudentIds(prisma, tenantId, feeStructureId, periodLabel)]);
  const rows = enrollments.map((e) => {
    const discountPct = e.student.feeAssignments.find((a) => a.feeStructureId === feeStructureId)?.discountPct ?? 0;
    const drafts = planInvoices(structure.lines, discountPct, periodLabel, new Date());
    return {
      studentId: e.studentId,
      name: `${e.student.person.firstName} ${e.student.person.lastName}`,
      admissionNumber: e.student.admissionNumber,
      discountPct,
      total: drafts.reduce((s, d) => s + d.total, 0),
      invoices: drafts.length,
      alreadyInvoiced: done.has(e.studentId),
    };
  });
  return { rows, structure: { id: structure.id, name: structure.name, campusId: structure.campusId, gradeLevelId: structure.gradeLevelId, usable: structureUsable(structure) } };
}

export interface BillingRunResult {
  runId: string;
  invoiceCount: number;
  totalAmount: number;
  students: number;
}

// Posts invoices for every student not yet invoiced for the period. Two people
// pressing the button together take turns on the school's invoice-numbering lock
// (which also keeps numbers unique), and the second finds the first's invoices and
// bills nobody twice. `expected` is
// the number of students the preview showed; if the list has changed since, nothing
// is posted and the user is asked to look again.
export async function postBilling(o: {
  tenantId: string;
  actorUserId: string;
  feeStructureId: string;
  periodLabel: string;
  dueDate: Date;
  expected?: number;
}): Promise<BillingRunResult> {
  const guardianNotices: { userId: string; invoiceId: string; studentName: string; total: number }[] = [];
  let campusId = "";

  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`invoice-number:${o.tenantId}`}))`;

      const structure = await loadBillingStructure(tx, o.tenantId, o.feeStructureId);
      if (!structure) throw new BillingBlocked("Fee structure not found.");
      if (!structureUsable(structure)) throw new BillingBlocked("This fee structure is not active, so it cannot be billed.");
      if (structure.lines.length === 0) throw new BillingBlocked("This fee structure has no fee lines.");
      campusId = structure.campusId;

      const [enrollments, done] = await Promise.all([
        loadBillable(tx, o.tenantId, structure),
        invoicedStudentIds(tx, o.tenantId, o.feeStructureId, o.periodLabel),
      ]);
      const todo = enrollments
        .filter((e) => !done.has(e.studentId))
        .map((e) => {
          const discountPct = e.student.feeAssignments.find((a) => a.feeStructureId === o.feeStructureId)?.discountPct ?? 0;
          return { e, drafts: planInvoices(structure.lines, discountPct, o.periodLabel, o.dueDate) };
        })
        .filter((x) => x.drafts.length > 0);
      if (o.expected !== undefined && todo.length !== o.expected)
        throw new BillingBlocked(`The list changed since the preview (${o.expected} students then, ${todo.length} now). Preview again to check it.`);

      const invPrefix = await effectiveSetting(o.tenantId, structure.campusId, "invoice.prefix");
      let seq = await nextInvoiceSeq(tx, o.tenantId);

      const run = await tx.billingRun.create({
        data: { tenantId: o.tenantId, campusId: structure.campusId, feeStructureId: o.feeStructureId, periodLabel: o.periodLabel, dueDate: o.dueDate, approvedByUserId: o.actorUserId },
      });

      let invoiceCount = 0, totalAmount = 0, students = 0;
      for (const { e, drafts } of todo) {
        students++;
        let firstInvoiceId = "";
        for (const d of drafts) {
          const inv = await tx.invoice.create({
            data: {
              tenantId: o.tenantId,
              campusId: structure.campusId,
              studentId: e.studentId,
              feeStructureId: o.feeStructureId,
              number: invNo(seq++, invPrefix),
              periodLabel: d.periodLabel,
              dueDate: d.dueDate,
              subtotal: d.subtotal,
              discountTotal: d.discountTotal,
              taxTotal: d.taxTotal,
              total: d.total,
              balance: d.total,
              status: "OPEN",
              sourceRunId: run.id,
              lines: { create: d.lines.map((l) => ({ tenantId: o.tenantId, feeHeadId: l.feeHeadId, description: l.description, amount: l.amount, taxAmount: l.taxAmount })) },
            },
          });
          firstInvoiceId ||= inv.id;
          invoiceCount++;
          totalAmount += d.total;
        }
        const gUser = e.student.guardianLinks[0]?.guardian.person.user;
        if (gUser)
          guardianNotices.push({ userId: gUser.id, invoiceId: firstInvoiceId, studentName: `${e.student.person.firstName} ${e.student.person.lastName}`, total: drafts.reduce((s, d) => s + d.total, 0) });
      }

      await tx.billingRun.update({ where: { id: run.id }, data: { invoiceCount, totalAmount } });
      return { runId: run.id, invoiceCount, totalAmount, students };
    },
    { timeout: 120_000, maxWait: 30_000 },
  );

  await audit({
    tenantId: o.tenantId,
    actorUserId: o.actorUserId,
    action: "fee.billing.post",
    targetType: "FeeStructure",
    targetId: o.feeStructureId,
    campusId,
    scopeType: "CAMPUS",
    metadata: { periodLabel: o.periodLabel, invoiceCount: result.invoiceCount, totalAmount: result.totalAmount, students: result.students, billingRunId: result.runId },
  });

  // Guardians are told once per student, however many instalment invoices they got.
  // A failed notice never undoes the invoices.
  for (const n of guardianNotices) {
    try {
      await notify({
        tenantId: o.tenantId,
        recipientUserId: n.userId,
        category: "FINANCE",
        title: `Invoice issued — ${o.periodLabel}`,
        body: `A fee invoice for ${n.studentName} has been issued. Please review the balance in the portal.`,
        relatedType: "finance",
        relatedId: n.invoiceId,
        dedupeKey: `invoice:${n.invoiceId}`,
      });
    } catch {
      /* the invoices stand; the guardian still sees them in the portal */
    }
  }
  return result;
}
