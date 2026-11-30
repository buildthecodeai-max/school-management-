"use client";

import { useActionState, useEffect, useState, startTransition } from "react";
import Link from "next/link";
import { createForm, type CreateFormState } from "../actions";
import { inputCls, labelCls } from "@/components/ActionForm";
import { AudiencePicker, type AudienceOpt } from "@/components/AudiencePicker";
import { QUESTION_TYPES, TYPE_LABEL, KIND_LABEL, LIMITS, type FormKindName, type QuestionType } from "@/lib/forms";

type Draft = { key: number; type: QuestionType; label: string; required: boolean; options: string };

const cb = "mt-0.5 h-4 w-4 rounded border-slate-300";
const KINDS: { kind: FormKindName; hint: string }[] = [
  { kind: "SURVEY", hint: "Questions people answer, optionally anonymously." },
  { kind: "CONSENT", hint: "People agree or decline, for example a trip or photo permission." },
  { kind: "FORM", hint: "Collect information, such as a medical update or pickup details." },
];

export function FormBuilder({ campuses, grades, sections, roles }: { campuses: AudienceOpt[]; grades: AudienceOpt[]; sections: AudienceOpt[]; roles: AudienceOpt[] }) {
  const [state, dispatch, pending] = useActionState<CreateFormState, FormData>(createForm, {});
  const [kind, setKind] = useState<FormKindName>("SURVEY");
  const [groups, setGroups] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([{ key: 1, type: "CHOICE", label: "", required: true, options: "" }]);
  const [nextKey, setNextKey] = useState(2);
  const [anonymous, setAnonymous] = useState(false);
  const [perChild, setPerChild] = useState(false);
  const [previewed, setPreviewed] = useState<number | null>(null);

  const stale = () => setPreviewed(null);
  const toggleGroup = (g: string) => setGroups((cur) => (cur.includes(g) ? cur.filter((x) => x !== g) : [...cur, g]));
  const update = (key: number, patch: Partial<Draft>) => { setDrafts((d) => d.map((q) => (q.key === key ? { ...q, ...patch } : q))); stale(); };
  const add = () => { setDrafts((d) => (d.length >= LIMITS.questions ? d : [...d, { key: nextKey, type: "TEXT", label: "", required: false, options: "" }])); setNextKey((n) => n + 1); stale(); };
  const remove = (key: number) => { setDrafts((d) => d.filter((q) => q.key !== key)); stale(); };
  const move = (key: number, dir: -1 | 1) => {
    setDrafts((d) => {
      const i = d.findIndex((q) => q.key === key);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= d.length) return d;
      const copy = [...d];
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });
    stale();
  };

  // The server re-validates all of this; the builder just shapes the JSON it expects.
  const questionsJson = JSON.stringify(
    drafts.map((q, i) => ({
      id: `q${i + 1}`, type: q.type, label: q.label, required: q.required,
      ...(q.type === "CHOICE" || q.type === "MULTI" ? { options: q.options.split("\n").map((o) => o.trim()).filter(Boolean) } : {}),
    })),
  );

  function submit(mode: "preview" | "send", e: React.MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget.form!);
    data.set("mode", mode);
    if (mode === "send") data.set("expected", String(previewed ?? ""));
    startTransition(() => dispatch(data));
  }
  useEffect(() => {
    if (state.ok && state.preview && !state.formId) setPreviewed(state.preview.total);
  }, [state]);

  if (state.ok && state.formId) {
    return (
      <div className="card space-y-3 p-5">
        <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 ring-1 ring-inset ring-green-200">{state.message}</p>
        <div className="flex gap-3 text-sm">
          <Link href={`/portal/messages/forms/${state.formId}`} className="font-medium text-brand-700 hover:underline">View responses</Link>
          <Link href="/portal/messages/forms" className="text-brand-700 hover:underline">All forms</Link>
        </div>
      </div>
    );
  }

  return (
    <form onChange={stale} className="space-y-6">
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="questions" value={questionsJson} />
      <div className="grid gap-3 sm:grid-cols-3">
        {KINDS.map((k) => (
          <label key={k.kind} className={`cursor-pointer rounded-lg p-3 text-sm ring-1 ring-inset ${kind === k.kind ? "bg-brand-50 ring-brand-500" : "bg-white ring-[color:var(--color-line)]"}`}>
            <input type="radio" name="kindChoice" checked={kind === k.kind} onChange={() => { setKind(k.kind); if (k.kind !== "SURVEY") setAnonymous(false); }} className="sr-only" />
            <span className="block font-semibold">{KIND_LABEL[k.kind]}</span>
            <span className="text-xs text-[color:var(--color-muted)]">{k.hint}</span>
          </label>
        ))}
      </div>

      <div className="card space-y-4 p-5">
        <h3 className="font-semibold">Details</h3>
        <label className="block"><span className={labelCls}>Title</span><input name="title" required minLength={3} maxLength={LIMITS.title} className={inputCls} /></label>
        <label className="block">
          <span className={labelCls}>{kind === "CONSENT" ? "What people are agreeing to" : "Introduction (optional)"}</span>
          <textarea name="description" rows={4} required={kind === "CONSENT"} maxLength={LIMITS.description} className={inputCls} />
        </label>
        <label className="block max-w-xs"><span className={labelCls}>Closes on (optional)</span><input type="date" name="closesAt" className={inputCls} /></label>
        {kind === "SURVEY" && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="anonymous" value="yes" checked={anonymous} onChange={(e) => { e.stopPropagation(); setAnonymous(e.target.checked); if (e.target.checked) setPerChild(false); stale(); }} className={cb} />
            <span>Anonymous. Answers are stored without a name. You can still see who has not answered yet, so you can send reminders.</span>
          </label>
        )}
        {groups.includes("GUARDIANS") && !anonymous && (
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="perChild" value="yes" checked={perChild} onChange={(e) => { e.stopPropagation(); setPerChild(e.target.checked); stale(); }} className={cb} />
            <span>One answer per child. A parent with two children in the audience is asked twice, once for each child.</span>
          </label>
        )}
      </div>

      <div className="card space-y-4 p-5">
          <div>
            <h3 className="font-semibold">{kind === "CONSENT" ? "Extra questions (optional)" : "Questions"}</h3>
            {kind === "CONSENT" && <p className="text-xs text-[color:var(--color-muted)]">People always choose Agree or Decline. Add questions only if you need more, such as an allergy note.</p>}
          </div>
          {drafts.map((q, i) => (
            <div key={q.key} className="space-y-2 rounded-lg border border-[color:var(--color-line)] p-3">
              <div className="flex flex-wrap items-end gap-3">
                <label className="block min-w-0 flex-1"><span className={labelCls}>Question {i + 1}</span>
                  <input value={q.label} onChange={(e) => update(q.key, { label: e.target.value })} maxLength={LIMITS.label} aria-label={`Question ${i + 1} wording`} className={inputCls} /></label>
                <label className="block"><span className={labelCls}>Type</span>
                  <select value={q.type} onChange={(e) => update(q.key, { type: e.target.value as QuestionType })} aria-label={`Question ${i + 1} type`} className={inputCls}>
                    {QUESTION_TYPES.map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
                  </select></label>
              </div>
              {(q.type === "CHOICE" || q.type === "MULTI") && (
                <label className="block"><span className={labelCls}>Options, one per line</span>
                  <textarea value={q.options} onChange={(e) => update(q.key, { options: e.target.value })} rows={3} aria-label={`Question ${i + 1} options`} className={inputCls} /></label>
              )}
              <div className="flex flex-wrap items-center gap-4 text-sm">
                <label className="flex items-center gap-2"><input type="checkbox" checked={q.required} onChange={(e) => { e.stopPropagation(); update(q.key, { required: e.target.checked }); }} className={cb} />Required</label>
                <button type="button" onClick={() => move(q.key, -1)} disabled={i === 0} className="text-brand-700 hover:underline disabled:opacity-40">Move up</button>
                <button type="button" onClick={() => move(q.key, 1)} disabled={i === drafts.length - 1} className="text-brand-700 hover:underline disabled:opacity-40">Move down</button>
                <button type="button" onClick={() => remove(q.key)} className="text-red-700 hover:underline">Remove</button>
              </div>
            </div>
          ))}
          <button type="button" onClick={add} disabled={drafts.length >= LIMITS.questions} className="rounded-lg bg-white px-3 py-1.5 text-sm font-medium ring-1 ring-inset ring-[color:var(--color-line)] hover:bg-slate-50 disabled:opacity-50">Add a question</button>
      </div>

      <AudiencePicker groups={groups} onToggleGroup={(g) => { toggleGroup(g); if (g === "GUARDIANS") setPerChild(false); }} campuses={campuses} grades={grades} sections={sections} roles={roles} heading="Who should answer" />

      {state.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-200">{state.error}</p>}

      {state.preview && (
        <div className="card space-y-1 p-5 text-sm" aria-live="polite">
          <p className="font-semibold">{state.preview.total} {state.preview.total === 1 ? "answer" : "answers"} would be requested from {state.preview.people} {state.preview.people === 1 ? "person" : "people"}</p>
          <p className="text-[color:var(--color-muted)]">{state.preview.staff} staff · {state.preview.guardians} parents and guardians · {state.preview.students} students</p>
          {state.preview.unreachable > 0 && <p className="text-amber-700">{state.preview.unreachable} more {state.preview.unreachable === 1 ? "person has" : "people have"} no active login and cannot answer in the portal.</p>}
          {state.preview.sample.length > 0 && <p className="text-xs text-[color:var(--color-muted)]">Including {state.preview.sample.join(", ")}{state.preview.people > state.preview.sample.length ? "…" : ""}</p>}
          {previewed === null && <p className="text-xs text-amber-700">You changed the form. Preview again before sending.</p>}
        </div>
      )}

      <div className="flex gap-2">
        <button type="button" disabled={pending} onClick={(e) => submit("preview", e)} className="rounded-lg bg-white px-4 py-2 text-sm font-medium ring-1 ring-inset ring-[color:var(--color-line)] hover:bg-slate-50 disabled:opacity-60">{pending ? "Working…" : "Preview audience"}</button>
        <button type="button" disabled={pending || previewed === null || previewed === 0} onClick={(e) => submit("send", e)} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-50">Send</button>
      </div>
    </form>
  );
}
