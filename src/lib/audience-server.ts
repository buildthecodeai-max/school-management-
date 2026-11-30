import "server-only";
import { prisma } from "./db";
import type { Audience, AudienceGroup } from "./audience";

export interface ResolvedAudience {
  /** One entry per person, in the first group that reaches them (staff before guardians before students). */
  users: Map<string, AudienceGroup>;
  counts: Record<AudienceGroup, number>;
  /** People the audience includes who have no active login, so only an external channel could reach them. */
  unreachable: Record<AudienceGroup, number>;
  sample: string[];
  /** For each guardian user, the children (in this audience) they are linked to. */
  guardianChildren: Map<string, string[]>;
}

/**
 * Who an announcement reaches right now. `campusIds` is already limited to the campuses the sender may
 * address. An emergency also reaches guardians who switched notifications off for a child.
 */
export async function resolveAudience(tenantId: string, audience: Audience, campusIds: string[], opts: { emergency?: boolean; includeOptedOut?: boolean }): Promise<ResolvedAudience> {
  const users = new Map<string, AudienceGroup>();
  const counts: Record<AudienceGroup, number> = { STAFF: 0, GUARDIANS: 0, STUDENTS: 0 };
  const unreachable: Record<AudienceGroup, number> = { STAFF: 0, GUARDIANS: 0, STUDENTS: 0 };
  const names = new Map<string, string>();
  const guardianChildren = new Map<string, string[]>();
  const add = (userId: string, group: AudienceGroup, name: string) => {
    if (users.has(userId)) return;
    users.set(userId, group);
    counts[group]++;
    names.set(userId, name);
  };

  if (audience.groups.includes("STAFF")) {
    const staff = await prisma.user.findMany({
      where: {
        tenantId,
        status: "ACTIVE",
        isPlatformStaff: false,
        person: { is: { staff: { isNot: null } } },
        roleAssignments: {
          some: {
            ...(audience.roleIds.length ? { roleId: { in: audience.roleIds } } : {}),
            OR: [{ scopeType: "ORG" }, { scopeType: "CAMPUS", campusId: { in: campusIds } }],
          },
        },
      },
      select: { id: true, displayName: true },
    });
    for (const u of staff) add(u.id, "STAFF", u.displayName);
  }

  if (audience.groups.includes("GUARDIANS") || audience.groups.includes("STUDENTS")) {
    const enrollments = await prisma.enrollment.findMany({
      where: {
        tenantId,
        status: "ACTIVE",
        campusId: { in: campusIds },
        ...(audience.gradeLevelIds.length ? { gradeLevelId: { in: audience.gradeLevelIds } } : {}),
        ...(audience.sectionIds.length ? { sectionId: { in: audience.sectionIds } } : {}),
      },
      select: { studentId: true },
    });
    const studentIds = [...new Set(enrollments.map((e) => e.studentId))];

    if (audience.groups.includes("GUARDIANS") && studentIds.length) {
      const links = await prisma.guardianRelationship.findMany({
        where: { tenantId, studentId: { in: studentIds }, ...(opts.emergency || opts.includeOptedOut ? {} : { receivesNotifications: true }) },
        select: { studentId: true, guardian: { select: { id: true, person: { select: { firstName: true, lastName: true, user: { select: { id: true, status: true, displayName: true } } } } } } },
      });
      const noLogin = new Set<string>();
      for (const l of links) {
        const u = l.guardian.person.user;
        if (u && u.status === "ACTIVE") {
          add(u.id, "GUARDIANS", u.displayName);
          const kids = guardianChildren.get(u.id) ?? [];
          if (!kids.includes(l.studentId)) kids.push(l.studentId);
          guardianChildren.set(u.id, kids);
        } else noLogin.add(l.guardian.id);
      }
      unreachable.GUARDIANS = noLogin.size;
    }

    if (audience.groups.includes("STUDENTS") && studentIds.length) {
      const students = await prisma.student.findMany({
        where: { tenantId, id: { in: studentIds } },
        select: { id: true, person: { select: { user: { select: { id: true, status: true, displayName: true } } } } },
      });
      let noLogin = 0;
      for (const s of students) {
        const u = s.person.user;
        if (u && u.status === "ACTIVE") add(u.id, "STUDENTS", u.displayName);
        else noLogin++;
      }
      unreachable.STUDENTS = noLogin;
    }
  }

  return { users, counts, unreachable, sample: [...names.values()].slice(0, 8), guardianChildren };
}
