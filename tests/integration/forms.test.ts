import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { createForm, closeForm, remindForm, type CreateFormState } from "@/app/portal/messages/forms/actions";
import { respondToForm, type RespondState } from "@/app/portal/forms/actions";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

type F = Record<string, string | string[]>;
const fd = (o: F) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x); return f; };
const create = async (as: unknown, o: F): Promise<CreateFormState> => { current = as; return createForm({}, fd(o)); };
const respond = async (as: unknown, o: F): Promise<RespondState> => { current = as; return respondToForm({}, fd(o)); };

const survey = JSON.stringify([
  { id: "q1", type: "CHOICE", label: "How was the term?", required: true, options: ["Good", "Poor"] },
  { id: "q2", type: "TEXT", label: "Anything else?", required: false },
]);

describe("forms, surveys and consent requests", () => {
  let tenantId: string, campusA: string, campusB: string;
  let campusSender: unknown, orgSender: unknown, nobody: unknown, otherSchoolSender: unknown;
  let parentOne: string, parentTwo: string, parentCtx: unknown, parentTwoCtx: unknown, optedOutParent: string;
  let childA1: string, childA2: string;

  const person = async (first: string) => prisma.person.create({ data: { tenantId, firstName: first, lastName: uid("p") } });
  const guardianOf = async (studentIds: string[], opts: { notify?: boolean; user?: string } = {}) => {
    const p = await person("Guardian");
    const g = await prisma.guardian.create({ data: { tenantId, personId: p.id } });
    for (const studentId of studentIds) await prisma.guardianRelationship.create({ data: { tenantId, guardianId: g.id, studentId, receivesNotifications: opts.notify ?? true } });
    const u = await makeUser({ tenantId, permissions: ["message.read"], scope: "ORG" });
    await prisma.user.update({ where: { id: u.id }, data: { personId: p.id } });
    return u.id;
  };

  beforeAll(async () => {
    tenantId = (await makeTenant("Forms Org")).id;
    campusA = (await makeCampus(tenantId, "A")).id;
    campusB = (await makeCampus(tenantId, "B")).id;
    const other = await makeTenant("Other Forms Org");
    otherSchoolSender = await authContextFor((await makeUser({ tenantId: other.id, permissions: ["communication.forms"], scope: "ORG" })).id);

    childA1 = (await makeStudent({ tenantId, campusId: campusA, firstName: "Ann", lastName: "One", admissionNumber: uid("A1") })).id;
    childA2 = (await makeStudent({ tenantId, campusId: campusA, firstName: "Al", lastName: "Two", admissionNumber: uid("A2") })).id;
    const childB = (await makeStudent({ tenantId, campusId: campusB, firstName: "Bo", lastName: "B", admissionNumber: uid("B") })).id;

    parentOne = await guardianOf([childA1, childA2]); // two children on campus A
    parentTwo = await guardianOf([childA1]);
    optedOutParent = await guardianOf([childA2], { notify: false });
    await guardianOf([childB]);
    parentCtx = await authContextFor(parentOne);
    parentTwoCtx = await authContextFor(parentTwo);

    campusSender = await authContextFor((await makeUser({ tenantId, permissions: ["communication.forms"], scope: "CAMPUS", campusId: campusA })).id);
    orgSender = await authContextFor((await makeUser({ tenantId, permissions: ["communication.forms"], scope: "ORG" })).id);
    nobody = await authContextFor((await makeUser({ tenantId, permissions: ["message.read", "communication.send"], scope: "ORG" })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  const base = { kind: "SURVEY", title: "Term survey", description: "Tell us how it went.", questions: survey, groups: ["GUARDIANS"] };
  const send = async (as: unknown, o: F, expected?: number) => {
    const p = await create(as, { ...o, mode: "preview" });
    expect(p.ok, p.error).toBe(true);
    return create(as, { ...o, mode: "send", expected: String(expected ?? p.preview!.total) });
  };

  it("a preview reports the audience and writes nothing", async () => {
    const r = await create(campusSender, { ...base, mode: "preview" });
    // Campus A guardians: parentOne, parentTwo and the opted-out parent. A consent or survey must not skip a parent
    // who turned announcements off.
    expect(r.preview).toMatchObject({ people: 3, guardians: 3, total: 3 });
    expect(await prisma.form.count({ where: { tenantId } })).toBe(0);
  });

  it("refuses people without the forms permission, other campuses, and unreadable questions", async () => {
    expect((await create(nobody, { ...base, mode: "preview" })).error).toMatch(/not authorized/);
    expect((await create(campusSender, { ...base, campusIds: [campusB], mode: "preview" })).error).toMatch(/campuses you have sending rights on/);
    expect((await create(campusSender, { ...base, questions: "nonsense", mode: "preview" })).error).toMatch(/could not be read/);
    expect((await create(campusSender, { ...base, questions: "[]", mode: "preview" })).error).toMatch(/at least one question/);
    expect((await create(campusSender, { ...base, anonymous: "yes", kind: "CONSENT", description: "Agree to the trip please", mode: "preview" })).error).toMatch(/Only a survey can be anonymous/);
    expect((await create(campusSender, { ...base, groups: ["STAFF"], perChild: "yes", mode: "preview" })).error).toMatch(/only applies when the form goes to parents/);
    expect((await create(campusSender, { ...base, closesAt: "2020-01-01", mode: "preview" })).error).toMatch(/future/);
    // Grade and section ids from another campus cannot be smuggled in.
    const gradeB = (await prisma.gradeLevel.findFirstOrThrow({ where: { campusId: campusB } })).id;
    expect((await create(orgSender, { ...base, campusIds: [campusA], gradeLevelIds: [gradeB], mode: "preview" })).error).toMatch(/does not belong/);
  });

  it("a send must carry the previewed count, and a double click does not send twice", async () => {
    const o = { ...base, title: "Count check" };
    expect((await create(campusSender, { ...o, mode: "send", expected: "99" })).error).toMatch(/audience changed/);
    expect(await prisma.form.count({ where: { tenantId, title: "Count check" } })).toBe(0);
    const first = await send(campusSender, o);
    expect(first.ok).toBe(true);
    const again = await send(campusSender, o);
    expect(again.formId).toBe(first.formId);
    expect(await prisma.form.count({ where: { tenantId, title: "Count check" } })).toBe(1);
  });

  it("sends, notifies each person once, audits, and the recipient can answer exactly once", async () => {
    const r = await send(campusSender, { ...base, title: "Answer once" });
    const formId = r.formId!;
    const form = await prisma.form.findUniqueOrThrow({ where: { id: formId }, include: { recipients: true } });
    expect(form.recipientCount).toBe(3);
    expect(form.recipients).toHaveLength(3);
    expect(await prisma.message.count({ where: { tenantId, relatedType: "form", relatedId: formId } })).toBe(3);
    expect(await prisma.auditEvent.count({ where: { tenantId, action: "communication.form.created", targetId: formId } })).toBe(1);

    const mine = form.recipients.find((x) => x.userId === parentOne)!;
    const bad = await respond(parentCtx, { recipientId: mine.id }); // required question missing
    expect(bad.error).toMatch(/How was the term/);
    const ok = await respond(parentCtx, { recipientId: mine.id, a_q1: "Good", a_q2: "Nice" });
    expect(ok.ok).toBe(true);
    expect((await respond(parentCtx, { recipientId: mine.id, a_q1: "Poor" })).error).toMatch(/already responded/);
    const saved = await prisma.formResponse.findUniqueOrThrow({ where: { recipientId: mine.id } });
    expect(saved.answers).toEqual({ q1: "Good", q2: "Nice" });
    expect((await prisma.formRecipient.findUniqueOrThrow({ where: { id: mine.id } })).respondedAt).not.toBeNull();
  });

  it("a person cannot answer someone else's row, and answers must be real options", async () => {
    const r = await send(campusSender, { ...base, title: "Not yours" });
    const rows = await prisma.formRecipient.findMany({ where: { formId: r.formId! } });
    const theirs = rows.find((x) => x.userId === parentTwo)!;
    expect((await respond(parentCtx, { recipientId: theirs.id, a_q1: "Good" })).error).toMatch(/not found/);
    expect(await prisma.formResponse.count({ where: { formId: r.formId! } })).toBe(0);
    expect((await respond(parentTwoCtx, { recipientId: theirs.id, a_q1: "Superb" })).error).toMatch(/Pick one of the options/);
    expect(await prisma.formResponse.count({ where: { formId: r.formId! } })).toBe(0);
  });

  it("a per-child consent request asks a parent once for each child, and records agree or decline", async () => {
    const o = { kind: "CONSENT", title: "Museum trip", description: "A day trip to the science museum on 5 May.", questions: "[]", groups: ["GUARDIANS"], perChild: "yes" };
    const r = await send(campusSender, o);
    const rows = await prisma.formRecipient.findMany({ where: { formId: r.formId! } });
    // parentOne has 2 children, parentTwo 1, the opted-out parent 1.
    expect(rows).toHaveLength(4);
    expect(rows.filter((x) => x.userId === parentOne).map((x) => x.studentId).sort()).toEqual([childA1, childA2].sort());
    expect(rows.filter((x) => x.userId === optedOutParent)).toHaveLength(1);

    const [first, second] = rows.filter((x) => x.userId === parentOne);
    expect((await respond(parentCtx, { recipientId: first.id })).error).toMatch(/agree or decline/);
    expect((await respond(parentCtx, { recipientId: first.id, decision: "AGREE" })).message).toMatch(/consent is recorded/);
    expect((await respond(parentCtx, { recipientId: second.id, decision: "DECLINE" })).ok).toBe(true);
    const decisions = await prisma.formResponse.findMany({ where: { formId: r.formId! }, orderBy: { decision: "asc" } });
    expect(decisions.map((d) => d.decision)).toEqual(["AGREE", "DECLINE"]);
  });

  it("an anonymous survey stores the answer with no link to the person but still blocks a second answer", async () => {
    const r = await send(campusSender, { ...base, title: "Anonymous pulse", anonymous: "yes" });
    const mine = await prisma.formRecipient.findFirstOrThrow({ where: { formId: r.formId!, userId: parentOne } });
    expect((await respond(parentCtx, { recipientId: mine.id, a_q1: "Poor", a_q2: "Too much homework" })).ok).toBe(true);
    const response = await prisma.formResponse.findFirstOrThrow({ where: { formId: r.formId! } });
    expect(response.recipientId).toBeNull();
    expect(response.answers).toEqual({ q1: "Poor", q2: "Too much homework" });
    expect(response.submittedAt.getUTCHours()).toBe(0); // only the day is kept
    expect((await prisma.formRecipient.findUniqueOrThrow({ where: { id: mine.id } })).respondedAt).not.toBeNull();
    expect((await respond(parentCtx, { recipientId: mine.id, a_q1: "Good" })).error).toMatch(/already responded/);
    expect(await prisma.formResponse.count({ where: { formId: r.formId! } })).toBe(1);
    const audited = await prisma.auditEvent.findFirstOrThrow({ where: { tenantId, action: "communication.form.responded", targetId: r.formId! } });
    expect(JSON.stringify(audited.metadata)).not.toMatch(/Poor|homework/);
  });

  it("closing stops answers, only the sender or a school-wide holder can close, and closing twice is refused", async () => {
    const r = await send(campusSender, { ...base, title: "To close" });
    const mine = await prisma.formRecipient.findFirstOrThrow({ where: { formId: r.formId!, userId: parentTwo } });
    current = nobody;
    expect((await closeForm({}, fd({ formId: r.formId! }))).error).toMatch(/not found/);
    current = otherSchoolSender;
    expect((await closeForm({}, fd({ formId: r.formId! }))).error).toMatch(/not found/);
    current = campusSender;
    expect((await closeForm({}, fd({ formId: r.formId! }))).ok).toBe(true);
    expect((await closeForm({}, fd({ formId: r.formId! }))).error).toMatch(/already closed/);
    expect((await respond(parentTwoCtx, { recipientId: mine.id, a_q1: "Good" })).error).toMatch(/closed/);
    expect(await prisma.formResponse.count({ where: { formId: r.formId! } })).toBe(0);
  });

  it("a form past its closing date no longer accepts answers", async () => {
    const r = await send(campusSender, { ...base, title: "Expired" });
    await prisma.form.update({ where: { id: r.formId! }, data: { closesAt: new Date(Date.now() - 1000) } });
    const mine = await prisma.formRecipient.findFirstOrThrow({ where: { formId: r.formId!, userId: parentTwo } });
    expect((await respond(parentTwoCtx, { recipientId: mine.id, a_q1: "Good" })).error).toMatch(/closed/);
  });

  it("a school-wide holder can close another sender's form, a campus holder cannot touch it", async () => {
    const r = await send(orgSender, { ...base, title: "Org form" });
    current = campusSender;
    expect((await closeForm({}, fd({ formId: r.formId! }))).error).toMatch(/not found/);
    const other = await authContextFor((await makeUser({ tenantId, permissions: ["communication.forms"], scope: "ORG" })).id);
    current = other;
    expect((await closeForm({}, fd({ formId: r.formId! }))).ok).toBe(true);
  });

  it("a reminder goes only to people who have not answered, once a day", async () => {
    const r = await send(campusSender, { ...base, title: "Reminder me" });
    const mine = await prisma.formRecipient.findFirstOrThrow({ where: { formId: r.formId!, userId: parentOne } });
    await respond(parentCtx, { recipientId: mine.id, a_q1: "Good" });
    current = campusSender;
    expect((await remindForm({}, fd({ formId: r.formId! }))).message).toBe("Reminded 2 people.");
    expect(await prisma.message.count({ where: { tenantId, relatedId: r.formId!, title: { startsWith: "Reminder:" } } })).toBe(2);
    expect((await prisma.message.count({ where: { tenantId, relatedId: r.formId!, recipientUserId: parentOne, title: { startsWith: "Reminder:" } } }))).toBe(0);
    expect((await remindForm({}, fd({ formId: r.formId! }))).message).toMatch(/already reminded today/);
    expect(await prisma.message.count({ where: { tenantId, relatedId: r.formId!, title: { startsWith: "Reminder:" } } })).toBe(2);
  });

  it("recipients rows never leak across schools", async () => {
    const r = await send(campusSender, { ...base, title: "Isolated" });
    const mine = await prisma.formRecipient.findFirstOrThrow({ where: { formId: r.formId!, userId: parentTwo } });
    const foreignParent = await authContextFor((await makeUser({ tenantId: (await makeTenant("Third")).id, permissions: ["message.read"], scope: "ORG" })).id);
    expect((await respond(foreignParent, { recipientId: mine.id, a_q1: "Good" })).error).toMatch(/not found/);
  });
});
