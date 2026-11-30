"use client";

import { labelCls } from "@/components/ActionForm";

export type AudienceOpt = { id: string; label: string };

const cb = "mt-0.5 h-4 w-4 rounded border-slate-300";

/** The "who should receive it" fields shared by announcements and forms. The parent owns which groups are ticked. */
export function AudiencePicker({
  groups, onToggleGroup, campuses, grades, sections, roles, heading = "Who should receive it",
}: {
  groups: string[];
  onToggleGroup: (group: string) => void;
  campuses: AudienceOpt[]; grades: AudienceOpt[]; sections: AudienceOpt[]; roles: AudienceOpt[];
  heading?: string;
}) {
  const wantsFamily = groups.includes("GUARDIANS") || groups.includes("STUDENTS");
  const box = (name: string, o: AudienceOpt) => (
    <label key={o.id} className="flex items-start gap-2 text-sm"><input type="checkbox" name={name} value={o.id} className={cb} />{o.label}</label>
  );
  return (
    <div className="card space-y-4 p-5">
      <h3 className="font-semibold">{heading}</h3>
      <div className="flex flex-wrap gap-5">
        {([["STAFF", "Staff"], ["GUARDIANS", "Parents and guardians"], ["STUDENTS", "Students"]] as const).map(([g, l]) => (
          <label key={g} className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="groups" value={g} checked={groups.includes(g)} onChange={() => onToggleGroup(g)} className={cb} />{l}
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
  );
}
