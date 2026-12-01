"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import { canForCampus, requireUser } from "@/lib/rbac";
import { APPROVAL_PERMISSION } from "@/lib/approval-types";
import { refundableCredit } from "@/lib/refunds";
import { applyCreditNote, AdjustmentBlocked, ADJUSTMENT_REQUEST_TYPE } from "@/lib/adjustments";
import { executeReversal, ReversalBlocked, REVERSAL_REQUEST_TYPE } from "@/lib/payment-reversal";

export interface ApprovalState {
  ok?: boolean;
  error?: string;
  message?: string;
}

// IAM-003: maker-checker. A different person with the right permission decides;
// approving executes the underlying action in the same transaction.
export async function decideApproval(_p: ApprovalState, f: FormData): Promise<ApprovalState> {
  const ctx = await requireUser();
  const decision = String(f.get("decision")) === "APPROVED" ? "APPROVED" : "REJECTED";
  const note = String(f.get("note") ?? "").trim().slice(0, 500);
  const req = ctx.tenantId
    ? await prisma.approvalRequest.findFirst({ where: { id: String(f.get("id") ?? ""), tenantId: ctx.tenantId } })
    : null;
  if (!req) return { error: "Request not found." };
  if (req.status !== "PENDING") return { error: `This request is already ${req.status.toLowerCase()}.` };
  const perm = APPROVAL_PERMISSION[req.requestType];
  if (!perm || !req.campusId || !canForCampus(ctx, perm, req.campusId)) return { error: "You are not allowed to decide this request." };
  if (req.requestedByUserId === ctx.user.id) return { error: "You cannot approve your own request; another approver must decide it." };
  if (decision === "REJECTED" && !note) return { error: "Give a reason when rejecting." };

  const payload = req.payload as Record<string, unknown>;
  let reversed: Awaited<ReturnType<typeof executeReversal>> | null = null;
  let adjusted: Awaited<ReturnType<typeof applyCreditNote>> | null = null;
  try {
  await prisma.$transaction(async (tx) => {
    // Claim the request first: of two people deciding at once, only one proceeds, so an
    // approval can never execute twice.
    const claim = await tx.approvalRequest.updateMany({ where: { id: req.id, status: "PENDING" }, data: { status: decision, decisionNote: note || null, decidedAt: new Date() } });
    if (claim.count === 0) throw new Error("ALREADY_DECIDED");
    if (decision === "APPROVED" && req.requestType === REVERSAL_REQUEST_TYPE) {
      const { paymentId, reason } = payload as { paymentId: string; reason: string };
      reversed = await executeReversal(tx, { tenantId: req.tenantId, paymentId, reason: `${reason} (approved by another person)` });
    }
    if (decision === "APPROVED" && req.requestType === ADJUSTMENT_REQUEST_TYPE) {
      const { invoiceId, amount, reason, writeOff } = payload as { invoiceId: string; amount: number; reason: string; writeOff: boolean };
      adjusted = await applyCreditNote(tx, { tenantId: req.tenantId, invoiceId, amount, reason: `${reason} (approved by another person)`, approvedByUserId: ctx.user.id, writeOff: !!writeOff });
    }
    if (decision === "APPROVED" && req.requestType === "fee.adjust") {
      const { studentId, amount, method, reason } = payload as { studentId: string; amount: number; method: string; reason: string };
      // The credit may have been used since the request was made.
      if (amount > (await refundableCredit(tx, req.tenantId, studentId))) throw new Error("NO_CREDIT");
      await tx.refund.create({ data: { tenantId: req.tenantId, studentId, amount, method: method as never, reason, approvedByUserId: ctx.user.id } });
    }
    if (req.requestType === "inventory.requisition" && req.referenceId) {
      await tx.requisition.updateMany({ where: { id: req.referenceId, tenantId: req.tenantId }, data: { status: decision } });
    }
  });
  } catch (e) {
    if (e instanceof AdjustmentBlocked) return { error: `${e.message} Reject the request instead.` };
    if (e instanceof ReversalBlocked) return { error: `${e.message} Reject the request instead.` };
    if (e instanceof Error && e.message === "ALREADY_DECIDED") return { error: "Someone else has just decided this request." };
    if (e instanceof Error && e.message === "NO_CREDIT") return { error: "The student no longer has enough unapplied credit for this refund. Reject the request." };
    throw e;
  }

  if (adjusted) {
    const inv = adjusted as Awaited<ReturnType<typeof applyCreditNote>>;
    await audit({
      tenantId: req.tenantId, actorUserId: ctx.user.id, action: payload.writeOff ? "fee.writeoff" : "fee.creditnote", targetType: "Invoice", targetId: inv.id,
      campusId: inv.campusId, scopeType: "CAMPUS", outcome: "SUCCESS",
      metadata: { amount: Number(payload.amount), reason: String(payload.reason ?? ""), approvalRequestId: req.id, requestedByUserId: req.requestedByUserId },
    });
    revalidatePath(`/portal/fees/invoices/${inv.id}`);
    revalidatePath("/portal/fees");
  }
  if (reversed) {
    const done = reversed as Awaited<ReturnType<typeof executeReversal>>;
    await audit({
      tenantId: req.tenantId, actorUserId: ctx.user.id, action: "fee.payment.reversed", targetType: "Payment", targetId: done.id,
      campusId: done.campusId, scopeType: "CAMPUS",
      metadata: { number: done.number, amount: done.amount, reason: String(payload.reason ?? ""), approvalRequestId: req.id, requestedByUserId: req.requestedByUserId, allocations: done.allocations.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount })) },
    });
    revalidatePath(`/portal/fees/receipt/${done.id}`);
    revalidatePath("/portal/fees");
  }
  await audit({
    tenantId: req.tenantId,
    actorUserId: ctx.user.id,
    action: decision === "APPROVED" ? "approval.approved" : "approval.rejected",
    targetType: "ApprovalRequest",
    targetId: req.id,
    campusId: req.campusId,
    scopeType: "CAMPUS",
    metadata: { requestType: req.requestType, note },
  });
  await notify({
    tenantId: req.tenantId,
    recipientUserId: req.requestedByUserId,
    category: "ANNOUNCEMENT",
    title: `Request ${decision === "APPROVED" ? "approved" : "rejected"}`,
    body: note || `Your ${req.requestType} request was ${decision.toLowerCase()}.`,
    relatedType: "ApprovalRequest",
    relatedId: req.id,
    dedupeKey: `approval:${req.id}:${decision}`,
  });
  revalidatePath("/portal/approvals");
  return { ok: true, message: decision === "APPROVED" ? "Approved and executed." : "Rejected." };
}
