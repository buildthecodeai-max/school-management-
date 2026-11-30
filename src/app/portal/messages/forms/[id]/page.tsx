import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/rbac";
import { loadManageableForm } from "@/lib/forms-access";
import { PageHeader, Card, Badge, StatCard } from "@/components/ui";
import { ActionForm } from "@/components/ActionForm";
import { KIND_LABEL, TYPE_LABEL, formIsOpen, parseQuestions, summarize, type Answers, type FormKindName } from "@/lib/forms";
import { closeForm, remindForm } from "../actions";

export const metadata = { title: "Form responses" };

export default async function FormResultsPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  const { id } = await params;
  const form = await loadManageableForm(ctx, id);
  if (!form) notFound();

  const kind = form.kind as FormKindName;
  const parsed = parseQuestions(form.questions);
  const questions = parsed.ok ? parsed.questions : [];
  const open = formIsOpen(form.status, form.closesAt);

  const [recipients, responses] = await Promise.all([
    prisma.formRecipient.findMany({
      where: { formId: form.id },
      orderBy: [{ audienceGroup: "asc" }, { user: { displayName: "asc" } }],
      take: 2000,
      include: {
        user: { select: { displayName: true } },
        student: { select: { person: { select: { firstName: true, lastName: true } } } },
        response: true,
      },
    }),
    prisma.formResponse.findMany({ where: { formId: form.id }, orderBy: { submittedAt: "asc" }, take: 5000 }),
  ]);
  const answered = recipients.filter((r) => r.respondedAt).length;
  const outstanding = recipients.filter((r) => !r.respondedAt);
  const agree = responses.filter((r) => r.decision === "AGREE").length;
  const decline = responses.filter((r) => r.decision === "DECLINE").length;
  const summary = summarize(questions, responses.map((r) => r.answers as Answers));
  const childName = (r: (typeof recipients)[number]) => (r.student ? `${r.student.person.firstName} ${r.student.person.lastName}` : null);

  return (
    <div>
      <div className="mb-4"><Link href="/portal/messages/forms" className="text-sm text-brand-700 hover:underline">← Forms and surveys</Link></div>
      <PageHeader
        title={form.title}
        subtitle={`${KIND_LABEL[kind]}${form.anonymous ? " · anonymous" : ""}${form.perChild ? " · one answer per child" : ""}${form.closesAt ? ` · closes ${form.closesAt.toLocaleDateString()}` : ""}`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {open ? <Badge tone="green">Open</Badge> : <Badge tone="amber">Closed</Badge>}
            {!form.anonymous && <a href={`/api/portal/forms/${form.id}/csv`} className="rounded-md border border-[color:var(--color-line)] px-2.5 py-1 text-xs font-medium hover:bg-slate-50">Download CSV</a>}
          </div>
        }
      />
      {form.description && <p className="mb-4 whitespace-pre-wrap text-sm text-[color:var(--color-muted)]">{form.description}</p>}

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <StatCard label="Answered" value={`${answered} of ${recipients.length}`} />
        <StatCard label="Outstanding" value={String(outstanding.length)} />
        {kind === "CONSENT" ? <StatCard label="Agreed · declined" value={`${agree} · ${decline}`} /> : <StatCard label="Response rate" value={`${recipients.length ? Math.round((answered / recipients.length) * 100) : 0}%`} />}
      </div>

      {open && (
        <div className="mb-6 flex flex-wrap gap-4">
          <ActionForm action={remindForm} submit="Remind people who have not answered" variant="ghost"><input type="hidden" name="formId" value={form.id} /></ActionForm>
          <ActionForm action={closeForm} submit="Close now" variant="danger" confirmText="Close this form? No more answers will be accepted."><input type="hidden" name="formId" value={form.id} /></ActionForm>
        </div>
      )}

      {questions.length > 0 && (
        <div className="mb-6 space-y-3">
          <h2 className="font-semibold">Results by question</h2>
          {summary.map((s, i) => (
            <Card key={s.question.id}>
              <p className="font-medium">{i + 1}. {s.question.label} <span className="text-xs font-normal text-[color:var(--color-muted)]">({TYPE_LABEL[s.question.type]} · {s.answered} answered)</span></p>
              {s.counts && (
                <div className="mt-2 space-y-1.5">
                  {Object.entries(s.counts).map(([option, n]) => (
                    <div key={option} className="flex items-center gap-3 text-sm">
                      <span className="w-40 shrink-0 truncate">{option}</span>
                      <div className="h-2 flex-1 rounded bg-slate-100" aria-hidden><div className="h-2 rounded bg-brand-600" style={{ width: `${s.answered ? (n / s.answered) * 100 : 0}%` }} /></div>
                      <span className="w-8 text-right tabular-nums">{n}</span>
                    </div>
                  ))}
                  {s.average !== undefined && <p className="pt-1 text-sm text-[color:var(--color-muted)]">Average {s.average} out of 5</p>}
                </div>
              )}
              {s.texts && (s.texts.length === 0 ? <p className="mt-2 text-sm text-[color:var(--color-muted)]">No answers yet.</p> : (
                <ul className="mt-2 max-h-60 space-y-1 overflow-auto text-sm">{s.texts.map((t, k) => <li key={k} className="rounded bg-slate-50 px-2 py-1">{t}</li>)}</ul>
              ))}
            </Card>
          ))}
        </div>
      )}

      {kind === "CONSENT" && !form.anonymous && (
        <div className="mb-6">
          <h2 className="mb-2 font-semibold">Decisions</h2>
          <Card>
            <ul className="divide-y divide-[color:var(--color-line)] text-sm">
              {recipients.map((r) => (
                <li key={r.id} className="flex items-center justify-between gap-3 py-1.5">
                  <span>{r.user.displayName}{childName(r) ? ` — for ${childName(r)}` : ""}</span>
                  {r.response ? <Badge tone={r.response.decision === "AGREE" ? "green" : "red"}>{r.response.decision === "AGREE" ? "Agreed" : "Declined"}</Badge> : <Badge tone="slate">No reply</Badge>}
                </li>
              ))}
            </ul>
          </Card>
        </div>
      )}

      {kind !== "CONSENT" && !form.anonymous && questions.length > 0 && responses.length > 0 && (
        <div className="mb-6">
          <h2 className="mb-2 font-semibold">Individual responses</h2>
          <div className="space-y-2">
            {recipients.filter((r) => r.response).slice(0, 200).map((r) => (
              <Card key={r.id}>
                <p className="text-sm font-medium">{r.user.displayName}{childName(r) ? ` — for ${childName(r)}` : ""}</p>
                <dl className="mt-1 grid gap-x-4 gap-y-0.5 text-sm sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                  {questions.map((q) => {
                    const v = (r.response!.answers as Answers)[q.id];
                    return <div key={q.id} className="contents"><dt className="text-[color:var(--color-muted)]">{q.label}</dt><dd>{v === undefined ? "—" : Array.isArray(v) ? v.join(", ") : String(v)}</dd></div>;
                  })}
                </dl>
              </Card>
            ))}
          </div>
        </div>
      )}

      {outstanding.length > 0 && (
        <div className="mb-6">
          <h2 className="mb-2 font-semibold">Has not answered ({outstanding.length})</h2>
          <Card>
            <p className="text-sm">{outstanding.slice(0, 300).map((r) => `${r.user.displayName}${childName(r) ? ` (${childName(r)})` : ""}`).join(", ")}{outstanding.length > 300 ? "…" : ""}</p>
          </Card>
        </div>
      )}
    </div>
  );
}
