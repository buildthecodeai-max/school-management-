"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/rbac";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import { validateMessage, MAX_RECIPIENTS, type Audience } from "@/lib/audience";
import { audienceFromForm } from "@/lib/audience-form";
import { resolveAudience } from "@/lib/audience-server";
import type { NotificationChannel, Prisma } from "@prisma/client";

export type ComposeState = {
  ok?: boolean;
  error?: string;
  message?: string;
  announcementId?: string;
  /** Present after a preview: what the message would reach right now. */
  preview?: { total: number; staff: number; guardians: number; students: number; unreachable: number; sample: string[] };
};

const text = (f: FormData, k: string, max: number) => String(f.get(k) ?? "").trim().slice(0, max);

/**
 * Preview or send an announcement or emergency broadcast. The same form drives both: a preview reports who
 * would receive it and changes nothing; a send must carry the count that was previewed and is refused if the
 * audience has moved since, so nobody sends to a number they did not see.
 */
export async function composeAnnouncement(_prev: ComposeState, f: FormData): Promise<ComposeState> {
  const ctx = await requireUser();
  const tenantId = ctx.tenantId;
  if (!tenantId) return { error: "Select a school first." };

  const kind = f.get("kind") === "EMERGENCY" ? "EMERGENCY" : "NOTICE";
  const emergency = kind === "EMERGENCY";
  const perm = emergency ? "communication.emergency" : "communication.send";
  const mode = f.get("mode") === "send" ? "send" : "preview";

  // Deny by default: only campuses the sender holds this permission on can be addressed.
  const aud = await audienceFromForm(ctx, tenantId, perm, f, emergency ? "You are not authorized to send emergency broadcasts." : "You are not authorized to send announcements.");
  if (!aud.ok) return { error: aud.error };
  const audience: Audience = aud.audience;

  const title = text(f, "title", 200);
  const body = text(f, "body", 6000);
  const reason = text(f, "reason", 500);
  const bad = validateMessage(kind, title, body, reason);
  if (bad) return { error: bad };

  const resolved = await resolveAudience(tenantId, audience, audience.campusIds, { emergency });
  const total = resolved.users.size;
  const unreachable = resolved.unreachable.STAFF + resolved.unreachable.GUARDIANS + resolved.unreachable.STUDENTS;
  const preview = {
    total, staff: resolved.counts.STAFF, guardians: resolved.counts.GUARDIANS, students: resolved.counts.STUDENTS,
    unreachable, sample: resolved.sample,
  };

  if (mode === "preview") {
    return { ok: true, preview, message: total === 0 ? "No one matches this audience." : `This would reach ${total} ${total === 1 ? "person" : "people"}.` };
  }

  // ---- send ----
  if (total === 0) return { error: "No one matches this audience, so nothing was sent.", preview };
  if (total > MAX_RECIPIENTS) return { error: `This reaches ${total} people; the limit for one message is ${MAX_RECIPIENTS}. Narrow the audience.`, preview };
  if (Number(f.get("expected")) !== total) {
    return { error: `The audience changed since you previewed it (now ${total} people). Preview again, then send.`, preview };
  }
  if (emergency && f.get("confirm") !== "yes") return { error: "Tick the box to confirm this is an emergency.", preview };

  // The same sender repeating the same message within a minute is a double click, not a second broadcast.
  const dup = await prisma.announcement.findFirst({
    where: { tenantId, senderUserId: ctx.user.id, title, body, createdAt: { gte: new Date(Date.now() - 60_000) } },
    select: { id: true },
  });
  if (dup) return { ok: true, announcementId: dup.id, message: "This message was already sent a moment ago.", preview };

  const announcement = await prisma.announcement.create({
    data: {
      tenantId, kind, title, body, reason: emergency ? reason : null, senderUserId: ctx.user.id,
      audience: audience as unknown as Prisma.InputJsonValue, recipientCount: total, unreachableCount: unreachable,
      recipients: { create: [...resolved.users].map(([userId, audienceGroup]) => ({ userId, audienceGroup })) },
    },
  });

  const channels: NotificationChannel[] | undefined = emergency ? ["SMS", "EMAIL", "PUSH"] : undefined;
  let failed = 0;
  for (const [userId] of resolved.users) {
    try {
      const res = await notify({
        tenantId, recipientUserId: userId, category: "ANNOUNCEMENT", dataClassification: "INTERNAL",
        title: emergency ? `EMERGENCY: ${title}` : title, body,
        relatedType: "announcement", relatedId: announcement.id, dedupeKey: `announcement:${announcement.id}`,
        urgent: emergency, emergency, channels,
      });
      if (res.messageId) {
        await prisma.announcementRecipient.update({ where: { announcementId_userId: { announcementId: announcement.id, userId } }, data: { messageId: res.messageId } });
      }
    } catch {
      failed++;
    }
  }

  await prisma.announcement.updateMany({ where: { id: announcement.id, status: "SENDING" }, data: { status: "SENT", sentAt: new Date() } });
  await audit({
    tenantId, actorUserId: ctx.user.id, action: emergency ? "communication.emergency.sent" : "communication.announcement.sent",
    targetType: "Announcement", targetId: announcement.id, scopeType: "ORG",
    metadata: { title, recipients: total, unreachable, failed, campuses: audience.campusIds.length, reason: emergency ? reason : undefined },
  });
  revalidatePath("/portal/messages");
  revalidatePath("/portal/messages/sent");
  return {
    ok: true, announcementId: announcement.id, preview,
    message: failed ? `Sent to ${total - failed} of ${total}; ${failed} could not be delivered.` : `Sent to ${total} ${total === 1 ? "person" : "people"}.`,
  };
}
