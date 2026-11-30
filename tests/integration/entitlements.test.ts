import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { checkLimit, getUsageSummary, getTenantUsage } from "@/lib/entitlements";
import { prisma, makeTenant, makeCampus, makeStudent, cleanupAll, uid, TEST_PREFIX } from "./helpers";

describe("plan limits (entitlements)", () => {
  const planIds: string[] = [];
  let tenantId: string;
  let campusId: string;

  const planWith = async (maxStudents: number, maxCampuses: number) => {
    const plan = await prisma.plan.create({
      data: { code: `${TEST_PREFIX}${uid("plan")}`, name: "Test plan", maxStudents, maxCampuses },
    });
    planIds.push(plan.id);
    return plan;
  };
  const subscribe = (tid: string, planId: string) =>
    prisma.subscription.upsert({
      where: { tenantId: tid },
      create: { tenantId: tid, planId, status: "ACTIVE" },
      update: { planId },
    });
  const addStudent = (name: string) =>
    makeStudent({ tenantId, campusId, firstName: name, lastName: "L", admissionNumber: uid("adm") });

  beforeAll(async () => {
    tenantId = (await makeTenant("Limits Org")).id;
    campusId = (await makeCampus(tenantId, "Main")).id;
  });

  afterAll(async () => {
    await cleanupAll();
    await prisma.plan.deleteMany({ where: { id: { in: planIds } } });
    await prisma.$disconnect();
  });

  it("allows everything when the school has no subscription", async () => {
    expect(await checkLimit(tenantId, "students", 1000)).toBeNull();
    expect(await getTenantUsage(tenantId)).toBeNull();
  });

  it("blocks at the boundary and names the plan, the limit and the usage", async () => {
    await subscribe(tenantId, (await planWith(2, 5)).id);
    await addStudent("One");
    expect(await checkLimit(tenantId, "students", 1)).toBeNull();
    const two = await checkLimit(tenantId, "students", 2);
    expect(two).toMatch(/allows 2 students and you have 1/);
    await addStudent("Two");
    expect(await checkLimit(tenantId, "students", 1)).toMatch(/Upgrade/);
  });

  it("counts transferred-in students but not students who have left", async () => {
    const before = (await getUsageSummary(tenantId)).students.used;
    const s = await addStudent("Mover");
    const enrollment = await prisma.enrollment.findFirstOrThrow({ where: { studentId: s.id } });
    expect((await getUsageSummary(tenantId)).students.used).toBe(before + 1);

    await prisma.enrollment.update({ where: { id: enrollment.id }, data: { status: "TRANSFERRED_IN" } });
    expect((await getUsageSummary(tenantId)).students.used).toBe(before + 1);

    for (const status of ["TRANSFERRED_OUT", "WITHDRAWN", "ALUMNI", "COMPLETED"] as const) {
      await prisma.enrollment.update({ where: { id: enrollment.id }, data: { status } });
      expect((await getUsageSummary(tenantId)).students.used, status).toBe(before);
    }
  });

  it("does not count closed campuses toward the campus limit", async () => {
    await subscribe(tenantId, (await planWith(100, 2)).id);
    const second = await makeCampus(tenantId, "Second");
    expect(await checkLimit(tenantId, "campuses", 1)).toMatch(/allows 2 campuses and you have 2/);
    await prisma.campus.update({ where: { id: second.id }, data: { status: "CLOSED" } });
    expect(await checkLimit(tenantId, "campuses", 1)).toBeNull();
  });

  it("lets the latest plan version override the plan's own limits", async () => {
    const plan = await planWith(1, 1);
    await subscribe(tenantId, plan.id);
    expect(await checkLimit(tenantId, "students", 1)).not.toBeNull();
    await prisma.planVersion.create({
      data: { planId: plan.id, effectiveFrom: new Date(), priceCents: 0, limits: { maxStudents: 500, maxCampuses: 3 } },
    });
    expect(await checkLimit(tenantId, "students", 1)).toBeNull();
    const usage = await getUsageSummary(tenantId);
    expect(usage.students.limit).toBe(500);
    expect(usage.campuses.limit).toBe(3);
  });

  it("reports a school that is over its limit without refusing to read its data", async () => {
    await subscribe(tenantId, (await planWith(1, 1)).id);
    const usage = await getTenantUsage(tenantId);
    expect(usage?.overLimit).toBe(true);
    expect(usage?.studentsOverBy).toBeGreaterThan(0);
    expect(await checkLimit(tenantId, "students", 1)).not.toBeNull();
  });
});
