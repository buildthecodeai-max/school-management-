import "server-only";
import { prisma } from "./db";
import { canForCampus, type AuthzContext } from "./rbac";
import { parseAudience, effectiveCampuses, type Audience } from "./audience";
import type { PermissionKey } from "./permissions";

/**
 * Reads the audience fields of a submitted form and checks them against what the sender may reach: only campuses
 * where they hold `perm`, and only grades, sections and roles that belong to the chosen campuses and this school.
 * Shared by announcements and forms so the two cannot drift apart.
 */
export async function audienceFromForm(
  ctx: AuthzContext, tenantId: string, perm: PermissionKey, f: FormData, noAccess: string,
): Promise<{ ok: true; audience: Audience } | { ok: false; error: string }> {
  const campuses = await prisma.campus.findMany({ where: { tenantId }, select: { id: true } });
  const allowed = campuses.filter((c) => canForCampus(ctx, perm, c.id)).map((c) => c.id);
  if (allowed.length === 0) return { ok: false, error: noAccess };

  const parsed = parseAudience({
    groups: f.getAll("groups"), campusIds: f.getAll("campusIds"), gradeLevelIds: f.getAll("gradeLevelIds"),
    sectionIds: f.getAll("sectionIds"), roleIds: f.getAll("roleIds"),
  });
  if (!parsed.ok) return parsed;
  const eff = effectiveCampuses(parsed.audience.campusIds, allowed);
  if (!eff.ok) return eff;
  const audience: Audience = { ...parsed.audience, campusIds: eff.campusIds };

  const [grades, sections, roles] = await Promise.all([
    audience.gradeLevelIds.length ? prisma.gradeLevel.count({ where: { id: { in: audience.gradeLevelIds }, campusId: { in: audience.campusIds } } }) : 0,
    audience.sectionIds.length ? prisma.section.count({ where: { id: { in: audience.sectionIds }, campusId: { in: audience.campusIds } } }) : 0,
    audience.roleIds.length ? prisma.role.count({ where: { id: { in: audience.roleIds }, tenantId } }) : 0,
  ]);
  if (grades !== audience.gradeLevelIds.length || sections !== audience.sectionIds.length || roles !== audience.roleIds.length) {
    return { ok: false, error: "Part of the audience selection does not belong to the campuses you chose." };
  }
  return { ok: true, audience };
}
