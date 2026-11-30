import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { applyLateFeesAction } from "@/app/portal/fees/late-fees/actions";
import { previewLateFees, applyLateFees, chargeLateFee } from "@/lib/late-fees-server";
import { recomputeInvoice } from "@/lib/finance-server";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.append(k, v); return f; };

describe("automatic late fees", () => {
  let tenantId: string, campusId: string, otherCampus: string;
  let billerCtx: unknown, otherCampusBiller: unknown, readerCtx: unknown;
  let students: string[] = [];
  const inv: Record<string, string> = {};

  const invoice = async (key: string, studentId: string, o: { campus?: string; due: number; total?: number; balance?: number; status?: "OPEN" | "PARTIAL" | "PAID" | "VOID" }) => {
    const total = o.total ?? 10000;
    inv[key] = (await prisma.invoice.create({
      data: { tenantId, campusId: o.campus ?? campusId, studentId, number: uid("INV"), periodLabel: "T1", dueDate: daysAgo(o.due), total, subtotal: total, balance: o.balance ?? total, status: o.status ?? "OPEN" },
    })).id;
  };
  const setOrg = (key: string, value: string) => prisma.orgSetting.upsert({ where: { tenantId_key: { tenantId, key } }, create: { tenantId, key, value }, update: { value } });

  beforeAll(async () => {
    tenantId = (await makeTenant("Late Fee Org")).id;
    campusId = (await makeCampus(tenantId, "A")).id;
    otherCampus = (await makeCampus(tenantId, "B")).id;
    for (let i = 0; i < 8; i++) students.push((await makeStudent({ tenantId, campusId: i === 7 ? otherCampus : campusId, firstName: `S${i}`, lastName: "Late", admissionNumber: uid("adm") })).id);
    await setOrg("fees.lateFeeCents", "750");
    await setOrg("fees.graceperiodDays", "7");

    await invoice("late", students[0], { due: 20 });
    await invoice("partial", students[1], { due: 20, status: "PARTIAL", balance: 4000 });
    await invoice("withinGrace", students[2], { due: 5 });
    await invoice("notDue", students[3], { due: -10 });
    await invoice("paid", students[4], { due: 40, status: "PAID", balance: 0 });
    await invoice("planned", students[5], { due: 40 });
    await prisma.paymentPlan.create({ data: { tenantId, studentId: students[5], campusId, invoiceId: inv.planned, totalAmount: 10000 } });
    await invoice("void", students[6], { due: 40, status: "VOID" });
    await invoice("elsewhere", students[7], { due: 40, campus: otherCampus });

    billerCtx = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.bill"], scope: "CAMPUS", campusId })).id);
    otherCampusBiller = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.bill"], scope: "CAMPUS", campusId: otherCampus })).id);
    readerCtx = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read"], scope: "CAMPUS", campusId })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  it("previews only unpaid, past-grace invoices of that campus with no payment plan", async () => {
    const p = await previewLateFees(tenantId, campusId);
    expect(p.feeCents).toBe(750);
    expect(p.graceDays).toBe(7);
    expect(p.candidates.map((c) => c.invoiceId).sort()).toEqual([inv.late, inv.partial].sort());
    expect(p.total).toBe(1500);
  });

  it("refuses without fee.bill, or for a campus the person does not hold", async () => {
    current = readerCtx;
    expect((await applyLateFeesAction({}, fd({ campusId, expected: "2" }))).error).toMatch(/cannot run billing/);
    current = otherCampusBiller;
    expect((await applyLateFeesAction({}, fd({ campusId, expected: "2" }))).error).toMatch(/cannot run billing/);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.late } })).lateFeeAppliedAt).toBeNull();
  });

  it("will not charge when the list changed since the preview", async () => {
    current = billerCtx;
    const r = await applyLateFeesAction({}, fd({ campusId, expected: "5" }));
    expect(r.error).toMatch(/changed since you previewed/);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.late } })).total).toBe(10000);
    expect((await applyLateFeesAction({}, fd({ campusId, expected: "0" }))).error).toMatch(/Preview/);
  });

  it("adds one line, raises total and balance, notifies, and audits", async () => {
    const guardianPerson = await prisma.person.create({ data: { tenantId, firstName: "Gu", lastName: "Ardian" } });
    const g = await prisma.guardian.create({ data: { tenantId, personId: guardianPerson.id } });
    await prisma.guardianRelationship.create({ data: { tenantId, guardianId: g.id, studentId: students[0], financiallyResponsible: true, receivesNotifications: true } });
    const gu = await makeUser({ tenantId, permissions: ["message.read"], scope: "ORG" });
    await prisma.user.update({ where: { id: gu.id }, data: { personId: guardianPerson.id } });

    current = billerCtx;
    const r = await applyLateFeesAction({}, fd({ campusId, expected: "2" }));
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/2 invoices/);

    const late = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.late }, include: { lines: true } });
    expect(late.total).toBe(10750);
    expect(late.subtotal).toBe(10750);
    expect(late.balance).toBe(10750);
    expect(late.lateFeeAppliedAt).not.toBeNull();
    expect(late.lines).toHaveLength(1);
    expect(late.lines[0].amount).toBe(750);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.partial } })).balance).toBe(4750);

    expect(await prisma.message.count({ where: { tenantId, recipientUserId: gu.id, relatedId: inv.late, title: { startsWith: "Late fee added" } } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { chainKey: tenantId, action: "fee.late_fee.applied" } })).toBe(1);
    // untouched
    for (const k of ["withinGrace", "notDue", "paid", "planned", "void", "elsewhere"]) {
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv[k] } })).lateFeeAppliedAt, k).toBeNull();
    }
  });

  it("charges each invoice once, however many times it runs", async () => {
    expect((await previewLateFees(tenantId, campusId)).candidates).toHaveLength(0);
    const again = await applyLateFees({ tenantId, campusId, actorUserId: null });
    expect(again).toMatchObject({ ok: true, charged: 0 });
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.late } })).total).toBe(10750);
  });

  it("keeps the balance right when a payment is allocated afterwards", async () => {
    const pay = await prisma.payment.create({ data: { tenantId, campusId, studentId: students[0], number: uid("R"), method: "CASH", amount: 3000, status: "CONFIRMED", receivedAt: new Date() } });
    await prisma.allocation.create({ data: { tenantId, paymentId: pay.id, invoiceId: inv.late, amount: 3000 } });
    await prisma.$transaction((tx) => recomputeInvoice(tx, inv.late));
    const i = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.late } });
    expect(i.balance).toBe(7750);
    expect(i.status).toBe("PARTIAL");
  });

  it("charges exactly once even when a stale preview is applied twice", async () => {
    await invoice("race", students[2], { due: 60 });
    const head = await prisma.feeHead.findFirstOrThrow({ where: { tenantId, code: "LATE-FEE" } });
    const args = { tenantId, invoiceId: inv.race, feeHeadId: head.id, feeCents: 750, dueDate: daysAgo(60), now: new Date() };
    const results = await Promise.all([chargeLateFee(args), chargeLateFee(args), chargeLateFee(args)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const race = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.race }, include: { lines: true } });
    expect(race.total).toBe(10750);
    expect(race.lines).toHaveLength(1);
  });

  it("does not charge an invoice that was paid after the preview", async () => {
    await invoice("justPaid", students[3], { due: 60 });
    const head = await prisma.feeHead.findFirstOrThrow({ where: { tenantId, code: "LATE-FEE" } });
    await prisma.invoice.update({ where: { id: inv.justPaid }, data: { status: "PAID", balance: 0 } });
    expect(await chargeLateFee({ tenantId, invoiceId: inv.justPaid, feeHeadId: head.id, feeCents: 750, dueDate: daysAgo(60), now: new Date() })).toBe(false);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.justPaid } })).total).toBe(10000);
  });

  it("honours a campus-level fee of 0 as 'off'", async () => {
    await prisma.campusSetting.create({ data: { tenantId, campusId: otherCampus, key: "fees.lateFeeCents", value: "0" } });
    const p = await previewLateFees(tenantId, otherCampus);
    expect(p.candidates).toHaveLength(0);
    const r = await applyLateFees({ tenantId, campusId: otherCampus, actorUserId: null });
    expect(r.ok).toBe(false);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.elsewhere } })).lateFeeAppliedAt).toBeNull();
  });
});
