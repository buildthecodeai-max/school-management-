import "server-only";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import { effectiveSetting, effectiveSettingInt } from "@/lib/settings";
import { LATE_FEE_HEAD_CODE, lateFeeApplies } from "@/lib/late-fees";
import { formatMoney } from "@/lib/money";

export interface LateFeeCandidate {
  invoiceId: string;
  number: string;
  studentName: string;
  periodLabel: string;
  dueDate: Date;
  balance: number;
  daysLate: number;
}

export interface LateFeePreview {
  feeCents: number;
  graceDays: number;
  candidates: LateFeeCandidate[];
  total: number;
}

// Which invoices of one campus would be charged right now. Invoices under an
// active payment plan are left alone: the school has already agreed new terms.
export async function previewLateFees(
  tenantId: string,
  campusId: string,
  now = new Date(),
): Promise<LateFeePreview> {
  const [feeCents, graceDays] = await Promise.all([
    effectiveSettingInt(tenantId, campusId, "fees.lateFeeCents"),
    effectiveSettingInt(tenantId, campusId, "fees.graceperiodDays"),
  ]);
  if (feeCents <= 0) return { feeCents, graceDays, candidates: [], total: 0 };

  const invoices = await prisma.invoice.findMany({
    where: {
      tenantId,
      campusId,
      status: { in: ["OPEN", "PARTIAL"] },
      balance: { gt: 0 },
      lateFeeAppliedAt: null,
      dueDate: { lt: now }, // coarse prefilter; the grace period is applied below
    },
    include: { student: { include: { person: true } } },
    orderBy: { dueDate: "asc" },
  });
  const planned = new Set(
    (
      await prisma.paymentPlan.findMany({
        // A plan excuses the invoice only while it is being kept: once an instalment is unpaid past the grace period, the late fee applies again.
        where: {
          tenantId,
          status: "ACTIVE",
          invoiceId: { in: invoices.map((i) => i.id) },
          installments: { none: { status: { not: "PAID" }, dueDate: { lt: new Date(now.getTime() - graceDays * 86_400_000) } } },
        },
        select: { invoiceId: true },
      })
    ).map((p) => p.invoiceId),
  );

  const candidates = invoices
    .filter((i) => !planned.has(i.id) && lateFeeApplies(i, now, graceDays, feeCents))
    .map((i) => ({
      invoiceId: i.id,
      number: i.number,
      studentName: `${i.student.person.firstName} ${i.student.person.lastName}`,
      periodLabel: i.periodLabel,
      dueDate: i.dueDate,
      balance: i.balance,
      daysLate: Math.floor((now.getTime() - i.dueDate.getTime()) / 86_400_000),
    }));
  return { feeCents, graceDays, candidates, total: candidates.length * feeCents };
}

// Charges one invoice. The conditional update is the claim: it succeeds for
// exactly one caller, so a stale preview or an overlapping run cannot add the
// fee twice. Returns false when the invoice was already charged, paid or voided.
export async function chargeLateFee(o: {
  tenantId: string;
  invoiceId: string;
  feeHeadId: string;
  feeCents: number;
  dueDate: Date;
  now: Date;
}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const claim = await tx.invoice.updateMany({
      where: { id: o.invoiceId, tenantId: o.tenantId, lateFeeAppliedAt: null, status: { in: ["OPEN", "PARTIAL"] }, balance: { gt: 0 } },
      data: { lateFeeAppliedAt: o.now, subtotal: { increment: o.feeCents }, total: { increment: o.feeCents }, balance: { increment: o.feeCents } },
    });
    if (claim.count === 0) return false;
    await tx.invoiceLine.create({
      data: { tenantId: o.tenantId, invoiceId: o.invoiceId, feeHeadId: o.feeHeadId, description: `Late fee (due ${o.dueDate.toISOString().slice(0, 10)})`, amount: o.feeCents },
    });
    return true;
  });
}

export type ApplyLateFeesResult =
  | { ok: true; charged: number; skipped: number; total: number }
  | { ok: false; error: string };

// Adds the late fee to every eligible invoice of one campus. Each invoice is
// claimed with a conditional update (lateFeeAppliedAt still null and still
// open with a balance), so overlapping runs charge it exactly once.
// `expected` binds a manual run to the count the person previewed.
export async function applyLateFees(opts: {
  tenantId: string;
  campusId: string;
  actorUserId: string | null;
  expected?: number;
  now?: Date;
}): Promise<ApplyLateFeesResult> {
  const now = opts.now ?? new Date();
  const preview = await previewLateFees(opts.tenantId, opts.campusId, now);
  if (preview.feeCents <= 0) return { ok: false, error: "Late fees are switched off for this campus (the late fee is 0)." };
  if (opts.expected !== undefined && opts.expected !== preview.candidates.length) {
    return {
      ok: false,
      error: `The list changed since you previewed it (${opts.expected} then, ${preview.candidates.length} now). Review the new preview and try again.`,
    };
  }

  const head = await prisma.feeHead.upsert({
    where: { tenantId_code: { tenantId: opts.tenantId, code: LATE_FEE_HEAD_CODE } },
    create: { tenantId: opts.tenantId, code: LATE_FEE_HEAD_CODE, name: "Late fee", category: "OTHER" },
    update: {},
  });

  const fee = preview.feeCents;
  const charged: LateFeeCandidate[] = [];
  for (const c of preview.candidates) {
    const done = await chargeLateFee({ tenantId: opts.tenantId, invoiceId: c.invoiceId, feeHeadId: head.id, feeCents: fee, dueDate: c.dueDate, now });
    if (done) charged.push(c);
  }

  if (charged.length > 0) {
    await audit({
      tenantId: opts.tenantId,
      actorUserId: opts.actorUserId,
      action: "fee.late_fee.applied",
      targetType: "Campus",
      targetId: opts.campusId,
      campusId: opts.campusId,
      scopeType: "CAMPUS",
      metadata: { invoices: charged.length, feeCents: fee, total: charged.length * fee, automatic: opts.actorUserId === null },
    });

    // Tell the financially responsible guardians, once per invoice.
    const links = await prisma.guardianRelationship.findMany({
      where: {
        tenantId: opts.tenantId,
        financiallyResponsible: true,
        receivesNotifications: true,
        student: { invoices: { some: { id: { in: charged.map((c) => c.invoiceId) } } } },
      },
      include: { guardian: { include: { person: { include: { user: true } } } } },
    });
    for (const c of charged) {
      const inv = await prisma.invoice.findUnique({ where: { id: c.invoiceId }, select: { studentId: true } });
      for (const l of links.filter((x) => x.studentId === inv?.studentId)) {
        const user = l.guardian.person.user;
        if (!user) continue;
        await notify({
          tenantId: opts.tenantId,
          recipientUserId: user.id,
          category: "FINANCE",
          title: `Late fee added — invoice ${c.number}`,
          body: `Invoice ${c.number} for ${c.studentName} was due ${c.dueDate.toLocaleDateString()} and is still unpaid, so a late fee of ${formatMoney(fee)} was added. Please pay or contact the school office.`,
          relatedType: "finance",
          relatedId: c.invoiceId,
          dedupeKey: `late-fee:${c.invoiceId}`,
        });
      }
    }
  }

  return { ok: true, charged: charged.length, skipped: preview.candidates.length - charged.length, total: charged.length * fee };
}

// Whether a campus has opted in to automatic late fees.
export async function autoLateFeesEnabled(tenantId: string, campusId: string): Promise<boolean> {
  return (await effectiveSetting(tenantId, campusId, "fees.lateFeeAutoApply")) === "1";
}
