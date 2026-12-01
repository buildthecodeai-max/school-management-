import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { recordPayment, issueRefund } from "@/app/portal/fees/actions";
import { nextPaymentNumber, postPayment } from "@/lib/finance-server";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

describe("recording payments", () => {
  let tenantId: string, campusId: string, otherCampus: string;
  let collector: unknown, noRights: unknown, otherCampusCollector: unknown, adjuster: unknown;

  const student = async (campus = campusId) => (await makeStudent({ tenantId, campusId: campus, firstName: "Pay", lastName: uid("S"), admissionNumber: uid("A") })).id;
  const invoice = async (studentId: string, total: number, dueDaysAgo: number, campus = campusId) =>
    (await prisma.invoice.create({ data: { tenantId, campusId: campus, studentId, number: uid("INV"), periodLabel: "T1", dueDate: daysAgo(dueDaysAgo), total, subtotal: total, balance: total } })).id;
  const pay = (studentId: string, amount: string, extra: Record<string, string> = {}) => { current = collector; return recordPayment({}, fd({ studentId, amount, method: "CASH", ...extra })); };
  const inv = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    tenantId = (await makeTenant("Pay Org")).id;
    campusId = (await makeCampus(tenantId, "A")).id;
    otherCampus = (await makeCampus(tenantId, "B")).id;
    collector = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.collect"], scope: "CAMPUS", campusId })).id);
    noRights = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read"], scope: "CAMPUS", campusId })).id);
    otherCampusCollector = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.collect"], scope: "CAMPUS", campusId: otherCampus })).id);
    adjuster = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.adjust"], scope: "CAMPUS", campusId })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  it("rejects bad input with messages instead of throwing", async () => {
    const s = await student();
    expect((await pay(s, "0")).error).toMatch(/positive/);
    expect((await pay(s, "abc")).error).toMatch(/positive/);
    expect((await pay(s, "-5")).error).toMatch(/positive/);
    expect((await pay(s, "2000000")).error).toMatch(/unreasonably large/);
    expect((await pay(s, "10", { method: "BITCOIN" })).error).toMatch(/payment method/);
    expect((await pay("missing", "10")).error).toMatch(/not found/);
    expect((await pay(s, "10", { invoiceId: "missing" })).error).toMatch(/Invoice not found/);
    expect(await prisma.payment.count({ where: { tenantId, studentId: s } })).toBe(0);
  });

  it("needs fee.collect on the campus", async () => {
    const s = await student();
    current = noRights;
    expect((await recordPayment({}, fd({ studentId: s, amount: "10", method: "CASH" }))).error).toMatch(/cannot collect/);
    current = otherCampusCollector;
    expect((await recordPayment({}, fd({ studentId: s, amount: "10", method: "CASH" }))).error).toMatch(/cannot collect/);
    expect(await prisma.payment.count({ where: { tenantId, studentId: s } })).toBe(0);
  });

  it("allocates oldest-due first and holds any excess as credit", async () => {
    const s = await student();
    const older = await invoice(s, 10000, 40);
    const newer = await invoice(s, 10000, 10);
    const r = await pay(s, "150.00", { reference: "SLIP-1" });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/Receipt .*\$150\.00 recorded, \$150\.00 applied to 2 invoices/);
    expect((await inv(older)).status).toBe("PAID");
    expect((await inv(newer)).balance).toBe(5000);
    expect((await inv(newer)).status).toBe("PARTIAL");

    const r2 = await pay(s, "80.00");
    expect(r2.message).toMatch(/\$50\.00 applied to 1 invoice, \$30\.00 held as credit/);
    expect((await inv(newer)).status).toBe("PAID");
    const p = await prisma.payment.findFirstOrThrow({ where: { tenantId, studentId: s, reference: "SLIP-1" } });
    expect(p.collectedByUserId).not.toBeNull();
    expect(await prisma.auditEvent.count({ where: { chainKey: tenantId, action: "fee.payment.record", targetId: s } })).toBe(2);
  });

  it("pays the invoice it was recorded from first and keeps to that invoice's campus", async () => {
    const s = await student();
    const older = await invoice(s, 10000, 40);
    const chosen = await invoice(s, 10000, 5);
    await pay(s, "60.00", { invoiceId: chosen });
    expect((await inv(chosen)).balance).toBe(4000);
    expect((await inv(older)).balance).toBe(10000);

    // An invoice billed at another campus is neither paid by, nor visible to, a collector there.
    const elsewhere = await invoice(s, 7000, 30, otherCampus);
    await pay(s, "20.00");
    expect((await inv(elsewhere)).balance).toBe(7000);
    current = otherCampusCollector;
    const r = await recordPayment({}, fd({ studentId: s, invoiceId: elsewhere, amount: "70.00", method: "BANK" }));
    expect(r.ok).toBe(true);
    expect((await inv(elsewhere)).status).toBe("PAID");
    expect((await prisma.payment.findFirstOrThrow({ where: { tenantId, studentId: s, amount: 7000 } })).campusId).toBe(otherCampus);
  });

  it("accepts payment for a student who transferred in", async () => {
    const s = await student();
    await prisma.enrollment.updateMany({ where: { studentId: s }, data: { status: "TRANSFERRED_IN" } });
    await invoice(s, 5000, 3);
    expect((await pay(s, "50.00")).ok).toBe(true);
    await prisma.enrollment.updateMany({ where: { studentId: s }, data: { status: "WITHDRAWN" } });
    expect((await pay(s, "10.00")).error).toMatch(/no current enrolment/);
  });

  it("two payments at once cannot both pay the same balance, and get different receipt numbers", async () => {
    const s = await student();
    const only = await invoice(s, 10000, 20);
    const [a, b] = await Promise.all([pay(s, "70.00"), pay(s, "70.00")]);
    expect(a.ok && b.ok).toBe(true);
    const i = await inv(only);
    expect(i.balance).toBe(0);
    const allocated = await prisma.allocation.aggregate({ where: { invoiceId: only }, _sum: { amount: true } });
    expect(allocated._sum.amount).toBe(10000); // 70 + 30, never 140
    const credit = (await prisma.payment.aggregate({ where: { studentId: s }, _sum: { amount: true } }))._sum.amount! - 10000;
    expect(credit).toBe(4000);
    const numbers = (await prisma.payment.findMany({ where: { studentId: s }, select: { number: true } })).map((p) => p.number);
    expect(new Set(numbers).size).toBe(2);
  });

  it("the invoice lock, not the receipt-number clash, is what stops double allocation", async () => {
    // Different prefixes mean different receipt numbers, so nothing else can serialise the two payments.
    const s = await student();
    const only = await invoice(s, 10000, 20);
    const base = { tenantId, campusId, studentId: s, method: "CASH" as const, amount: 7000 };
    const [a, b] = await Promise.all([postPayment({ ...base, prefix: "AAA" }), postPayment({ ...base, prefix: "BBB" })]);
    expect(a.applied + b.applied).toBe(10000);
    expect(a.credit + b.credit).toBe(4000);
    expect((await inv(only)).balance).toBe(0);
    const allocated = await prisma.allocation.aggregate({ where: { invoiceId: only }, _sum: { amount: true } });
    expect(allocated._sum.amount).toBe(10000);
  });

  it("many payments at once all get unique receipt numbers", async () => {
    const students = await Promise.all([student(), student(), student(), student()]);
    const results = await Promise.all(students.map((s) => pay(s, "5.00")));
    expect(results.every((r) => r.ok)).toBe(true);
    const numbers = (await prisma.payment.findMany({ where: { tenantId }, select: { number: true } })).map((p) => p.number);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("keeps numbering after a payment is deleted instead of colliding for ever", async () => {
    const s = await student();
    const before = await prisma.payment.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } });
    expect(before.length).toBeGreaterThan(3);
    await prisma.payment.delete({ where: { id: before[1].id } }); // count now trails the highest number
    expect((await pay(s, "5.00")).ok).toBe(true);
    expect(await nextPaymentNumber(tenantId)).toBeGreaterThan(before.length);
  });

  it("a refund request reports problems as messages and needs adjustment rights", async () => {
    const s = await student();
    current = collector;
    expect((await issueRefund({}, fd({ studentId: s, amount: "10", reason: "Duplicate fee" }))).error).toMatch(/fee-adjustment rights/);
    current = adjuster;
    expect((await issueRefund({}, fd({ studentId: s, amount: "10", reason: "x" }))).error).toMatch(/reason/);
    expect((await issueRefund({}, fd({ studentId: s, amount: "10", reason: "Duplicate fee" }))).error).toMatch(/Only \$0\.00 of unapplied credit/);
    await pay(s, "40.00"); // no invoices: all of it is credit
    current = adjuster;
    const ok = await issueRefund({}, fd({ studentId: s, amount: "25.00", reason: "Duplicate fee" }));
    expect(ok.message).toMatch(/sent for approval/);
    expect(await prisma.approvalRequest.count({ where: { tenantId, requestType: "fee.adjust", status: "PENDING" } })).toBeGreaterThanOrEqual(1);
  });
});
