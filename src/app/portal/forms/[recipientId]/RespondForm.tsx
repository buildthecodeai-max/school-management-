"use client";

import { useActionState } from "react";
import Link from "next/link";
import { respondToForm, type RespondState } from "../actions";
import { inputCls } from "@/components/ActionForm";
import type { FormKindName, Question } from "@/lib/forms";

const cb = "mt-0.5 h-4 w-4 border-slate-300";

export function RespondForm({ recipientId, kind, questions }: { recipientId: string; kind: FormKindName; questions: Question[] }) {
  const [state, dispatch, pending] = useActionState<RespondState, FormData>(respondToForm, {});
  if (state.ok) {
    return (
      <div className="card space-y-3 p-5">
        <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 ring-1 ring-inset ring-green-200">{state.message}</p>
        <Link href="/portal/forms" className="text-sm font-medium text-brand-700 hover:underline">Back to my forms</Link>
      </div>
    );
  }
  return (
    <form action={dispatch} className="space-y-5">
      <input type="hidden" name="recipientId" value={recipientId} />
      {kind === "CONSENT" && (
        <fieldset className="card space-y-2 p-5">
          <legend className="px-1 text-sm font-semibold">Your decision</legend>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="decision" value="AGREE" className={cb} />I agree</label>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="decision" value="DECLINE" className={cb} />I do not agree</label>
        </fieldset>
      )}
      {questions.map((q) => (
        <div key={q.id} className="card space-y-2 p-5">
          <p className="text-sm font-medium">{q.label}{q.required ? <span className="text-red-600"> *</span> : null}</p>
          {q.type === "TEXT" && <input name={`a_${q.id}`} maxLength={500} aria-label={q.label} className={inputCls} />}
          {q.type === "LONG_TEXT" && <textarea name={`a_${q.id}`} rows={4} maxLength={3000} aria-label={q.label} className={inputCls} />}
          {q.type === "CHOICE" && q.options!.map((o) => <label key={o} className="flex items-center gap-2 text-sm"><input type="radio" name={`a_${q.id}`} value={o} className={cb} />{o}</label>)}
          {q.type === "MULTI" && q.options!.map((o) => <label key={o} className="flex items-center gap-2 text-sm"><input type="checkbox" name={`a_${q.id}`} value={o} className={cb} />{o}</label>)}
          {q.type === "YES_NO" && ["Yes", "No"].map((o) => <label key={o} className="flex items-center gap-2 text-sm"><input type="radio" name={`a_${q.id}`} value={o} className={cb} />{o}</label>)}
          {q.type === "RATING" && (
            <div className="flex flex-wrap gap-4">{[1, 2, 3, 4, 5].map((n) => <label key={n} className="flex items-center gap-1.5 text-sm"><input type="radio" name={`a_${q.id}`} value={n} className={cb} />{n}</label>)}</div>
          )}
        </div>
      ))}
      {state.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-200">{state.error}</p>}
      <button disabled={pending} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-60">{pending ? "Submitting…" : "Submit"}</button>
    </form>
  );
}
