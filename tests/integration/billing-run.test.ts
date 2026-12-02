import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("next/navigation", () => ({ redirect: (u: string) => { throw new Error(`REDIRECT:${u}`); } }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { postBillingRun } from "@/app/portal/fees/actions";
import { postBilling, resolveBillingPreview, BillingBlocked } from "@/lib/billing-run";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };
const due = new Date("2030-03-01T00:00:00Z");

describe("billing run", () => {
  let tenantId: string, campusId: string, otherCampus: string, headId: string, actor: string;
  let biller: unknown, otherBiller: unknown, noRights: unknown;

  // Each test works on its own campus: a structure without a grade bills the whole campus.
  let cur = "";
  const fresh = async () => (cur = (await makeCampus(tenantId, uid("C"))).id);
  const structure = async (name: string, lines: { amount: number; installmentCount?: number }[], extra: Record<string, unknown> = {}) => {
    const s = await prisma.feeStructure.create({ data: { tenantId, campusId: cur || campusId, name, ...extra } });
    for (const l of lines) await prisma.feeStructureLine.create({ data: { tenantId, structureId: s.id, feeHeadId: headId, amount: l.amount, installmentCount: l.installmentCount ?? 1 } });
    return s.id;
  };
  const student = async (n: string, cId = cur || campusId) => (await makeStudent({ tenantId, campusId: cId, firstName: n, lastName: uid("S"), admissionNumber: uid("A") })).id;
  const run = (structureId: string, period: string, extra: Record<string, unknown> = {}) => postBilling({ tenantId, actorUserId: actor, feeStructureId: structureId, periodLabel: period, dueDate: due, ...extra });
  const invoicesFor = (structureId: string) => prisma.invoice.findMany({ where: { tenantId, feeStructureId: structureId }, orderBy: { number: "asc" } });

  beforeAll(async () => {
    tenantId = (await makeTenant("Billing Org")).id;
    campusId = (await makeCampus(tenantId, "Main")).id;
    otherCampus = (await makeCampus(tenantId, "Other")).id;
    headId = (await prisma.feeHead.create({ data: { tenantId, code: uid("T"), name: "Tuition" } })).id;
    const u = await makeUser({ tenantId, permissions: ["fee.read", "fee.bill"], scope: "CAMPUS", campusId });
    actor = u.id;
    biller = await authContextFor(u.id);
    otherBiller = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read", "fee.bill"], scope: "CAMPUS", campusId: otherCampus })).id);
    noRights = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read"], scope: "CAMPUS", campusId })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  it("invoices each active student once, applying their discount", async () => {
    await fresh();
    const s = await structure("Plain", [{ amount: 100_000 }]);
    const a = await student("Ann"), b = await student("Ben");
    await prisma.studentFeeAssignment.create({ data: { tenantId, studentId: b, feeStructureId: s, discountPct: 25, discountReason: "sibling" } });

    const res = await run(s, "Term 1");
    expect(res).toMatchObject({ invoiceCount: 2, students: 2, totalAmount: 175_000 });
    const invs = await invoicesFor(s);
    expect(invs.find((i) => i.studentId === a)?.total).toBe(100_000);
    expect(invs.find((i) => i.studentId === b)?.total).toBe(75_000);
    expect(new Set(invs.map((i) => i.number)).size).toBe(2);
    expect(await prisma.billingRun.count({ where: { id: res.runId, invoiceCount: 2, totalAmount: 175_000 } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { chainKey: tenantId, action: "fee.billing.post" } })).toBeGreaterThanOrEqual(1);
  });

  it("running the same period again bills nobody, including students billed by instalments", async () => {
    await fresh();
    const s = await structure("Instalments", [{ amount: 90_000, installmentCount: 3 }]);
    await student("Ivy");
    const first = await run(s, "Term 2");
    expect(first.invoiceCount).toBe(3);

    const again = await resolveBillingPreview(tenantId, s, "Term 2");
    expect(again!.rows.every((r) => r.alreadyInvoiced)).toBe(true);
    const second = await run(s, "Term 2");
    expect(second.invoiceCount).toBe(0);
    expect((await invoicesFor(s)).filter((i) => i.periodLabel.startsWith("Term 2"))).toHaveLength(3);
    // a different period is a different bill
    expect((await run(s, "Term 3")).invoiceCount).toBe(3);
    // "Term 2" must not be confused with "Term 20"
    expect((await run(s, "Term 20")).invoiceCount).toBe(3);
  });

  it("two people posting at once bill each student once with distinct numbers", async () => {
    await fresh();
    const s = await structure("Concurrent", [{ amount: 50_000 }]);
    for (const n of ["C1", "C2", "C3"]) await student(n);
    const results = await Promise.all([run(s, "Race"), run(s, "Race"), run(s, "Race")]);
    expect(results.reduce((t, r) => t + r.invoiceCount, 0)).toBe(3);
    const invs = await invoicesFor(s);
    expect(invs).toHaveLength(3);
    expect(new Set(invs.map((i) => i.studentId)).size).toBe(3);
    expect(new Set(invs.map((i) => i.number)).size).toBe(3);
  });

  it("refuses when the list changed since the preview and posts nothing", async () => {
    await fresh();
    const s = await structure("Preview", [{ amount: 10_000 }]);
    await student("P1");
    await expect(run(s, "Pv", { expected: 5 })).rejects.toThrow(BillingBlocked);
    expect(await invoicesFor(s)).toHaveLength(0);
    expect(await prisma.billingRun.count({ where: { tenantId, feeStructureId: s } })).toBe(0);
    expect((await run(s, "Pv", { expected: 1 })).invoiceCount).toBe(1);
  });

  it("refuses an inactive or expired structure and one with no lines", async () => {
    await fresh();
    await student("Q1");
    const off = await structure("Off", [{ amount: 10_000 }], { active: false });
    const expired = await structure("Expired", [{ amount: 10_000 }], { effectiveTo: new Date(Date.now() - 86_400_000) });
    const empty = await structure("Empty", []);
    await expect(run(off, "X")).rejects.toThrow(/not active/);
    await expect(run(expired, "X")).rejects.toThrow(/not active/);
    await expect(run(empty, "X")).rejects.toThrow(/no fee lines/);
    expect(await prisma.invoice.count({ where: { tenantId, feeStructureId: { in: [off, expired, empty] } } })).toBe(0);
  });

  it("bills transferred-in students, not students who left, and each student once", async () => {
    await fresh();
    const s = await structure("Statuses", [{ amount: 20_000 }]);
    const moved = await student("Moved"), gone = await student("Gone"), twice = await student("Twice");
    await prisma.enrollment.updateMany({ where: { studentId: moved }, data: { status: "TRANSFERRED_IN" } });
    await prisma.enrollment.updateMany({ where: { studentId: gone }, data: { status: "WITHDRAWN" } });
    const e = await prisma.enrollment.findFirstOrThrow({ where: { studentId: twice } });
    await prisma.enrollment.create({ data: { tenantId, studentId: twice, campusId: cur, sectionId: e.sectionId, gradeLevelId: e.gradeLevelId, academicYearId: e.academicYearId, status: "ACTIVE" } });
    const prev = await resolveBillingPreview(tenantId, s, "St");
    expect(prev!.rows.map((r) => r.studentId).sort()).toEqual([moved, twice].sort());
    await run(s, "St");
    expect(await prisma.invoice.count({ where: { tenantId, feeStructureId: s, studentId: twice } })).toBe(1);
    expect(await prisma.invoice.count({ where: { tenantId, feeStructureId: s, studentId: gone } })).toBe(0);
    expect(await prisma.invoice.count({ where: { tenantId, feeStructureId: s, studentId: moved } })).toBe(1);
  });

  it("a guardian gets one notice per student even when billed by instalments", async () => {
    await fresh();
    const s = await structure("Notices", [{ amount: 60_000, installmentCount: 3 }]);
    const stu = await student("Nina");
    const gp = await prisma.person.create({ data: { tenantId, firstName: "Gu", lastName: "Ardian" } });
    const g = await prisma.guardian.create({ data: { tenantId, personId: gp.id } });
    await prisma.guardianRelationship.create({ data: { tenantId, guardianId: g.id, studentId: stu, financiallyResponsible: true, receivesNotifications: true } });
    const gu = await makeUser({ tenantId, permissions: ["message.read"], scope: "ORG" });
    await prisma.user.update({ where: { id: gu.id }, data: { personId: gp.id } });
    await run(s, "Notice");
    const msgs = await prisma.message.findMany({ where: { tenantId, recipientUserId: gu.id } });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].relatedId).toBeTruthy();
    // a second student of another family still gets theirs (the shared empty key used to block them)
    const stu2 = await student("Omar");
    const gp2 = await prisma.person.create({ data: { tenantId, firstName: "Gu", lastName: "Two" } });
    const g2 = await prisma.guardian.create({ data: { tenantId, personId: gp2.id } });
    await prisma.guardianRelationship.create({ data: { tenantId, guardianId: g2.id, studentId: stu2, financiallyResponsible: true, receivesNotifications: true } });
    const gu2 = await makeUser({ tenantId, permissions: ["message.read"], scope: "ORG" });
    await prisma.user.update({ where: { id: gu2.id }, data: { personId: gp2.id } });
    await run(s, "Notice");
    expect(await prisma.message.count({ where: { tenantId, recipientUserId: gu2.id } })).toBe(1);
  });

  describe("the action", () => {
    it("needs fee.bill on the structure's campus and reports problems instead of throwing", async () => {
      cur = campusId;
      const s = await structure("Action", [{ amount: 10_000 }]);
      await student("Act");
      current = noRights;
      expect((await postBillingRun({}, fd({ feeStructureId: s, periodLabel: "A" }))).error).toMatch(/cannot run billing/);
      current = otherBiller;
      expect((await postBillingRun({}, fd({ feeStructureId: s, periodLabel: "A" }))).error).toMatch(/cannot run billing/);
      current = biller;
      expect((await postBillingRun({}, fd({ feeStructureId: s, periodLabel: " " }))).error).toMatch(/period label/i);
      expect((await postBillingRun({}, fd({ feeStructureId: s, periodLabel: "x".repeat(81) }))).error).toMatch(/too long/);
      expect((await postBillingRun({}, fd({ feeStructureId: s, periodLabel: "A", dueDate: "2030-02-31" }))).error).toMatch(/not a valid date/);
      expect((await postBillingRun({}, fd({ feeStructureId: s, periodLabel: "A", dueDate: "tomorrow" }))).error).toMatch(/not a valid date/);
      expect((await postBillingRun({}, fd({ feeStructureId: "nope", periodLabel: "A" }))).error).toMatch(/cannot run billing/);
      expect((await postBillingRun({}, fd({ feeStructureId: s, periodLabel: "A", expected: "99" }))).error).toMatch(/changed since the preview/);
      expect(await invoicesFor(s)).toHaveLength(0);
    });

    it("posts and goes to the invoice list with the count", async () => {
      cur = campusId;
      const s = await structure("Go", [{ amount: 10_000 }]);
      current = biller;
      const before = await prisma.invoice.count({ where: { tenantId } });
      await expect(postBillingRun({}, fd({ feeStructureId: s, periodLabel: "Go", dueDate: "2030-04-01" }))).rejects.toThrow(/REDIRECT:\/portal\/fees\/invoices\?posted=\d+/);
      const mine = await invoicesFor(s);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine[0].dueDate.toISOString().slice(0, 10)).toBe("2030-04-01");
      expect(await prisma.invoice.count({ where: { tenantId } })).toBe(before + mine.length);
    });
  });
});
