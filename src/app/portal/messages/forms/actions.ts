"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/rbac";
import { loadManageableForm } from "@/lib/forms-access";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import { type Audience } from "@/lib/audience";
import { audienceFromForm } from "@/lib/audience-form";
import { resolveAudience } from "@/lib/audience-server";
import { FORM_KINDS, KIND_LABEL, MAX_FORM_RECIPIENTS, parseQuestions, validateFormDefinition, formIsOpen, type FormKindName } from "@/lib/forms";
import type { Prisma } from "@prisma/client";

export type CreateFormState = {
  ok?: boolean;
  error?: string;
  message?: string;
  formId?: string;
  /** Present after a preview: how many answers the form would ask for right now. */
  preview?: { total: number; people: number; staff: number; guardians: number; students: number; unreachable: number; sample: string[] };
};

const text = (f: FormData, k: string, max: number) => String(f.get(k) ?? "").trim().slice(0, max);

/** The end of the chosen day, in the school server's time. Empty means no closing date. */
function parseClosing(value: string): { ok: true; date: Date | null } | { ok: false; error: string } {
  if (!value) return { ok: true, date: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return { ok: false, error: "The closing date is not valid." };
  const d = new Date(`${value}T23:59:59`);
  if (Number.isNaN(d.getTime())) return { ok: false, error: "The closing date is not valid." };
  if (d.getTime() <= Date.now()) return { ok: false, error: "The closing date must be in the future." };
  if (d.getTime() > Date.now() + 366 * 86_400_000) return { ok: false, error: "The closing date can be at most a year away." };
  return { ok: true, date: d };
}

/**
 * Preview or send a survey, form or consent request. Like an announcement, a preview reports how many answers it
 * would ask for and writes nothing; a send must carry the previewed count and is refused if the audience has moved.
 */
export async function createForm(_prev: CreateFormState, f: FormData): Promise<CreateFormState> {
  const ctx = await requireUser();
  const tenantId = ctx.tenantId;
  if (!tenantId) return { error: "Select a school first." };
  const mode = f.get("mode") === "send" ? "send" : "preview";

  const aud = await audienceFromForm(ctx, tenantId, "communication.forms", f, "You are not authorized to send forms or surveys.");
  if (!aud.ok) return { error: aud.error };
  const audience: Audience = aud.audience;

  const kindRaw = String(f.get("kind") ?? "SURVEY");
  if (!(FORM_KINDS as readonly string[]).includes(kindRaw)) return { error: "Choose what you are sending." };
  const kind = kindRaw as FormKindName;
  const title = text(f, "title", 200);
  const description = text(f, "description", 4000);
  const q = parseQuestions(f.get("questions") ?? "[]");
  if (!q.ok) return { error: q.error };
  const bad = validateFormDefinition(kind, title, description, q.questions);
  if (bad) return { error: bad };

  const anonymous = f.get("anonymous") === "yes";
  const perChild = f.get("perChild") === "yes";
  if (anonymous && kind !== "SURVEY") return { error: "Only a survey can be anonymous. Consent requests and forms record who answered." };
  if (perChild && !audience.groups.includes("GUARDIANS")) return { error: "One answer per child only applies when the form goes to parents and guardians." };
  if (perChild && anonymous) return { error: "An anonymous survey cannot ask for one answer per child." };
  const closing = parseClosing(text(f, "closesAt", 10));
  if (!closing.ok) return { error: closing.error };

  // Everyone the form reaches, including guardians who switched notifications off: a consent request must not
  // silently skip a parent.
  const resolved = await resolveAudience(tenantId, audience, audience.campusIds, { includeOptedOut: true });
  const rows: { userId: string; audienceGroup: string; studentId: string | null; childKey: string }[] = [];
  for (const [userId, group] of resolved.users) {
    const kids = group === "GUARDIANS" && perChild ? resolved.guardianChildren.get(userId) ?? [] : [];
    if (kids.length) for (const studentId of kids) rows.push({ userId, audienceGroup: group, studentId, childKey: studentId });
    else rows.push({ userId, audienceGroup: group, studentId: null, childKey: "" });
  }
  const total = rows.length;
  const unreachable = resolved.unreachable.STAFF + resolved.unreachable.GUARDIANS + resolved.unreachable.STUDENTS;
  const preview = {
    total, people: resolved.users.size, staff: resolved.counts.STAFF, guardians: resolved.counts.GUARDIANS, students: resolved.counts.STUDENTS,
    unreachable, sample: resolved.sample,
  };
  if (mode === "preview") {
    return { ok: true, preview, message: total === 0 ? "No one matches this audience." : `This would ask ${resolved.users.size} ${resolved.users.size === 1 ? "person" : "people"} for ${total} ${total === 1 ? "answer" : "answers"}.` };
  }

  // ---- send ----
  if (total === 0) return { error: "No one matches this audience, so nothing was sent.", preview };
  if (total > MAX_FORM_RECIPIENTS) return { error: `This asks for ${total} answers; the limit for one form is ${MAX_FORM_RECIPIENTS}. Narrow the audience.`, preview };
  if (Number(f.get("expected")) !== total) return { error: `The audience changed since you previewed it (now ${total}). Preview again, then send.`, preview };

  const dup = await prisma.form.findFirst({
    where: { tenantId, createdByUserId: ctx.user.id, title, kind, createdAt: { gte: new Date(Date.now() - 60_000) } },
    select: { id: true },
  });
  if (dup) return { ok: true, formId: dup.id, message: "This was already sent a moment ago.", preview };

  const form = await prisma.form.create({
    data: {
      tenantId, kind, title, description, questions: q.questions as unknown as Prisma.InputJsonValue,
      audience: audience as unknown as Prisma.InputJsonValue, anonymous, perChild, closesAt: closing.date,
      recipientCount: total, createdByUserId: ctx.user.id,
      recipients: { create: rows },
    },
  });

  let failed = 0;
  const when = closing.date ? ` Please respond by ${closing.date.toLocaleDateString()}.` : "";
  for (const userId of resolved.users.keys()) {
    try {
      await notify({
        tenantId, recipientUserId: userId, category: "ANNOUNCEMENT", dataClassification: "INTERNAL",
        title: `${KIND_LABEL[kind]}: ${title}`,
        body: `${description ? description.slice(0, 300) + " " : ""}Open Messages, then “Forms to complete”, to respond.${when}`,
        relatedType: "form", relatedId: form.id, dedupeKey: `form:${form.id}`,
      });
    } catch {
      failed++;
    }
  }
  await audit({
    tenantId, actorUserId: ctx.user.id, action: "communication.form.created", targetType: "Form", targetId: form.id, scopeType: "ORG",
    metadata: { kind, title, recipients: total, people: resolved.users.size, anonymous, perChild, notifyFailed: failed },
  });
  revalidatePath("/portal/messages");
  revalidatePath("/portal/messages/forms");
  return { ok: true, formId: form.id, preview, message: failed ? `Sent to ${resolved.users.size - failed} of ${resolved.users.size}; ${failed} could not be notified, but can still find it in Messages.` : `Sent to ${resolved.users.size} ${resolved.users.size === 1 ? "person" : "people"}.` };
}

export type FormActionState = { ok?: boolean; error?: string; message?: string };

export async function closeForm(_prev: FormActionState, f: FormData): Promise<FormActionState> {
  const ctx = await requireUser();
  const form = await loadManageableForm(ctx, String(f.get("formId") ?? ""));
  if (!form) return { error: "That form was not found." };
  // Conditional claim: closing twice, or racing a response, changes nothing the second time.
  const res = await prisma.form.updateMany({ where: { id: form.id, status: "OPEN" }, data: { status: "CLOSED", closedAt: new Date() } });
  if (res.count === 0) return { error: "This form is already closed." };
  await audit({ tenantId: form.tenantId, actorUserId: ctx.user.id, action: "communication.form.closed", targetType: "Form", targetId: form.id, scopeType: "ORG", metadata: { title: form.title } });
  revalidatePath(`/portal/messages/forms/${form.id}`);
  revalidatePath("/portal/messages/forms");
  return { ok: true, message: "The form is closed. No more answers will be accepted." };
}

/** Reminds people who have not answered. Once a day per form, so it cannot be used to spam. */
export async function remindForm(_prev: FormActionState, f: FormData): Promise<FormActionState> {
  const ctx = await requireUser();
  const form = await loadManageableForm(ctx, String(f.get("formId") ?? ""));
  if (!form) return { error: "That form was not found." };
  if (!formIsOpen(form.status, form.closesAt)) return { error: "This form is closed, so there is no one to remind." };

  const day = new Date().toISOString().slice(0, 10);
  const pending = await prisma.formRecipient.findMany({ where: { formId: form.id, respondedAt: null }, select: { userId: true } });
  const users = [...new Set(pending.map((p) => p.userId))];
  if (users.length === 0) return { error: "Everyone has already answered." };
  let sent = 0;
  for (const userId of users) {
    try {
      const r = await notify({
        tenantId: form.tenantId, recipientUserId: userId, category: "ANNOUNCEMENT", dataClassification: "INTERNAL",
        title: `Reminder: ${form.title}`, body: "You have not responded yet. Open Messages, then “Forms to complete”.",
        relatedType: "form", relatedId: form.id, dedupeKey: `form-remind:${form.id}:${day}`,
      });
      if (r.messageId && !r.duplicate) sent++;
    } catch { /* a failed reminder is not worth failing the batch */ }
  }
  await prisma.formRecipient.updateMany({ where: { formId: form.id, respondedAt: null }, data: { remindedAt: new Date() } });
  await audit({ tenantId: form.tenantId, actorUserId: ctx.user.id, action: "communication.form.reminded", targetType: "Form", targetId: form.id, scopeType: "ORG", metadata: { pending: users.length, sent } });
  return sent === 0
    ? { ok: true, message: "Everyone outstanding was already reminded today." }
    : { ok: true, message: `Reminded ${sent} ${sent === 1 ? "person" : "people"}.` };
}
