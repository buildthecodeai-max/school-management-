// Download the responses to a form as CSV. Anonymous surveys are not offered: their answers are not linked to
// people, so there is nothing per-person to export.

import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/rbac";
import { prisma } from "@/lib/db";
import { loadManageableForm } from "@/lib/forms-access";
import { csvCell, parseQuestions, type Answers } from "@/lib/forms";
import { audit } from "@/lib/audit";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let ctx: Awaited<ReturnType<typeof requireUser>>;
  try {
    ctx = await requireUser();
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const form = await loadManageableForm(ctx, id);
  if (!form) return NextResponse.json({ error: "Not found." }, { status: 404 });
  if (form.anonymous) return NextResponse.json({ error: "Anonymous surveys cannot be exported per person." }, { status: 400 });

  const parsed = parseQuestions(form.questions);
  const questions = parsed.ok ? parsed.questions : [];
  const recipients = await prisma.formRecipient.findMany({
    where: { formId: form.id },
    orderBy: [{ audienceGroup: "asc" }, { user: { displayName: "asc" } }],
    take: 10000,
    include: { user: { select: { displayName: true } }, student: { select: { person: { select: { firstName: true, lastName: true } } } }, response: true },
  });

  const head = ["Person", "Group", "Child", "Answered", ...(form.kind === "CONSENT" ? ["Decision"] : []), ...questions.map((q) => q.label)];
  const lines = [head.map(csvCell).join(",")];
  for (const r of recipients) {
    const a = (r.response?.answers ?? {}) as Answers;
    lines.push([
      r.user.displayName, r.audienceGroup, r.student ? `${r.student.person.firstName} ${r.student.person.lastName}` : "",
      r.respondedAt ? r.respondedAt.toISOString() : "", ...(form.kind === "CONSENT" ? [r.response?.decision ?? ""] : []),
      ...questions.map((q) => a[q.id]),
    ].map(csvCell).join(","));
  }
  await audit({ tenantId: form.tenantId, actorUserId: ctx.user.id, action: "communication.form.exported", targetType: "Form", targetId: form.id, scopeType: "ORG", metadata: { rows: recipients.length } });
  const safe = form.title.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "form";
  return new NextResponse(lines.join("\r\n") + "\r\n", {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${safe}-responses.csv"`, "Cache-Control": "no-store" },
  });
}
