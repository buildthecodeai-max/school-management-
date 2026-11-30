import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/rbac";
import { PageHeader, Card, Badge } from "@/components/ui";
import { KIND_LABEL, formIsOpen, parseQuestions, type FormKindName, type Answers } from "@/lib/forms";
import { RespondForm } from "./RespondForm";

export const metadata = { title: "Complete a form" };

export default async function RespondPage({ params }: { params: Promise<{ recipientId: string }> }) {
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  const { recipientId } = await params;
  // Only the person the form was sent to can open it.
  const r = await prisma.formRecipient.findFirst({
    where: { id: recipientId, userId: ctx.user.id, form: { tenantId: ctx.tenantId } },
    include: { form: true, student: { select: { person: { select: { firstName: true, lastName: true } } } }, response: true },
  });
  if (!r) notFound();
  const form = r.form;
  const parsed = parseQuestions(form.questions);
  const questions = parsed.ok ? parsed.questions : [];
  const open = formIsOpen(form.status, form.closesAt);
  const kind = form.kind as FormKindName;
  const mine = r.response ? (r.response.answers as Answers) : null;

  return (
    <div className="max-w-2xl">
      <div className="mb-4"><Link href="/portal/forms" className="text-sm text-brand-700 hover:underline">← Forms to complete</Link></div>
      <PageHeader title={form.title} subtitle={`${KIND_LABEL[kind]}${r.student ? ` · for ${r.student.person.firstName} ${r.student.person.lastName}` : ""}`} />
      {form.description && <p className="mb-4 whitespace-pre-wrap text-sm">{form.description}</p>}
      {form.anonymous && <p className="mb-4 rounded-lg bg-sky-50 px-3 py-2 text-sm text-sky-800 ring-1 ring-inset ring-sky-200">This survey is anonymous. Your answers are saved without your name.</p>}

      {r.respondedAt ? (
        <Card>
          <div className="mb-2 flex items-center gap-2"><Badge tone="green">Answered</Badge><span className="text-sm text-[color:var(--color-muted)]">on {r.respondedAt.toLocaleDateString()}</span></div>
          <p role="status" className="mb-2 text-sm text-green-700">Thank you. Your {r.response?.decision ? "reply" : "response"} is recorded.</p>
          {r.response?.decision && <p className="text-sm">Your reply: <strong>{r.response.decision === "AGREE" ? "Agreed" : "Declined"}</strong></p>}
          {mine && !form.anonymous && (
            <dl className="mt-2 space-y-1 text-sm">
              {questions.map((q) => (mine[q.id] === undefined ? null : <div key={q.id}><dt className="text-[color:var(--color-muted)]">{q.label}</dt><dd>{Array.isArray(mine[q.id]) ? (mine[q.id] as string[]).join(", ") : String(mine[q.id])}</dd></div>))}
            </dl>
          )}
          {form.anonymous && <p className="text-sm text-[color:var(--color-muted)]">Your answers are anonymous, so they are not shown here again.</p>}
        </Card>
      ) : !open ? (
        <Card><p className="text-sm">This form is closed and is no longer accepting answers.</p></Card>
      ) : (
        <RespondForm recipientId={r.id} kind={kind} questions={questions} />
      )}
    </div>
  );
}
