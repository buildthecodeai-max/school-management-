// Pure rules for automatic late fees. Kept free of I/O so the boundary cases
// (grace period edges, partially paid invoices, zero fee) are unit-testable.

const DAY_MS = 86_400_000;

export const LATE_FEE_HEAD_CODE = "LATE-FEE";

export interface LateFeeInvoice {
  status: string;
  balance: number;
  dueDate: Date;
  lateFeeAppliedAt: Date | null;
}

// The first instant at which the invoice counts as late for fee purposes.
export function lateFeeStartsAt(dueDate: Date, graceDays: number): Date {
  return new Date(dueDate.getTime() + Math.max(0, graceDays) * DAY_MS);
}

export function lateFeeApplies(
  invoice: LateFeeInvoice,
  now: Date,
  graceDays: number,
  feeCents: number,
): boolean {
  if (feeCents <= 0) return false; // 0 switches late fees off
  if (invoice.status !== "OPEN" && invoice.status !== "PARTIAL") return false;
  if (invoice.balance <= 0) return false;
  if (invoice.lateFeeAppliedAt) return false; // one late fee per invoice, ever
  return now.getTime() > lateFeeStartsAt(invoice.dueDate, graceDays).getTime();
}
