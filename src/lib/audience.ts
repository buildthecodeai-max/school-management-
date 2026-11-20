// Pure rules for who an announcement is addressed to. The database lookups live in audience-server.ts.

export const AUDIENCE_GROUPS = ["STAFF", "GUARDIANS", "STUDENTS"] as const;
export type AudienceGroup = (typeof AUDIENCE_GROUPS)[number];

export const GROUP_LABEL: Record<AudienceGroup, string> = {
  STAFF: "Staff",
  GUARDIANS: "Parents and guardians",
  STUDENTS: "Students",
};

export interface Audience {
  groups: AudienceGroup[];
  /** Empty means "every campus I am allowed to send to". */
  campusIds: string[];
  /** Only narrows guardians and students. */
  gradeLevelIds: string[];
  sectionIds: string[];
  /** Only narrows staff. */
  roleIds: string[];
}

export const MAX_RECIPIENTS = 5000;
export const TITLE_MAX = 120;
export const BODY_MAX = 5000;
/** An emergency goes out by SMS too, so it has to be short. */
export const EMERGENCY_BODY_MAX = 320;

const ID = /^[A-Za-z0-9_-]{1,40}$/;

function ids(values: unknown[]): string[] | null {
  const out = [...new Set(values.map(String))];
  return out.every((v) => ID.test(v)) ? out : null;
}

export function parseAudience(input: {
  groups: unknown[];
  campusIds: unknown[];
  gradeLevelIds: unknown[];
  sectionIds: unknown[];
  roleIds: unknown[];
}): { ok: true; audience: Audience } | { ok: false; error: string } {
  const groups = [...new Set(input.groups.map(String))];
  if (groups.length === 0) return { ok: false, error: "Choose who this is for: staff, parents and guardians, or students." };
  if (!groups.every((g): g is AudienceGroup => (AUDIENCE_GROUPS as readonly string[]).includes(g))) return { ok: false, error: "Unknown audience group." };
  const campusIds = ids(input.campusIds);
  const gradeLevelIds = ids(input.gradeLevelIds);
  const sectionIds = ids(input.sectionIds);
  const roleIds = ids(input.roleIds);
  if (!campusIds || !gradeLevelIds || !sectionIds || !roleIds) return { ok: false, error: "The audience selection is not valid." };
  const wantsFamily = groups.includes("GUARDIANS") || groups.includes("STUDENTS");
  if ((gradeLevelIds.length || sectionIds.length) && !wantsFamily) return { ok: false, error: "Grades and sections only apply to parents, guardians and students." };
  if (roleIds.length && !groups.includes("STAFF")) return { ok: false, error: "Roles only apply to staff." };
  return { ok: true, audience: { groups: groups as AudienceGroup[], campusIds, gradeLevelIds, sectionIds, roleIds } };
}

/** The campuses a message will go to: what was chosen, which must all be ones the sender may reach. */
export function effectiveCampuses(chosen: string[], allowed: string[]): { ok: true; campusIds: string[] } | { ok: false; error: string } {
  if (allowed.length === 0) return { ok: false, error: "You do not have permission to send to any campus." };
  if (chosen.length === 0) return { ok: true, campusIds: allowed };
  const outside = chosen.filter((c) => !allowed.includes(c));
  if (outside.length) return { ok: false, error: "You can only send to campuses you have sending rights on." };
  return { ok: true, campusIds: chosen };
}

export function validateMessage(kind: "NOTICE" | "EMERGENCY", title: string, body: string, reason: string): string | null {
  if (title.length < 3 || title.length > TITLE_MAX) return `Give the message a title of 3 to ${TITLE_MAX} characters.`;
  const max = kind === "EMERGENCY" ? EMERGENCY_BODY_MAX : BODY_MAX;
  if (body.length < 3) return "Write the message.";
  if (body.length > max) return `The message is ${body.length} characters; the limit is ${max}${kind === "EMERGENCY" ? " because it also goes out by SMS" : ""}.`;
  if (kind === "EMERGENCY" && reason.length < 5) return "Say why this is an emergency (at least 5 characters). It is recorded in the audit trail.";
  return null;
}
