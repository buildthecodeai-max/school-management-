"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { requireUser, canForCampus } from "@/lib/rbac";
import { audit } from "@/lib/audit";
import { effectiveSetting } from "@/lib/settings";
import { requestApproval } from "@/lib/approvals";
import { executeReversal, ReversalBlocked, REVERSAL_REQUEST_TYPE } from "@/lib/payment-reversal";
import { formatMoney } from "@/lib/money";

export interface PaymentActionState {
  ok?: boolean;
  error?: string;
  message?: string;
}

/**
 * Reverse a confirmed payment (bounced cheque, wrong amount, duplicate). The
 * receipt number stays on record as REVERSED; the invoices it settled reopen.
 * Needs fee.adjust on the payment's campus and a written reason. By default a
 * second person with the same right must approve it (Settings → Fees → "Payment
 * reversals need a second approver"); a school with one finance administrator
 * can switch that off, and the choice is itself a recorded setting change.
 */
export async function reversePayment(_p: PaymentActionState, f: FormData): Promise<PaymentActionState> {
  const ctx = await requireUser();
  const payment = await prisma.payment.findFirst({
    where: { id: String(f.get("paymentId") ?? ""), tenantId: ctx.tenantId! },
    include: { allocations: true },
  });
  if (!payment) return { error: "Payment not found." };
  if (!canForCampus(ctx, "fee.adjust", payment.campusId)) return { error: "Reversing a payment needs fee-adjustment rights on this campus." };
  if (payment.status === "REVERSED") return { error: "This payment was already reversed." };
  if (payment.status !== "CONFIRMED") return { error: "Only a confirmed payment can be reversed." };
  const reason = String(f.get("reason") ?? "").trim().slice(0, 300);
  if (reason.length < 5) return { error: "Give a reason (at least 5 characters)." };

  if ((await effectiveSetting(ctx.tenantId!, payment.campusId, "fees.reversalNeedsApproval")) !== "0") {
    const waiting = await prisma.approvalRequest.findFirst({
      where: { tenantId: ctx.tenantId!, requestType: REVERSAL_REQUEST_TYPE, referenceId: payment.id, status: "PENDING" },
    });
    if (waiting) return { error: "A reversal of this payment is already waiting for approval." };
    await requestApproval({
      tenantId: ctx.tenantId!,
      campusId: payment.campusId,
      requestType: REVERSAL_REQUEST_TYPE,
      referenceType: "Payment",
      referenceId: payment.id,
      requestedByUserId: ctx.user.id,
      payload: { paymentId: payment.id, number: payment.number, amount: payment.amount, studentId: payment.studentId, reason },
      note: reason,
    });
    revalidatePath(`/portal/fees/receipt/${payment.id}`);
    revalidatePath("/portal/approvals");
    return { ok: true, message: `Reversal of receipt ${payment.number} (${formatMoney(payment.amount)}) sent for approval. Nothing changes until another approver agrees.` };
  }

  try {
    await prisma.$transaction((tx) => executeReversal(tx, { tenantId: ctx.tenantId!, paymentId: payment.id, reason }));
  } catch (e) {
    if (e instanceof ReversalBlocked) return { error: e.message };
    throw e;
  }

  await audit({
    tenantId: ctx.tenantId, actorUserId: ctx.user.id, action: "fee.payment.reversed", targetType: "Payment", targetId: payment.id,
    campusId: payment.campusId, scopeType: "CAMPUS",
    metadata: { number: payment.number, amount: payment.amount, reason, allocations: payment.allocations.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount })) },
  });
  revalidatePath(`/portal/fees/receipt/${payment.id}`);
  revalidatePath("/portal/fees");
  return { ok: true, message: `Receipt ${payment.number} reversed. ${payment.allocations.length} invoice(s) reopened.` };
}
