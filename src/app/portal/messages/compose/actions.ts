"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { requireUser, canForCampus } from "@/lib/rbac";
import { audit } from "@/lib/audit";
import { notify } from "@/lib/notify";
import {
  parseAudience, effectiveCampuses, validateMessage, MAX_RECIPIENTS, type Audience,
} from "@/lib/audience";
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
  const campuses = await prisma.campus.findMany({ where: { tenantId }, select: { id: true } });
  const allowed = campuses.filter((c) => canForCampus(ctx, perm, c.id)).map((c) => c.id);
  if (allowed.length === 0) {
    return { error: emergency ? "You are not authorized to send emergency broadcasts." : "You are not authorized to send announcements." };
  }

  const parsed = parseAudience({
    groups: f.getAll("groups"), campusIds: f.getAll("campusIds"), gradeLevelIds: f.getAll("gradeLevelIds"),
    sectionIds: f.getAll("sectionIds"), roleIds: f.getAll("roleIds"),
  });
  if (!parsed.ok) return { error: parsed.error };
  const eff = effectiveCampuses(parsed.audience.campusIds, allowed);
  if (!eff.ok) return { error: eff.error };
  const audience: Audience = { ...parsed.audience, campusIds: eff.campusIds };

  // Grades, sections and roles must belong to this school (and the chosen campuses, for grades and sections).
  const [grades, sections, roles] = await Promise.all([
    audience.gradeLevelIds.length ? prisma.gradeLevel.count({ where: { id: { in: audience.gradeLevelIds }, campusId: { in: audience.campusIds } } }) : 0,
    audience.sectionIds.length ? prisma.section.count({ where: { id: { in: audience.sectionIds }, campusId: { in: audience.campusIds } } }) : 0,
    audience.roleIds.length ? prisma.role.count({ where: { id: { in: audience.roleIds }, tenantId } }) : 0,
  ]);
  if (grades !== audience.gradeLevelIds.length || sections !== audience.sectionIds.length || roles !== audience.roleIds.length) {
    return { error: "Part of the audience selection does not belong to the campuses you chose." };
  }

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
