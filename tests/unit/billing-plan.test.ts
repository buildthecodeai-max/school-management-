import { describe, it, expect, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { planInvoices, INSTALLMENT_MARK, type PlanLine } from "@/lib/billing-plan";

const line = (amount: number, o: Partial<PlanLine> = {}, taxRatePct = 0): PlanLine => ({
  amount,
  label: null,
  installmentCount: 1,
  installmentPlan: null,
  feeHeadId: "h" + amount,
  feeHead: { name: "Head " + amount, taxRatePct },
  ...o,
});
const due = new Date("2030-01-15T00:00:00Z");
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("planInvoices", () => {
  it("makes one invoice with discount and tax", () => {
    const [d, ...rest] = planInvoices([line(100_000, {}, 10), line(50_000)], 20, "Term 1", due);
    expect(rest).toHaveLength(0);
    expect(d.subtotal).toBe(150_000);
    expect(d.discountTotal).toBe(30_000);
    expect(d.taxTotal).toBe(10_000);
    expect(d.total).toBe(130_000);
    expect(d.periodLabel).toBe("Term 1");
    expect(d.lines.map((l) => l.taxAmount)).toEqual([10_000, 0]);
  });

  it("bills nothing when the total is not positive", () => {
    expect(planInvoices([line(100_000)], 100, "T", due)).toEqual([]);
    expect(planInvoices([line(0)], 0, "T", due)).toEqual([]);
  });

  it("splits instalments so they add up exactly to the single-invoice figures, tax and discount included", () => {
    const lines = [line(100_001, { installmentCount: 3 }, 7), line(30_000, {}, 0), line(9_999, { installmentCount: 3 }, 13)];
    const single = planInvoices(lines.map((l) => ({ ...l, installmentCount: 1 })), 15, "T", due)[0];
    const drafts = planInvoices(lines, 15, "T", due);
    expect(drafts).toHaveLength(3);
    expect(sum(drafts.map((d) => d.subtotal))).toBe(single.subtotal);
    expect(sum(drafts.map((d) => d.discountTotal))).toBe(single.discountTotal);
    expect(sum(drafts.map((d) => d.taxTotal))).toBe(single.taxTotal);
    expect(sum(drafts.map((d) => d.total))).toBe(single.total);
    for (const d of drafts) expect(d.total).toBe(d.subtotal - d.discountTotal + d.taxTotal);
  });

  it("labels instalments so the run can recognise them, puts one-off lines in the first and spaces due dates", () => {
    const drafts = planInvoices([line(90_000, { installmentCount: 3 }), line(10_000)], 0, "Term 1", due);
    expect(drafts.map((d) => d.periodLabel)).toEqual([`Term 1${INSTALLMENT_MARK}1/3`, `Term 1${INSTALLMENT_MARK}2/3`, `Term 1${INSTALLMENT_MARK}3/3`]);
    expect(drafts.map((d) => d.subtotal)).toEqual([40_000, 30_000, 30_000]);
    expect(drafts[1].dueDate.getTime()).toBeGreaterThan(drafts[0].dueDate.getTime());
    expect(drafts[1].lines).toHaveLength(1);
  });

  it("follows an explicit plan's dates and percentages", () => {
    const plan = [{ dueDate: "2030-02-01", pct: 25 }, { dueDate: "2030-05-01", pct: 75 }];
    const drafts = planInvoices([line(80_000, { installmentCount: 2, installmentPlan: plan })], 0, "T", due);
    expect(drafts.map((d) => d.total)).toEqual([20_000, 60_000]);
    expect(drafts[1].dueDate.toISOString().slice(0, 10)).toBe("2030-05-01");
  });
});
