import { describe, it, expect } from "vitest";
import { lateFeeApplies, lateFeeStartsAt } from "@/lib/late-fees";
import { validateSettingValue } from "@/lib/settings";

const day = 86_400_000;
const due = new Date("2026-03-01T00:00:00Z");
const open = { status: "OPEN", balance: 10_000, dueDate: due, lateFeeAppliedAt: null as Date | null };

describe("late fee rules", () => {
  it("starts after the due date plus the grace period", () => {
    expect(lateFeeStartsAt(due, 7).getTime()).toBe(due.getTime() + 7 * day);
    expect(lateFeeStartsAt(due, -3).getTime()).toBe(due.getTime());
  });

  it("is not due on the last day of grace, and is due just after it", () => {
    const edge = lateFeeStartsAt(due, 7);
    expect(lateFeeApplies(open, new Date(edge.getTime()), 7, 500)).toBe(false);
    expect(lateFeeApplies(open, new Date(edge.getTime() + 1), 7, 500)).toBe(true);
  });

  it("applies to partially paid invoices but not paid, void or zero-balance ones", () => {
    const later = new Date(due.getTime() + 30 * day);
    expect(lateFeeApplies({ ...open, status: "PARTIAL", balance: 100 }, later, 7, 500)).toBe(true);
    expect(lateFeeApplies({ ...open, status: "PAID", balance: 0 }, later, 7, 500)).toBe(false);
    expect(lateFeeApplies({ ...open, status: "VOID" }, later, 7, 500)).toBe(false);
    expect(lateFeeApplies({ ...open, balance: 0 }, later, 7, 500)).toBe(false);
  });

  it("charges an invoice only once", () => {
    const later = new Date(due.getTime() + 30 * day);
    expect(lateFeeApplies({ ...open, lateFeeAppliedAt: later }, later, 7, 500)).toBe(false);
  });

  it("is off when the fee is 0", () => {
    expect(lateFeeApplies(open, new Date(due.getTime() + 90 * day), 7, 0)).toBe(false);
  });

  it("accepts only 0 or 1 for the automatic switch", () => {
    expect(validateSettingValue("fees.lateFeeAutoApply", "1")).toBeNull();
    expect(validateSettingValue("fees.lateFeeAutoApply", "0")).toBeNull();
    expect(validateSettingValue("fees.lateFeeAutoApply", "2")).not.toBeNull();
    expect(validateSettingValue("fees.lateFeeAutoApply", "yes")).not.toBeNull();
  });
});
