"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/rbac";
import { audit } from "@/lib/audit";
import { formIsOpen, parseQuestions, validateAnswers, type FormKindName } from "@/lib/forms";
import type { Prisma } from "@prisma/client";

export type RespondState = { ok?: boolean; error?: string; message?: string };

/**
 * Answer a form. The recipient row must belong to the signed-in user, the form must be open and the row must not
 * already be answered. Claiming the row and saving the answer happen in one transaction, so two tabs or a double
 * click produce one answer. An anonymous survey stores the answer with no link back to the person.
 */
export async function respondToForm(_prev: RespondState, f: FormData): Promise<RespondState> {
  const ctx = await requireUser();
  if (!ctx.tenantId) return { error: "Select a school first." };
  const recipient = await prisma.formRecipient.findFirst({
    where: { id: String(f.get("recipientId") ?? ""), userId: ctx.user.id, form: { tenantId: ctx.tenantId } },
    include: { form: true },
  });
  if (!recipient) return { error: "That form was not found." };
  const form = recipient.form;
  if (recipient.respondedAt) return { error: "You have already responded to this." };
  if (!formIsOpen(form.status, form.closesAt)) return { error: "This form is closed and is no longer accepting answers." };

  const q = parseQuestions(form.questions);
  if (!q.ok) return { error: "This form is damaged. Please tell the school." };
  const input: Record<string, unknown> = {};
  for (const question of q.questions) {
    const values = f.getAll(`a_${question.id}`);
    input[question.id] = question.type === "MULTI" ? values : values[0];
  }
  const checked = validateAnswers(form.kind as FormKindName, q.questions, input, f.get("decision") ? String(f.get("decision")) : null);
  if (!checked.ok) return { error: checked.error };

  const saved = await prisma.$transaction(async (tx) => {
    const claim = await tx.formRecipient.updateMany({ where: { id: recipient.id, respondedAt: null }, data: { respondedAt: new Date() } });
    if (claim.count === 0) return false;
    await tx.formResponse.create({
      data: {
        formId: form.id, recipientId: form.anonymous ? null : recipient.id,
        decision: checked.decision, answers: checked.answers as unknown as Prisma.InputJsonValue,
        // An anonymous answer only records the day, so its time cannot be matched to the audit entry of who answered.
        ...(form.anonymous ? { submittedAt: new Date(new Date().toISOString().slice(0, 10)) } : {}),
      },
    });
    return true;
  });
  if (!saved) return { error: "You have already responded to this." };

  await audit({
    tenantId: form.tenantId, actorUserId: ctx.user.id, action: "communication.form.responded", targetType: "Form", targetId: form.id, scopeType: "ORG",
    // An anonymous answer is not tied to the person in the audit trail either, beyond the fact that they answered.
    metadata: { title: form.title, recipientId: recipient.id, decision: form.anonymous ? undefined : checked.decision ?? undefined },
  });
  revalidatePath("/portal/forms");
  revalidatePath("/portal/messages");
  revalidatePath(`/portal/messages/forms/${form.id}`);
  return { ok: true, message: form.kind === "CONSENT" ? (checked.decision === "AGREE" ? "Thank you. Your consent is recorded." : "Thank you. Your reply is recorded.") : "Thank you. Your response is recorded." };
}
