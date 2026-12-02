import "server-only";
import type { Prisma } from "@prisma/client";
import { recomputeInvoice } from "@/lib/finance-server";
import { formatMoney } from "@/lib/money";

export const REVERSAL_REQUEST_TYPE = "fee.payment.reverse";

// A rule stopped the reversal; the message is safe to show the person.
export class ReversalBlocked extends Error {}

// Reverses one confirmed payment inside the caller's transaction: claims it so
// it cannot be reversed twice, removes its allocations, reopens the invoices it
// settled, and refuses if money was already refunded against it. Used both by a
// direct reversal and by an approver executing a request.
export async function executeReversal(
  tx: Prisma.TransactionClient,
  o: { tenantId: string; paymentId: string; reason: string },
) {
  const payment = await tx.payment.findFirst({
    where: { id: o.paymentId, tenantId: o.tenantId },
    include: { allocations: true },
  });
  if (!payment) throw new ReversalBlocked("Payment not found.");

  const claimed = await tx.payment.updateMany({
    where: { id: payment.id, status: "CONFIRMED" },
    data: { status: "REVERSED", note: `${payment.note ? payment.note + " | " : ""}Reversed: ${o.reason}` },
  });
  if (claimed.count === 0) throw new ReversalBlocked("This payment was already reversed.");

  // A bank line that was matched to this receipt is no longer explained by it, so it goes back to be matched again.
  await tx.bankStatementLine.updateMany({
    where: { tenantId: o.tenantId, matchedPaymentId: payment.id },
    data: { status: "UNMATCHED", matchedPaymentId: null, matchedAt: null, matchedByUserId: null, note: `Receipt ${payment.number} was reversed` },
  });
  await tx.allocation.deleteMany({ where: { paymentId: payment.id } });
  for (const invoiceId of new Set(payment.allocations.map((a) => a.invoiceId))) await recomputeInvoice(tx, invoiceId);

  // Money already handed back as a refund cannot be reversed away: the books would show negative credit.
  const [paid, allocated, refunded] = await Promise.all([
    tx.payment.aggregate({ where: { tenantId: o.tenantId, studentId: payment.studentId, status: "CONFIRMED" }, _sum: { amount: true } }),
    tx.allocation.aggregate({ where: { tenantId: o.tenantId, payment: { studentId: payment.studentId, status: "CONFIRMED" } }, _sum: { amount: true } }),
    tx.refund.aggregate({ where: { tenantId: o.tenantId, studentId: payment.studentId }, _sum: { amount: true } }),
  ]);
  const credit = (paid._sum.amount ?? 0) - (allocated._sum.amount ?? 0) - (refunded._sum.amount ?? 0);
  if (credit < 0)
    throw new ReversalBlocked(`A refund of ${formatMoney(refunded._sum.amount ?? 0)} was already issued against this student's money, so this payment cannot be reversed without leaving the account negative.`);

  return payment;
}
