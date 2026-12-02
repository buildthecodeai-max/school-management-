"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser, canForCampus } from "@/lib/rbac";
import { audit } from "@/lib/audit";
import { formatMoney, toCents } from "@/lib/money";
import { refundableCredit } from "@/lib/refunds";
import { effectiveSetting } from "@/lib/settings";
import { ENROLLED_STATUSES } from "@/lib/entitlements";
import { applyCreditNote, AdjustmentBlocked, ADJUSTMENT_REQUEST_TYPE } from "@/lib/adjustments";
import { postBilling, BillingBlocked } from "@/lib/billing-run";
import {
  postPayment,
  recomputeInvoice,
} from "@/lib/finance-server";

export type FeeSetupState = { ok?: boolean; error?: string; message?: string };

const FEE_CATEGORIES = ["TUITION", "TRANSPORT", "MEALS", "LAB", "ACTIVITY", "EXAM", "OTHER"] as const;

function canConfigureFeeHeads(ctx: Awaited<ReturnType<typeof requireUser>>) {
  return ctx.hasOrgScope
    ? canForCampus(ctx, "fee.configure", "")
    : ctx.campusIds.some((campusId) => canForCampus(ctx, "fee.configure", campusId));
}

function cleanFeeHead(formData: FormData) {
  return {
    name: String(formData.get("name") ?? "").trim(),
    code: String(formData.get("code") ?? "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "-"),
    category: String(formData.get("category") ?? "OTHER"),
    taxRatePct: Number(formData.get("taxRatePct") ?? 0),
    glAccountCode: String(formData.get("glAccountCode") ?? "").trim() || null,
  };
}

export async function createFeeHead(_previous: FeeSetupState, formData: FormData): Promise<FeeSetupState> {
  const ctx = await requireUser();
  const input = cleanFeeHead(formData);
  if (!input.name || !input.code) return { error: "Name and code are required." };
  if (!FEE_CATEGORIES.includes(input.category as typeof FEE_CATEGORIES[number])) return { error: "Invalid fee category." };
  if (!Number.isInteger(input.taxRatePct) || input.taxRatePct < 0 || input.taxRatePct > 100) return { error: "Tax rate must be a whole number from 0 to 100." };
  if (!ctx.tenantId || !canConfigureFeeHeads(ctx)) return { error: "You do not have permission to configure fees." };
  const clash = await prisma.feeHead.findUnique({ where: { tenantId_code: { tenantId: ctx.tenantId, code: input.code } } });
  if (clash) return { error: `Fee head code ${input.code} already exists.` };
  const head = await prisma.feeHead.create({ data: { tenantId: ctx.tenantId, ...input, category: input.category as never } });
  await audit({ tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: "fee.head.created", targetType: "FeeHead", targetId: head.id, scopeType: "ORG", metadata: input });
  revalidatePath("/portal/fees/structures");
  return { ok: true, message: `${head.name} created.` };
}

export async function updateFeeHead(_previous: FeeSetupState, formData: FormData): Promise<FeeSetupState> {
  const ctx = await requireUser();
  const id = String(formData.get("feeHeadId") ?? "");
  const input = cleanFeeHead(formData);
  if (!input.name || !input.code) return { error: "Name and code are required." };
  if (!FEE_CATEGORIES.includes(input.category as typeof FEE_CATEGORIES[number]) || !Number.isInteger(input.taxRatePct) || input.taxRatePct < 0 || input.taxRatePct > 100) return { error: "Invalid fee-head configuration." };
  if (!ctx.tenantId || !canConfigureFeeHeads(ctx)) return { error: "You do not have permission to configure fees." };
  const head = await prisma.feeHead.findFirst({ where: { id, tenantId: ctx.tenantId ?? "" } });
  if (!head) return { error: "Fee head not found." };
  const clash = await prisma.feeHead.findFirst({ where: { tenantId: ctx.tenantId!, code: input.code, id: { not: id } } });
  if (clash) return { error: `Fee head code ${input.code} already exists.` };
  await prisma.feeHead.update({ where: { id }, data: { ...input, category: input.category as never } });
  await audit({ tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: "fee.head.updated", targetType: "FeeHead", targetId: id, scopeType: "ORG", metadata: { before: head, after: input } });
  revalidatePath("/portal/fees/structures");
  return { ok: true, message: "Fee head updated." };
}

export async function deleteFeeHead(_previous: FeeSetupState, formData: FormData): Promise<FeeSetupState> {
  const ctx = await requireUser();
  const id = String(formData.get("feeHeadId") ?? "");
  if (!ctx.tenantId || !canConfigureFeeHeads(ctx)) return { error: "You do not have permission to configure fees." };
  const head = await prisma.feeHead.findFirst({ where: { id, tenantId: ctx.tenantId ?? "" }, include: { _count: { select: { structureLines: true, invoiceLines: true } } } });
  if (!head) return { error: "Fee head not found." };
  if (head._count.structureLines || head._count.invoiceLines) return { error: "This fee head is in use and cannot be deleted. Keep it for historical invoices or remove it from unused draft structures first." };
  await prisma.feeHead.delete({ where: { id } });
  await audit({ tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: "fee.head.deleted", targetType: "FeeHead", targetId: id, scopeType: "ORG", metadata: { name: head.name, code: head.code } });
  revalidatePath("/portal/fees/structures");
  return { ok: true, message: `${head.name} deleted.` };
}

export async function createFeeStructure(_previous: FeeSetupState, formData: FormData): Promise<FeeSetupState> {
  const ctx = await requireUser();
  const tenantId = ctx.tenantId;
  const name = String(formData.get("name") ?? "").trim();
  const campusId = String(formData.get("campusId") ?? "");
  const gradeLevelId = String(formData.get("gradeLevelId") ?? "") || null;
  const academicYearId = String(formData.get("academicYearId") ?? "") || null;
  const rawHeadIds = formData.getAll("feeHeadId").map(String);
  const rawAmounts = formData.getAll("amount").map(String);
  if (!tenantId || !name || !campusId) return { error: "Name, campus and class are required." };
  if (!canForCampus(ctx, "fee.configure", campusId)) return { error: "You cannot configure fees for this campus." };
  const lines = rawHeadIds.map((feeHeadId, index) => ({ feeHeadId, amount: toCents(rawAmounts[index] ?? "0") })).filter((line) => line.feeHeadId && line.amount > 0);
  if (!lines.length) return { error: "Add at least one fee head with a positive amount." };
  if (new Set(lines.map((line) => line.feeHeadId)).size !== lines.length) return { error: "A fee head can appear only once in a structure." };
  const effectiveToRaw = String(formData.get("effectiveTo") ?? "").trim();
  const effectiveTo = effectiveToRaw ? new Date(effectiveToRaw) : null;
  const [campus, grade, year, heads] = await Promise.all([
    prisma.campus.findFirst({ where: { id: campusId, tenantId } }),
    gradeLevelId ? prisma.gradeLevel.findFirst({ where: { id: gradeLevelId, tenantId, campusId } }) : Promise.resolve(null),
    academicYearId ? prisma.academicYear.findFirst({ where: { id: academicYearId, tenantId, campusId } }) : Promise.resolve(null),
    prisma.feeHead.findMany({ where: { tenantId, id: { in: lines.map((line) => line.feeHeadId) } } }),
  ]);
  if (!campus || (gradeLevelId && !grade) || (academicYearId && !year) || heads.length !== lines.length) return { error: "One or more selected campus, class, session or fee heads are invalid." };
  const structure = await prisma.feeStructure.create({ data: { tenantId, campusId, gradeLevelId, academicYearId, name, effectiveTo, lines: { create: lines.map((line) => ({ tenantId, feeHeadId: line.feeHeadId, amount: line.amount })) } } });
  await audit({ tenantId, actorUserId: ctx.user.id, action: "fee.structure.created", targetType: "FeeStructure", targetId: structure.id, campusId, scopeType: "CAMPUS", metadata: { name, gradeLevelId, academicYearId, lineCount: lines.length } });
  revalidatePath("/portal/fees/structures");
  revalidatePath("/portal/fees/billing");
  return { ok: true, message: `${name} created with ${lines.length} fee head${lines.length === 1 ? "" : "s"}.` };
}

export async function setFeeStructureActive(_previous: FeeSetupState, formData: FormData): Promise<FeeSetupState> {
  const ctx = await requireUser();
  const id = String(formData.get("feeStructureId") ?? "");
  const active = String(formData.get("active")) === "true";
  const structure = await prisma.feeStructure.findFirst({ where: { id, tenantId: ctx.tenantId ?? "" } });
  if (!structure || !canForCampus(ctx, "fee.configure", structure?.campusId ?? "")) return { error: "Fee structure not found or not in your campus scope." };
  await prisma.feeStructure.update({ where: { id }, data: { active } });
  await audit({ tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: active ? "fee.structure.activated" : "fee.structure.deactivated", targetType: "FeeStructure", targetId: id, campusId: structure.campusId, scopeType: "CAMPUS" });
  revalidatePath("/portal/fees/structures");
  revalidatePath("/portal/fees/billing");
  return { ok: true, message: `Fee structure ${active ? "activated" : "deactivated"}.` };
}

// ---- Billing run (FEE-002, workflow §8.3) --------------------------------

export type BillingState = { ok?: boolean; error?: string; message?: string };

export async function postBillingRun(_p: BillingState, formData: FormData): Promise<BillingState> {
  const ctx = await requireUser();
  const feeStructureId = String(formData.get("feeStructureId") ?? "");
  const periodLabel = String(formData.get("periodLabel") ?? "").trim();
  const dueStr = String(formData.get("dueDate") ?? "").trim();
  if (!periodLabel) return { error: "A period label is required." };
  if (periodLabel.length > 80) return { error: "The period label is too long (80 characters at most)." };
  let dueDate = new Date(Date.now() + 30 * 864e5);
  if (dueStr) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(dueStr) ? new Date(`${dueStr}T00:00:00.000Z`) : null;
    if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== dueStr) return { error: "The due date is not a valid date." };
    dueDate = d;
  }
  const expectedRaw = String(formData.get("expected") ?? "");
  const expected = /^\d+$/.test(expectedRaw) ? Number(expectedRaw) : undefined;

  const structure = ctx.tenantId ? await prisma.feeStructure.findFirst({ where: { id: feeStructureId, tenantId: ctx.tenantId }, select: { campusId: true } }) : null;
  if (!structure || !canForCampus(ctx, "fee.bill", structure.campusId)) return { error: "You cannot run billing for this fee structure." };

  let result;
  try {
    result = await postBilling({ tenantId: ctx.tenantId!, actorUserId: ctx.user.id, feeStructureId, periodLabel, dueDate, expected });
  } catch (e) {
    if (e instanceof BillingBlocked) return { error: e.message };
    throw e;
  }
  revalidatePath("/portal/fees");
  revalidatePath("/portal/fees/invoices");
  revalidatePath("/portal/fees/billing");
  redirect(`/portal/fees/invoices?posted=${result.invoiceCount}`);
}

// ---- Payments (FEE-003/004) ----------------------------------------------

export type PaymentState = { ok?: boolean; error?: string; message?: string };

const PAYMENT_METHODS = ["CASH", "BANK", "CARD", "WALLET", "CHEQUE", "GATEWAY"] as const;

// The campus a student is billed at: the one on the invoice being paid, otherwise the
// campus of their current enrolment (a transferred-in student counts as enrolled).
async function billingCampusFor(tenantId: string, studentId: string, invoiceCampusId: string | null) {
  if (invoiceCampusId) return invoiceCampusId;
  const e = await prisma.enrollment.findFirst({
    where: { tenantId, studentId, status: { in: [...ENROLLED_STATUSES] } },
    orderBy: { startDate: "desc" },
    select: { campusId: true },
  });
  return e?.campusId ?? null;
}

export async function recordPayment(_p: PaymentState, formData: FormData): Promise<PaymentState> {
  const ctx = await requireUser();
  const method = String(formData.get("method") ?? "CASH");
  if (!(PAYMENT_METHODS as readonly string[]).includes(method)) return { error: "Choose a payment method." };
  const amount = toCents(String(formData.get("amount") ?? "0"));
  if (!Number.isInteger(amount) || amount <= 0) return { error: "Enter a positive amount." };
  if (amount > 100_000_000) return { error: "That amount is unreasonably large. Check it and try again." };
  const reference = String(formData.get("reference") ?? "").trim().slice(0, 100);

  const studentId = String(formData.get("studentId") ?? "");
  const student = await prisma.student.findFirst({ where: { id: studentId, tenantId: ctx.tenantId! }, select: { id: true } });
  if (!student) return { error: "Student not found." };

  const invoiceId = String(formData.get("invoiceId") ?? "");
  const invoice = invoiceId ? await prisma.invoice.findFirst({ where: { id: invoiceId, tenantId: ctx.tenantId!, studentId } }) : null;
  if (invoiceId && !invoice) return { error: "Invoice not found for this student." };

  const campusId = await billingCampusFor(ctx.tenantId!, studentId, invoice?.campusId ?? null);
  if (!campusId) return { error: "Student has no current enrolment, so there is no campus to record the payment against." };
  if (!canForCampus(ctx, "fee.collect", campusId)) return { error: "You cannot collect payments for this campus." };

  const posted = await postPayment({
    tenantId: ctx.tenantId!, campusId, studentId, method: method as never, amount,
    prefix: await effectiveSetting(ctx.tenantId!, campusId, "receipt.prefix"),
    reference: reference || null, collectedByUserId: ctx.user.id, preferInvoiceId: invoice?.id,
  });

  await audit({
    tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: "fee.payment.record", targetType: "Student", targetId: studentId,
    campusId, scopeType: "CAMPUS",
    metadata: { amount, method, number: posted.number, applied: posted.applied, credit: posted.credit },
  });

  revalidatePath(`/portal/students/${studentId}`);
  revalidatePath("/portal/fees");
  revalidatePath("/portal/fees/invoices");
  if (invoice) revalidatePath(`/portal/fees/invoices/${invoice.id}`);
  return {
    ok: true,
    message: `Receipt ${posted.number}: ${formatMoney(amount)} recorded, ${formatMoney(posted.applied)} applied to ${posted.invoices} invoice${posted.invoices === 1 ? "" : "s"}${posted.credit > 0 ? `, ${formatMoney(posted.credit)} held as credit` : ""}.`,
  };
}

// ---- Adjustments — separation of duties (FEE-004, IAM-003) ---------------

export type AdjustmentState = { ok?: boolean; error?: string; message?: string };

// Shared by credit notes and write-offs. By default the adjustment is a request
// that a second person with fee.adjust on the campus approves (Settings → Fees →
// "Credit notes and write-offs need a second approver"); a school with a single
// finance administrator can switch that off.
async function submitAdjustment(formData: FormData, writeOff: boolean): Promise<AdjustmentState> {
  const ctx = await requireUser();
  const reason = String(formData.get("reason") ?? "").trim().slice(0, 300);
  if (reason.length < 5) return { error: "Give a reason (at least 5 characters)." };

  const invoice = await prisma.invoice.findFirst({ where: { id: String(formData.get("invoiceId") ?? ""), tenantId: ctx.tenantId! } });
  if (!invoice) return { error: "Invoice not found." };
  if (!canForCampus(ctx, "fee.adjust", invoice.campusId)) return { error: "Adjustments need fee-adjustment rights on this campus." };
  if (invoice.status !== "OPEN" && invoice.status !== "PARTIAL") return { error: "This invoice is no longer open." };
  if (invoice.balance <= 0) return { error: "The invoice balance is already zero." };

  const amount = writeOff ? invoice.balance : toCents(String(formData.get("amount") ?? "0"));
  if (!Number.isInteger(amount) || amount <= 0) return { error: "Enter a positive amount." };
  if (amount > invoice.balance) return { error: `Credit cannot exceed the outstanding balance of ${formatMoney(invoice.balance)}.` };

  const what = writeOff ? "Write-off" : "Credit note";
  if ((await effectiveSetting(ctx.tenantId!, invoice.campusId, "fees.adjustmentNeedsApproval")) !== "0") {
    const waiting = await prisma.approvalRequest.findFirst({
      where: { tenantId: ctx.tenantId!, requestType: ADJUSTMENT_REQUEST_TYPE, referenceId: invoice.id, status: "PENDING" },
    });
    if (waiting) return { error: "An adjustment of this invoice is already waiting for approval." };
    const { requestApproval } = await import("@/lib/approvals");
    await requestApproval({
      tenantId: ctx.tenantId!,
      campusId: invoice.campusId,
      requestType: ADJUSTMENT_REQUEST_TYPE,
      referenceType: "Invoice",
      referenceId: invoice.id,
      requestedByUserId: ctx.user.id,
      payload: { invoiceId: invoice.id, number: invoice.number, amount, reason, writeOff },
      note: reason,
    });
    revalidatePath(`/portal/fees/invoices/${invoice.id}`);
    revalidatePath("/portal/approvals");
    return { ok: true, message: `${what} of ${formatMoney(amount)} on ${invoice.number} sent for approval. Nothing changes until another approver agrees.` };
  }

  try {
    await prisma.$transaction((tx) => applyCreditNote(tx, { tenantId: ctx.tenantId!, invoiceId: invoice.id, amount, reason, approvedByUserId: ctx.user.id, writeOff }));
  } catch (e) {
    if (e instanceof AdjustmentBlocked) return { error: e.message };
    throw e;
  }
  await audit({
    tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: writeOff ? "fee.writeoff" : "fee.creditnote", targetType: "Invoice", targetId: invoice.id,
    campusId: invoice.campusId, scopeType: "CAMPUS", outcome: "SUCCESS", metadata: { amount, reason },
  });
  revalidatePath(`/portal/fees/invoices/${invoice.id}`);
  revalidatePath("/portal/fees");
  return { ok: true, message: `${what} of ${formatMoney(amount)} applied to ${invoice.number}.` };
}

export async function addCreditNote(_p: AdjustmentState, formData: FormData): Promise<AdjustmentState> {
  return submitAdjustment(formData, false);
}

// Write off the full remaining balance of an invoice (C.8).
export async function writeOffBalance(_p: AdjustmentState, formData: FormData): Promise<AdjustmentState> {
  return submitAdjustment(formData, true);
}

// Create a payment plan for an invoice's outstanding balance (C.8).
export type PlanState = { ok?: boolean; error?: string; message?: string };

// Same day next month, or the month's last day when it has no such day (31 Jan + 1 month = 28/29 Feb).
function addMonthsClamped(d: Date, months: number): Date {
  const out = new Date(d);
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() + months);
  out.setUTCDate(Math.min(day, new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate()));
  return out;
}

export async function createPaymentPlan(_p: PlanState, formData: FormData): Promise<PlanState> {
  const ctx = await requireUser();
  const invoiceId = String(formData.get("invoiceId") ?? "");
  const count = Number(formData.get("installments") ?? 2);
  const note = String(formData.get("note") ?? "").trim().slice(0, 300);
  if (!Number.isInteger(count) || count < 2 || count > 24) return { error: "Installments must be between 2 and 24." };

  const invoice = ctx.tenantId ? await prisma.invoice.findFirst({ where: { id: invoiceId, tenantId: ctx.tenantId } }) : null;
  if (!invoice || !canForCampus(ctx, "fee.collect", invoice.campusId)) return { error: "You do not have permission to create a payment plan for this invoice." };

  let totalAmount = 0;
  try {
    await prisma.$transaction(async (tx) => {
      // Lock the invoice, so two people creating a plan together cannot both pass the check below, and the
      // balance used is the one at this moment.
      await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${invoice.id} FOR UPDATE`;
      const fresh = await tx.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
      if (!["OPEN", "PARTIAL"].includes(fresh.status) || fresh.balance <= 0) throw new Error("PLAN:This invoice has no outstanding balance.");
      if (count > fresh.balance) throw new Error("PLAN:The balance is too small to split that many ways.");
      if (await tx.paymentPlan.findFirst({ where: { invoiceId: invoice.id, status: "ACTIVE" }, select: { id: true } })) throw new Error("PLAN:An active payment plan already exists for this invoice. Cancel it first to make a new one.");

      totalAmount = fresh.balance;
      const each = Math.floor(fresh.balance / count);
      const remainder = fresh.balance - each * count;
      const now = new Date();
      const base = fresh.dueDate > now ? fresh.dueDate : now;
      const plan = await tx.paymentPlan.create({
        data: { tenantId: ctx.tenantId!, studentId: fresh.studentId, campusId: fresh.campusId, invoiceId: invoice.id, totalAmount: fresh.balance, note: note || null, createdByUserId: ctx.user.id },
      });
      await tx.paymentPlanInstallment.createMany({
        data: Array.from({ length: count }, (_, i) => ({ tenantId: ctx.tenantId!, planId: plan.id, dueDate: addMonthsClamped(base, i), amount: i === count - 1 ? each + remainder : each })),
      });
    });
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("PLAN:")) return { error: e.message.slice(5) };
    throw e;
  }

  await audit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.user.id,
    action: "fee.paymentplan.created",
    targetType: "Invoice",
    targetId: invoiceId,
    campusId: invoice.campusId,
    scopeType: "CAMPUS",
    metadata: { installments: count, totalAmount },
  });
  revalidatePath(`/portal/fees/invoices/${invoiceId}`);
  return { ok: true, message: `Payment plan created: ${count} installments of about ${formatMoney(Math.floor(totalAmount / count))}.` };
}

export async function cancelPaymentPlan(_p: PlanState, formData: FormData): Promise<PlanState> {
  const ctx = await requireUser();
  const plan = ctx.tenantId ? await prisma.paymentPlan.findFirst({ where: { id: String(formData.get("planId") ?? ""), tenantId: ctx.tenantId } }) : null;
  if (!plan || !canForCampus(ctx, "fee.collect", plan.campusId)) return { error: "You do not have permission to cancel this payment plan." };
  const claim = await prisma.paymentPlan.updateMany({ where: { id: plan.id, status: "ACTIVE" }, data: { status: "CANCELLED" } });
  if (claim.count === 0) return { error: "Only an active plan can be cancelled." };
  await audit({ tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: "fee.paymentplan.cancelled", targetType: "Invoice", targetId: plan.invoiceId, campusId: plan.campusId, scopeType: "CAMPUS", metadata: { planId: plan.id, paidAmount: plan.paidAmount } });
  revalidatePath(`/portal/fees/invoices/${plan.invoiceId}`);
  return { ok: true, message: "Payment plan cancelled. The invoice keeps its due date and any late fee can apply again." };
}

// IAM-003: issueRefund now routes through maker-checker.
// The submitter creates an ApprovalRequest; a separate approveRefund action
// executes the actual Refund row once approved.
export async function issueRefund(_p: PaymentState, formData: FormData): Promise<PaymentState> {
  const ctx = await requireUser();
  const studentId = String(formData.get("studentId") ?? "");
  const amount = toCents(String(formData.get("amount") ?? "0"));
  const reason = String(formData.get("reason") ?? "").trim().slice(0, 300);
  const method = String(formData.get("method") ?? "BANK");
  if (!Number.isInteger(amount) || amount <= 0) return { error: "Enter a positive amount." };
  if (reason.length < 5) return { error: "Give a reason (at least 5 characters)." };
  if (!(PAYMENT_METHODS as readonly string[]).includes(method)) return { error: "Choose a refund method." };

  const student = await prisma.student.findFirst({ where: { id: studentId, tenantId: ctx.tenantId! }, select: { id: true } });
  if (!student) return { error: "Student not found." };
  const campusId = await billingCampusFor(ctx.tenantId!, studentId, null);
  if (!campusId) return { error: "Student has no current enrolment, so there is no campus to approve the refund." };
  if (!canForCampus(ctx, "fee.adjust", campusId)) return { error: "Refunds need fee-adjustment rights on this campus." };

  const credit = await refundableCredit(prisma, ctx.tenantId!, studentId);
  if (amount > credit)
    return { error: `Only ${formatMoney(credit)} of unapplied credit can be refunded. Money applied to invoices needs a payment reversal.` };

  const { requestApproval } = await import("@/lib/approvals");
  await requestApproval({
    tenantId: ctx.tenantId!,
    campusId,
    requestType: "fee.adjust",
    referenceType: "Student",
    referenceId: studentId,
    requestedByUserId: ctx.user.id,
    payload: { studentId, amount, method, reason },
    note: reason,
  });

  revalidatePath(`/portal/students/${studentId}`);
  revalidatePath("/portal/approvals");
  return { ok: true, message: `Refund of ${formatMoney(amount)} sent for approval. Nothing is paid out until another approver agrees.` };
}
