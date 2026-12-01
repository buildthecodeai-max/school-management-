import "server-only";
import type { Prisma } from "@prisma/client";
import { recomputeInvoice } from "@/lib/finance-server";
import { formatMoney } from "@/lib/money";

export const ADJUSTMENT_REQUEST_TYPE = "fee.creditnote";

// A rule stopped the adjustment; the message is safe to show the person.
export class AdjustmentBlocked extends Error {}

// Applies a credit note (or a write-off, which is a credit note for exactly the
// remaining balance) inside the caller's transaction. The conditional update is
// the claim: it only succeeds while the invoice is still open and the balance
// still covers the amount, and it holds the row so two overlapping adjustments
// cannot together credit more than is owed. A write-off must match the balance
// it was requested against, so a payment made in the meantime cancels it
// instead of silently forgiving less (or more) than the person agreed to.
export async function applyCreditNote(
  tx: Prisma.TransactionClient,
  o: { tenantId: string; invoiceId: string; amount: number; reason: string; approvedByUserId: string; writeOff: boolean },
) {
  const claim = await tx.invoice.updateMany({
    where: {
      id: o.invoiceId,
      tenantId: o.tenantId,
      status: { in: ["OPEN", "PARTIAL"] },
      balance: o.writeOff ? o.amount : { gte: o.amount },
    },
    data: { balance: { decrement: o.amount } },
  });
  if (claim.count === 0) {
    const inv = await tx.invoice.findFirst({ where: { id: o.invoiceId, tenantId: o.tenantId } });
    if (!inv) throw new AdjustmentBlocked("Invoice not found.");
    if (inv.status !== "OPEN" && inv.status !== "PARTIAL") throw new AdjustmentBlocked("This invoice is no longer open.");
    throw new AdjustmentBlocked(
      o.writeOff
        ? `The balance is now ${formatMoney(inv.balance)}, not ${formatMoney(o.amount)}, so this write-off no longer matches.`
        : `The balance is now ${formatMoney(inv.balance)}, which is less than the ${formatMoney(o.amount)} credit.`,
    );
  }
  await tx.creditNote.create({
    data: { tenantId: o.tenantId, invoiceId: o.invoiceId, amount: o.amount, reason: o.reason, approvedByUserId: o.approvedByUserId },
  });
  // Rebuild balance and status from allocations and credit notes so they cannot drift.
  await recomputeInvoice(tx, o.invoiceId);
  return tx.invoice.findUniqueOrThrow({ where: { id: o.invoiceId } });
}
