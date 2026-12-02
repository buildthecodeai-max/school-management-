import { buildInstallmentSchedule } from "@/lib/finance-server";

// What one student's invoices for a billing period look like. Used for the
// preview and for posting, so the amount shown is the amount billed.

export const INSTALLMENT_MARK = " — Installment ";

export interface PlanLine {
  amount: number;
  label: string | null;
  installmentCount: number;
  installmentPlan: unknown;
  feeHeadId: string;
  feeHead: { name: string; taxRatePct: number };
}

export interface InvoiceDraft {
  periodLabel: string;
  dueDate: Date;
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  total: number;
  lines: { feeHeadId: string; description: string; amount: number; taxAmount: number }[];
}

export function planInvoices(lines: PlanLine[], discountPct: number, periodLabel: string, dueDate: Date): InvoiceDraft[] {
  const maxInstallments = Math.max(1, ...lines.map((l) => l.installmentCount || 1));
  const lineTax = lines.map((l) => Math.round((l.amount * l.feeHead.taxRatePct) / 100));
  const subtotalAll = lines.reduce((s, l) => s + l.amount, 0);
  const discountAll = Math.round((subtotalAll * discountPct) / 100);

  if (maxInstallments === 1) {
    const taxTotal = lineTax.reduce((s, t) => s + t, 0);
    const total = subtotalAll - discountAll + taxTotal;
    if (total <= 0) return [];
    return [
      {
        periodLabel,
        dueDate,
        subtotal: subtotalAll,
        discountTotal: discountAll,
        taxTotal,
        total,
        lines: lines.map((l, i) => ({ feeHeadId: l.feeHeadId, description: l.label ?? l.feeHead.name, amount: l.amount, taxAmount: lineTax[i] })),
      },
    ];
  }

  // One invoice per instalment. Lines paid in one go fall in the first. Whatever
  // rounding leaves over goes on the last instalment, so the instalments add up
  // to exactly what a single invoice would have been.
  const schedules = lines.map((l) => buildInstallmentSchedule(l.amount, l.installmentCount || 1, l.installmentPlan, dueDate));
  const taxLeft = [...lineTax];
  let discountLeft = discountAll;
  const drafts: InvoiceDraft[] = [];
  for (let inst = 0; inst < maxInstallments; inst++) {
    const last = inst === maxInstallments - 1;
    const parts = lines.map((l, i) => {
      const amount = schedules[i][inst]?.amount ?? (inst === 0 && schedules[i].length === 0 ? l.amount : 0);
      const ownsLast = schedules[i].length === 0 ? inst === 0 : inst === schedules[i].length - 1;
      const tax = ownsLast ? taxLeft[i] : amount > 0 ? Math.round((amount * l.feeHead.taxRatePct) / 100) : 0;
      taxLeft[i] -= tax;
      return { feeHeadId: l.feeHeadId, description: l.label ?? l.feeHead.name, amount, taxAmount: tax };
    });
    const subtotal = parts.reduce((s, p) => s + p.amount, 0);
    const discountTotal = last ? discountLeft : Math.round((subtotal * discountPct) / 100);
    discountLeft -= discountTotal;
    const taxTotal = parts.reduce((s, p) => s + p.taxAmount, 0);
    const total = subtotal - discountTotal + taxTotal;
    if (total <= 0) continue;
    const due = schedules.find((s) => s[inst])?.[inst]?.dueDate ?? dueDate;
    drafts.push({
      periodLabel: `${periodLabel}${INSTALLMENT_MARK}${inst + 1}/${maxInstallments}`,
      dueDate: due,
      subtotal,
      discountTotal,
      taxTotal,
      total,
      lines: parts.filter((p) => p.amount > 0 || p.taxAmount > 0),
    });
  }
  return drafts;
}
