"use client";

import { useActionState, useEffect, useState, startTransition } from "react";
import Link from "next/link";
import { composeAnnouncement, type ComposeState } from "./actions";
import { inputCls, labelCls } from "@/components/ActionForm";

type Opt = { id: string; label: string };

export function ComposeForm({
  canNotice, canEmergency, campuses, grades, sections, roles, emergencyBodyMax,
}: {
  canNotice: boolean; canEmergency: boolean;
  campuses: Opt[]; grades: Opt[]; sections: Opt[]; roles: Opt[]; emergencyBodyMax: number;
}) {
  const [state, dispatch, pending] = useActionState<ComposeState, FormData>(composeAnnouncement, {});
  const [kind, setKind] = useState<"NOTICE" | "EMERGENCY">(canNotice ? "NOTICE" : "EMERGENCY");
  const [groups, setGroups] = useState<string[]>([]);
  const [previewed, setPreviewed] = useState<number | null>(null);
  const [body, setBody] = useState("");
  const emergency = kind === "EMERGENCY";

  // Any edit after a preview makes it stale: the sender has to preview again before sending.
  const stale = () => setPreviewed(null);
  const toggleGroup = (g: string) => setGroups((cur) => (cur.includes(g) ? cur.filter((x) => x !== g) : [...cur, g]));
  const wantsFamily = groups.includes("GUARDIANS") || groups.includes("STUDENTS");

  function submit(mode: "preview" | "send", e: React.MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    const form = e.currentTarget.form!;
    const data = new FormData(form);
    data.set("mode", mode);
    if (mode === "send") data.set("expected", String(previewed ?? ""));
    startTransition(() => dispatch(data));
  }

  // Remember the count shown by the latest successful preview so the send can carry it.
  useEffect(() => {
    if (state.ok && state.preview && !state.announcementId) setPreviewed(state.preview.total);
  }, [state]);

  const cb = "mt-0.5 h-4 w-4 rounded border-slate-300";
  const box = (name: string, o: Opt) => (
    <label key={o.id} className="flex items-start gap-2 text-sm"><input type="checkbox" name={name} value={o.id} className={cb} />{o.label}</label>
  );

  if (state.ok && state.announcementId) {
    return (
      <div className="card space-y-3 p-5">
        <p className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 ring-1 ring-inset ring-green-200">{state.message}</p>
        <div className="flex gap-3 text-sm">
          <Link href={`/portal/messages/sent/${state.announcementId}`} className="font-medium text-brand-700 hover:underline">View delivery status</Link>
          <button type="button" className="text-brand-700 hover:underline" onClick={() => window.location.assign("/portal/messages/compose")}>Write another</button>
        </div>
      </div>
    );
  }

  return (
    <form onChange={stale} className="space-y-6">
      {canNotice && canEmergency && (
        <div className="flex gap-2 text-sm">
          {(["NOTICE", "EMERGENCY"] as const).map((k) => (
            <label key={k} className={`cursor-pointer rounded-lg px-3 py-1.5 ring-1 ring-inset ${kind === k ? (k === "EMERGENCY" ? "bg-red-600 text-white ring-red-600" : "bg-brand-600 text-white ring-brand-600") : "bg-white ring-[color:var(--color-line)]"}`}>
              <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} className="sr-only" />
              {k === "NOTICE" ? "Announcement" : "Emergency broadcast"}
            </label>
          ))}
        </div>
      )}
      {!(canNotice && canEmergency) && <input type="hidden" name="kind" value={kind} />}

      {emergency && (
        <div className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800 ring-1 ring-inset ring-red-200">
          An emergency broadcast goes out immediately by SMS, email and push, ignoring quiet hours and anyone&apos;s notification settings.
          Use it only for a real emergency. It is recorded against your name.
        </div>
      )}

      <div className="card space-y-4 p-5">
        <h3 className="font-semibold">Message</h3>
        <label className="block"><span className={labelCls}>Title</span><input name="title" required minLength={3} maxLength={120} className={inputCls} /></label>
        <label className="block">
          <span className={labelCls}>Message{emergency ? ` (up to ${emergencyBodyMax} characters, it also goes by SMS)` : ""}</span>
          <textarea name="body" required rows={emergency ? 3 : 6} maxLength={emergency ? emergencyBodyMax : 5000} value={body} onChange={(e) => setBody(e.target.value)} className={inputCls} />
          {emergency && <span className="mt-1 block text-xs text-[color:var(--color-muted)]">{body.length} / {emergencyBodyMax}</span>}
        </label>
        {emergency && (
          <label className="block"><span className={labelCls}>Why is this an emergency? (recorded in the audit trail)</span><input name="reason" required minLength={5} maxLength={500} className={inputCls} /></label>
        )}
      </div>

      <div className="card space-y-4 p-5">
        <h3 className="font-semibold">Who should receive it</h3>
        <div className="flex flex-wrap gap-5">
          {([["STAFF", "Staff"], ["GUARDIANS", "Parents and guardians"], ["STUDENTS", "Students"]] as const).map(([g, l]) => (
            <label key={g} className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="groups" value={g} checked={groups.includes(g)} onChange={() => toggleGroup(g)} className={cb} />{l}
            </label>
          ))}
        </div>
        {campuses.length > 1 && (
          <fieldset><legend className={labelCls}>Campuses (none ticked = all of yours)</legend><div className="flex flex-wrap gap-4">{campuses.map((c) => box("campusIds", c))}</div></fieldset>
        )}
        {wantsFamily && grades.length > 0 && (
          <fieldset><legend className={labelCls}>Grades (none ticked = all)</legend><div className="flex flex-wrap gap-4">{grades.map((g) => box("gradeLevelIds", g))}</div></fieldset>
        )}
        {wantsFamily && sections.length > 0 && (
          <fieldset><legend className={labelCls}>Classes (none ticked = all)</legend><div className="flex flex-wrap gap-4">{sections.map((s) => box("sectionIds", s))}</div></fieldset>
        )}
        {groups.includes("STAFF") && roles.length > 0 && (
          <fieldset><legend className={labelCls}>Staff roles (none ticked = all staff)</legend><div className="flex flex-wrap gap-4">{roles.map((r) => box("roleIds", r))}</div></fieldset>
        )}
      </div>

      {state.error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-200">{state.error}</p>}

      {state.preview && (
        <div className="card space-y-1 p-5 text-sm" aria-live="polite">
          <p className="font-semibold">{state.preview.total} {state.preview.total === 1 ? "person" : "people"} would receive this</p>
          <p className="text-[color:var(--color-muted)]">
            {state.preview.staff} staff · {state.preview.guardians} parents and guardians · {state.preview.students} students
          </p>
          {state.preview.unreachable > 0 && (
            <p className="text-amber-700">{state.preview.unreachable} more {state.preview.unreachable === 1 ? "person has" : "people have"} no active login and will not see it in the portal.</p>
          )}
          {state.preview.sample.length > 0 && <p className="text-xs text-[color:var(--color-muted)]">Including {state.preview.sample.join(", ")}{state.preview.total > state.preview.sample.length ? "…" : ""}</p>}
          {previewed === null && <p className="text-xs text-amber-700">You changed the form. Preview again before sending.</p>}
        </div>
      )}

      {emergency && previewed !== null && (
        <label className="flex items-start gap-2 text-sm font-medium text-red-800">
          <input type="checkbox" name="confirm" value="yes" className={cb} onChange={(e) => e.stopPropagation()} />I confirm this is an emergency and should go to all {previewed} people now.
        </label>
      )}

      <div className="flex gap-2">
        <button type="button" disabled={pending} onClick={(e) => submit("preview", e)} className="rounded-lg bg-white px-4 py-2 text-sm font-medium ring-1 ring-inset ring-[color:var(--color-line)] hover:bg-slate-50 disabled:opacity-60">
          {pending ? "Working…" : "Preview audience"}
        </button>
        <button type="button" disabled={pending || previewed === null || previewed === 0} onClick={(e) => submit("send", e)}
          className={`rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${emergency ? "bg-red-600 hover:bg-red-700" : "bg-brand-600 hover:bg-brand-700"}`}>
          {emergency ? "Send emergency broadcast" : "Send"}
        </button>
      </div>
    </form>
  );
}
