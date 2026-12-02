import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { matchLineManually, excludeLine, unmatchLine } from "@/app/portal/fees/bank-actions";
import { executeReversal } from "@/lib/payment-reversal";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

describe("bank reconciliation: two people on one line, and reversed receipts", () => {
  let tenantId: string, campusId: string, studentId: string, clerk: unknown;

  const payment = (amount: number, number = uid("RCP")) =>
    prisma.payment.create({ data: { tenantId, campusId, studentId, number, method: "BANK", amount, status: "CONFIRMED", receivedAt: new Date() } });
  const line = (amountCents: number) => prisma.bankStatementLine.create({ data: { tenantId, campusId, transactionDate: new Date(), amountCents, dedupeKey: uid("k") } });

  beforeAll(async () => {
    tenantId = (await makeTenant("Bank Race Org")).id;
    campusId = (await makeCampus(tenantId, "A")).id;
    studentId = (await makeStudent({ tenantId, campusId, firstName: "Ann", lastName: "One", admissionNumber: uid("A") })).id;
    clerk = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.collect"], scope: "CAMPUS", campusId })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  it("only one of several simultaneous matches of the same line wins, and the others are told", async () => {
    current = clerk;
    const l = await line(40_000);
    const payments = await Promise.all(Array.from({ length: 6 }, () => payment(40_000)));
    const results = await Promise.all(payments.map((p) => matchLineManually({}, fd({ lineId: l.id, paymentId: p.id }))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => r.error)).toHaveLength(5);
    const after = await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: l.id } });
    expect(after.status).toBe("MANUAL");
    expect(after.matchedPaymentId).toBe(payments[results.findIndex((r) => r.ok)].id);
  });

  it("matching and setting aside the same line together leaves it in one consistent state", async () => {
    current = clerk;
    const l = await line(25_000);
    const p = await payment(25_000);
    const results = await Promise.all([
      matchLineManually({}, fd({ lineId: l.id, paymentId: p.id })),
      excludeLine({}, fd({ lineId: l.id, note: "bank charge" })),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const after = await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: l.id } });
    if (after.status === "MANUAL") expect(after.matchedPaymentId).toBe(p.id);
    else expect(after.matchedPaymentId).toBeNull();
  });

  it("two people unmatching the same line: one succeeds", async () => {
    current = clerk;
    const l = await line(15_000);
    const p = await payment(15_000);
    await matchLineManually({}, fd({ lineId: l.id, paymentId: p.id }));
    const results = await Promise.all([unmatchLine({}, fd({ lineId: l.id })), unmatchLine({}, fd({ lineId: l.id }))]);
    expect(results.filter((r) => r.ok).length).toBeLessThanOrEqual(1);
    expect((await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: l.id } })).status).toBe("UNMATCHED");
  });

  it("reversing a receipt releases the bank line that was matched to it", async () => {
    current = clerk;
    const l = await line(60_000);
    const p = await payment(60_000, "RCP-REV-1");
    await matchLineManually({}, fd({ lineId: l.id, paymentId: p.id }));
    await prisma.$transaction((tx) => executeReversal(tx, { tenantId, paymentId: p.id, reason: "bounced" }));
    const after = await prisma.bankStatementLine.findUniqueOrThrow({ where: { id: l.id } });
    expect(after.status).toBe("UNMATCHED");
    expect(after.matchedPaymentId).toBeNull();
    expect(after.note).toMatch(/RCP-REV-1 was reversed/);
  });
});
