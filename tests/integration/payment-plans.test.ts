import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { createPaymentPlan, cancelPaymentPlan } from "@/app/portal/fees/actions";
import { postPayment } from "@/lib/finance-server";
import { previewLateFees } from "@/lib/late-fees-server";
import { executeReversal } from "@/lib/payment-reversal";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

describe("payment plans", () => {
  let tenantId: string, campusId: string, otherCampus: string, collector: unknown, reader: unknown, otherCollector: unknown;

  const invoice = async (total: number, dueDaysAgo = -30) => {
    const studentId = (await makeStudent({ tenantId, campusId, firstName: "Plan", lastName: uid("S"), admissionNumber: uid("A") })).id;
    const inv = await prisma.invoice.create({ data: { tenantId, campusId, studentId, number: uid("INV"), periodLabel: "T1", dueDate: daysAgo(dueDaysAgo), total, subtotal: total, balance: total } });
    return { id: inv.id, studentId };
  };
  const plan = (invoiceId: string, installments = "3") => { current = collector; return createPaymentPlan({}, fd({ invoiceId, installments })); };
  const load = (invoiceId: string) => prisma.paymentPlan.findFirstOrThrow({ where: { invoiceId }, orderBy: { createdAt: "desc" }, include: { installments: { orderBy: { dueDate: "asc" } } } });
  const pay = (studentId: string, amount: number) => postPayment({ tenantId, campusId, studentId, method: "CASH", amount, prefix: "PP" });

  beforeAll(async () => {
    tenantId = (await makeTenant("Plan Org")).id;
    campusId = (await makeCampus(tenantId, "A")).id;
    otherCampus = (await makeCampus(tenantId, "B")).id;
    collector = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.collect"], scope: "CAMPUS", campusId })).id);
    reader = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read"], scope: "CAMPUS", campusId })).id);
    otherCollector = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.collect"], scope: "CAMPUS", campusId: otherCampus })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  it("needs collect rights on the invoice's campus and validates input with messages", async () => {
    const { id } = await invoice(30_000);
    current = reader;
    expect((await createPaymentPlan({}, fd({ invoiceId: id, installments: "3" }))).error).toMatch(/permission/i);
    current = otherCollector;
    expect((await createPaymentPlan({}, fd({ invoiceId: id, installments: "3" }))).error).toMatch(/permission/i);
    expect((await plan(id, "1")).error).toMatch(/between 2 and 24/);
    expect((await plan(id, "x")).error).toMatch(/between 2 and 24/);
    expect((await plan(id, "25")).error).toMatch(/between 2 and 24/);
    expect(await prisma.paymentPlan.count({ where: { invoiceId: id } })).toBe(0);
    const paid = await invoice(1_000);
    await prisma.invoice.update({ where: { id: paid.id }, data: { balance: 0, status: "PAID" } });
    expect((await plan(paid.id)).error).toMatch(/no outstanding balance/);
  });

  it("splits the balance exactly, puts the odd cents on the last instalment, and spaces the dates by month", async () => {
    const { id } = await invoice(10_000);
    const r = await plan(id, "3");
    expect(r.ok).toBe(true);
    const p = await load(id);
    expect(p.installments.map((i) => i.amount)).toEqual([3333, 3333, 3334]);
    expect(p.installments.reduce((s, i) => s + i.amount, 0)).toBe(10_000);
    expect(p.totalAmount).toBe(10_000);
    expect(p.installments[1].dueDate.getTime()).toBeGreaterThan(p.installments[0].dueDate.getTime());
    expect(await prisma.auditEvent.count({ where: { chainKey: tenantId, action: "fee.paymentplan.created", targetId: id } })).toBe(1);
  });

  it("clamps month ends instead of rolling into the next month", async () => {
    const studentId = (await makeStudent({ tenantId, campusId, firstName: "Jan", lastName: uid("S"), admissionNumber: uid("A") })).id;
    const inv = await prisma.invoice.create({ data: { tenantId, campusId, studentId, number: uid("INV"), periodLabel: "T", dueDate: new Date("2099-01-31T00:00:00Z"), total: 9000, subtotal: 9000, balance: 9000 } });
    await plan(inv.id, "3");
    const p = await load(inv.id);
    expect(p.installments.map((i) => i.dueDate.toISOString().slice(0, 10))).toEqual(["2099-01-31", "2099-02-28", "2099-03-31"]);
  });

  it("allows one active plan: a second is refused, also when two are created together", async () => {
    const a = await invoice(20_000);
    expect((await plan(a.id)).ok).toBe(true);
    expect((await plan(a.id)).error).toMatch(/already exists/);
    const b = await invoice(20_000);
    current = collector;
    const rs = await Promise.all(Array.from({ length: 12 }, () => createPaymentPlan({}, fd({ invoiceId: b.id, installments: "2" }))));
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(await prisma.paymentPlan.count({ where: { invoiceId: b.id } })).toBe(1);
  });

  it("waits for anyone else working on the invoice, so the check and the balance it uses are current", async () => {
    const { id } = await invoice(12_000);
    current = collector;
    let finished = false;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${id} FOR UPDATE`;
      await held;
    });
    await new Promise((r) => setTimeout(r, 150));
    const attempt = createPaymentPlan({}, fd({ invoiceId: id, installments: "2" })).then((r) => ((finished = true), r));
    await new Promise((r) => setTimeout(r, 500));
    expect(finished).toBe(false);
    release();
    await holder;
    expect((await attempt).ok).toBe(true);
  });

  it("follows the invoice: payments fill instalments oldest first, full payment completes it, a reversal reopens it", async () => {
    const { id, studentId } = await invoice(9_000);
    await plan(id, "3");
    await pay(studentId, 4_000);
    let p = await load(id);
    expect(p.installments.map((i) => [i.status, i.paidAmount])).toEqual([["PAID", 3000], ["PENDING", 1000], ["PENDING", 0]]);
    expect(p.paidAmount).toBe(4_000);
    expect(p.status).toBe("ACTIVE");

    const last = await pay(studentId, 5_000);
    p = await load(id);
    expect(p.installments.every((i) => i.status === "PAID")).toBe(true);
    expect(p.status).toBe("COMPLETED");

    await prisma.$transaction((tx) => executeReversal(tx, { tenantId, paymentId: last.paymentId, reason: "bounced" }));
    p = await load(id);
    expect(p.status).toBe("ACTIVE");
    expect(p.installments.map((i) => i.status)).toEqual(["PAID", "PENDING", "PENDING"]);
    expect(p.paidAmount).toBe(4_000);
  });

  it("can be cancelled once, by someone with collect rights, and a new plan can follow", async () => {
    const { id } = await invoice(8_000);
    await plan(id, "2");
    const p = await load(id);
    current = reader;
    expect((await cancelPaymentPlan({}, fd({ planId: p.id }))).error).toMatch(/permission/i);
    current = collector;
    const rs = await Promise.all([cancelPaymentPlan({}, fd({ planId: p.id })), cancelPaymentPlan({}, fd({ planId: p.id }))]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect((await load(id)).status).toBe("CANCELLED");
    expect((await plan(id, "4")).ok).toBe(true);
  });

  it("excuses late fees only while the plan is being kept", async () => {
    for (const [key, value] of [["fees.lateFeeCents", "500"], ["fees.graceperiodDays", "5"]])
      await prisma.orgSetting.upsert({ where: { tenantId_key: { tenantId, key } }, create: { tenantId, key, value }, update: { value } });
    const { id } = await invoice(30_000, 60); // due 60 days ago
    const hasCandidate = async () => (await previewLateFees(tenantId, campusId, new Date())).candidates.some((c) => c.invoiceId === id);
    expect(await hasCandidate()).toBe(true);
    // plan whose first instalment is due now-ish (base date is today because the invoice is overdue)
    await plan(id, "3");
    expect(await hasCandidate()).toBe(false);
    // an unpaid instalment now past the grace period brings the late fee back
    const p = await load(id);
    await prisma.paymentPlanInstallment.update({ where: { id: p.installments[0].id }, data: { dueDate: daysAgo(10) } });
    expect(await hasCandidate()).toBe(true);
    // paying that instalment excuses it again
    await prisma.paymentPlanInstallment.update({ where: { id: p.installments[0].id }, data: { status: "PAID", paidAmount: 10_000 } });
    expect(await hasCandidate()).toBe(false);
    // cancelling ends the excuse
    await prisma.paymentPlan.update({ where: { id: p.id }, data: { status: "CANCELLED" } });
    expect(await hasCandidate()).toBe(true);
  });
});
