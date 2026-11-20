import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { composeAnnouncement, type ComposeState } from "@/app/portal/messages/compose/actions";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

type F = Record<string, string | string[]>;
const fd = (o: F) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x); return f; };
const run = async (as: unknown, o: F): Promise<ComposeState> => { current = as; return composeAnnouncement({}, fd(o)); };

describe("announcements and emergency broadcasts", () => {
  let tenantId: string, campusA: string, campusB: string, otherTenantCampus: string;
  let sender: unknown, orgSender: unknown, emergencySender: unknown, nobody: unknown;
  let staffA: string, staffB: string, staffOrg: string, staffRoleId: string;
  let guardAUser: string, guardOptOutUser: string, guardBUser: string, studentAUser: string;
  let gradeA: string, otherGrade: string;

  const person = async (first: string) => prisma.person.create({ data: { tenantId, firstName: first, lastName: uid("p") } });
  const staffUser = async (scope: "ORG" | "CAMPUS", campusId?: string) => {
    const u = await makeUser({ tenantId, permissions: ["message.read"], scope, campusId });
    const p = await person("Staff");
    await prisma.staff.create({ data: { tenantId, personId: p.id, employeeNumber: uid("E") } });
    await prisma.user.update({ where: { id: u.id }, data: { personId: p.id } });
    return u;
  };
  const guardianOf = async (studentId: string, opts: { login?: boolean; notify?: boolean } = {}) => {
    const p = await person("Guardian");
    const g = await prisma.guardian.create({ data: { tenantId, personId: p.id } });
    await prisma.guardianRelationship.create({ data: { tenantId, guardianId: g.id, studentId, receivesNotifications: opts.notify ?? true } });
    if (opts.login === false) return null;
    const u = await makeUser({ tenantId, permissions: ["message.read"], scope: "ORG" });
    await prisma.user.update({ where: { id: u.id }, data: { personId: p.id } });
    return u.id;
  };

  beforeAll(async () => {
    tenantId = (await makeTenant("Comms Org")).id;
    campusA = (await makeCampus(tenantId, "A")).id;
    campusB = (await makeCampus(tenantId, "B")).id;
    const other = await makeTenant("Other Org");
    otherTenantCampus = (await makeCampus(other.id, "X")).id;

    const sA = await makeStudent({ tenantId, campusId: campusA, firstName: "Ann", lastName: "A", admissionNumber: uid("A") });
    const sA2 = await makeStudent({ tenantId, campusId: campusA, firstName: "Al", lastName: "A", admissionNumber: uid("A2") });
    const sB = await makeStudent({ tenantId, campusId: campusB, firstName: "Bo", lastName: "B", admissionNumber: uid("B") });
    gradeA = (await prisma.enrollment.findFirstOrThrow({ where: { studentId: sA.id } })).gradeLevelId;
    otherGrade = (await prisma.enrollment.findFirstOrThrow({ where: { studentId: sB.id } })).gradeLevelId;

    guardAUser = (await guardianOf(sA.id))!;
    guardOptOutUser = (await guardianOf(sA2.id, { notify: false }))!;
    await guardianOf(sA2.id, { login: false }); // a guardian with no login at all
    guardBUser = (await guardianOf(sB.id))!;
    // a student with their own login
    const su = await makeUser({ tenantId, permissions: ["message.read"], scope: "ORG" });
    await prisma.user.update({ where: { id: su.id }, data: { personId: sA.personId } });
    studentAUser = su.id;

    staffA = (await staffUser("CAMPUS", campusA)).id;
    staffB = (await staffUser("CAMPUS", campusB)).id;
    staffOrg = (await staffUser("ORG")).id;
    staffRoleId = (await prisma.roleAssignment.findFirstOrThrow({ where: { userId: staffA } })).roleId;

    sender = await authContextFor((await makeUser({ tenantId, permissions: ["communication.send"], scope: "CAMPUS", campusId: campusA })).id);
    orgSender = await authContextFor((await makeUser({ tenantId, permissions: ["communication.send", "communication.emergency"], scope: "ORG" })).id);
    emergencySender = await authContextFor((await makeUser({ tenantId, permissions: ["communication.emergency"], scope: "CAMPUS", campusId: campusA })).id);
    nobody = await authContextFor((await makeUser({ tenantId, permissions: ["message.read"], scope: "ORG" })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  const everyone = { groups: ["STAFF", "GUARDIANS", "STUDENTS"], title: "Sports day moved", body: "Sports day is now on Friday." };

  it("a preview reports who would receive it and writes nothing", async () => {
    const before = await prisma.announcement.count({ where: { tenantId } });
    const r = await run(sender, { ...everyone, mode: "preview" });
    expect(r.ok).toBe(true);
    // campus A only: staffA + org staff, guardAUser (the opted-out guardian is excluded from a notice), the student
    expect(r.preview).toMatchObject({ staff: 2, guardians: 1, students: 1, total: 4, unreachable: 2 }); // unreachable: a guardian and a student with no login
    expect(await prisma.announcement.count({ where: { tenantId } })).toBe(before);
    expect(await prisma.message.count({ where: { tenantId, relatedType: "announcement" } })).toBe(0);
  });

  it("a campus-level sender cannot address a campus they have no rights on", async () => {
    const r = await run(sender, { ...everyone, campusIds: [campusB], mode: "preview" });
    expect(r.error).toMatch(/campuses you have sending rights on/);
  });

  it("refuses someone with no sending permission, and ids from another school", async () => {
    expect((await run(nobody, { ...everyone, mode: "preview" })).error).toMatch(/not authorized/);
    expect((await run(orgSender, { ...everyone, campusIds: [otherTenantCampus], mode: "preview" })).error).toMatch(/sending rights/);
    expect((await run(orgSender, { ...everyone, gradeLevelIds: [otherGrade], campusIds: [campusA], mode: "preview" })).error).toMatch(/does not belong/);
  });

  it("narrows by grade and by staff role", async () => {
    const g = await run(orgSender, { groups: ["GUARDIANS", "STUDENTS"], gradeLevelIds: [gradeA], campusIds: [campusA], title: "Grade note", body: "hello there", mode: "preview" });
    expect(g.preview).toMatchObject({ guardians: 1, students: 1, staff: 0 });
    const s = await run(orgSender, { groups: ["STAFF"], roleIds: [staffRoleId], title: "Staff note", body: "hello staff", mode: "preview" });
    expect(s.preview?.staff).toBe(1);
  });

  it("sends only with the previewed count, delivers to exactly the previewed people, and cannot double-send", async () => {
    const o = { ...everyone, title: "Fee deadline", mode: "send" };
    expect((await run(sender, o)).error).toMatch(/audience changed/); // no preview count carried
    expect((await run(sender, { ...o, expected: "99" })).error).toMatch(/audience changed/);

    const sent = await run(sender, { ...o, expected: "4" });
    expect(sent.ok).toBe(true);
    const id = sent.announcementId!;
    const recips = await prisma.announcementRecipient.findMany({ where: { announcementId: id } });
    expect(recips.map((r) => r.userId).sort()).toEqual([staffA, staffOrg, guardAUser, studentAUser].sort());
    expect(recips.every((r) => r.messageId)).toBe(true);
    expect(await prisma.message.count({ where: { tenantId, relatedId: id } })).toBe(4);
    // not the other campus, not the opted-out guardian
    expect(await prisma.message.count({ where: { relatedId: id, recipientUserId: { in: [staffB, guardBUser, guardOptOutUser] } } })).toBe(0);
    const row = await prisma.announcement.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "SENT", recipientCount: 4, kind: "NOTICE" });
    expect(await prisma.auditEvent.count({ where: { tenantId, action: "communication.announcement.sent", targetId: id } })).toBe(1);

    // the same message again within a minute is a double click
    const again = await run(sender, { ...o, expected: "4" });
    expect(again.announcementId).toBe(id);
    expect(await prisma.announcement.count({ where: { tenantId, title: "Fee deadline" } })).toBe(1);
    expect(await prisma.message.count({ where: { tenantId, relatedId: id } })).toBe(4);
  });

  it("a notice respects a recipient's channel opt-out and quiet hours; an emergency does not", async () => {
    await prisma.notificationPreference.create({ data: { tenantId, userId: guardAUser, category: "ANNOUNCEMENT", channel: "EMAIL", enabled: false } });
    await prisma.notificationSetting.upsert({ where: { userId: guardAUser }, create: { tenantId, userId: guardAUser, quietHoursStartHour: 0, quietHoursEndHour: 23 }, update: { quietHoursStartHour: 0, quietHoursEndHour: 23 } });

    const notice = await run(orgSender, { groups: ["GUARDIANS"], campusIds: [campusA], title: "Library hours", body: "New hours from Monday.", mode: "send", expected: "1" });
    const nMsg = await prisma.message.findFirstOrThrow({ where: { relatedId: notice.announcementId, recipientUserId: guardAUser }, include: { deliveries: true } });
    expect(nMsg.deliveries.map((d) => d.status)).toEqual(["SKIPPED"]);

    // emergency: the opted-out guardian too, over SMS + email + push, past opt-out and quiet hours
    const pre = await run(orgSender, { groups: ["GUARDIANS"], campusIds: [campusA], kind: "EMERGENCY", title: "Lockdown", body: "Stay inside. Doors are locked.", reason: "Intruder reported", mode: "preview" });
    expect(pre.preview?.guardians).toBe(2); // reaches the opted-out guardian as well; the login-less one stays unreachable
    const send = await run(orgSender, { groups: ["GUARDIANS"], campusIds: [campusA], kind: "EMERGENCY", title: "Lockdown", body: "Stay inside. Doors are locked.", reason: "Intruder reported", mode: "send", expected: String(pre.preview!.total), confirm: "yes" });
    expect(send.ok).toBe(true);
    const eMsg = await prisma.message.findFirstOrThrow({ where: { relatedId: send.announcementId, recipientUserId: guardAUser }, include: { deliveries: true } });
    expect(eMsg.title).toBe("EMERGENCY: Lockdown");
    expect(eMsg.deliveries.map((d) => d.channel).sort()).toEqual(["EMAIL", "PUSH", "SMS"]);
    expect(eMsg.deliveries.find((d) => d.channel === "EMAIL")?.status).toBe("SENT");
    expect(await prisma.message.count({ where: { relatedId: send.announcementId, recipientUserId: guardOptOutUser } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { tenantId, action: "communication.emergency.sent", targetId: send.announcementId } })).toBe(1);
  });

  it("an emergency needs its own permission, a reason, a confirmation, and a short message", async () => {
    const base = { groups: ["STAFF"], kind: "EMERGENCY", title: "Fire drill", body: "Evacuate now.", reason: "Real fire alarm", campusIds: [campusA] };
    expect((await run(sender, { ...base, mode: "preview" })).error).toMatch(/not authorized to send emergency/); // send-only role
    expect((await run(emergencySender, { ...base, reason: "", mode: "preview" })).error).toMatch(/why this is an emergency/);
    expect((await run(emergencySender, { ...base, body: "x".repeat(400), mode: "preview" })).error).toMatch(/limit is 320/);
    const pre = await run(emergencySender, { ...base, mode: "preview" });
    expect(pre.ok).toBe(true);
    expect((await run(emergencySender, { ...base, mode: "send", expected: String(pre.preview!.total) })).error).toMatch(/confirm this is an emergency/);
    // an emergency-only sender cannot send an ordinary announcement
    expect((await run(emergencySender, { ...everyone, mode: "preview" })).error).toMatch(/not authorized to send announcements/);
  });
});
