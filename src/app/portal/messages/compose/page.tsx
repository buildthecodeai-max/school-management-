import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser, canForCampus } from "@/lib/rbac";
import { PageHeader } from "@/components/ui";
import { EMERGENCY_BODY_MAX } from "@/lib/audience";
import { ComposeForm } from "./ComposeForm";

export default async function ComposePage() {
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  const campuses = await prisma.campus.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { name: "asc" }, select: { id: true, name: true } });
  const notice = campuses.filter((c) => canForCampus(ctx, "communication.send", c.id));
  const emergency = campuses.filter((c) => canForCampus(ctx, "communication.emergency", c.id));
  if (notice.length === 0 && emergency.length === 0) redirect("/portal?denied=communication.send");

  // Offer the union of campuses; the server re-checks the right permission for the kind chosen.
  const reach = campuses.filter((c) => notice.some((n) => n.id === c.id) || emergency.some((n) => n.id === c.id));
  const ids = reach.map((c) => c.id);
  const multi = reach.length > 1;
  const [grades, sections, roles] = await Promise.all([
    prisma.gradeLevel.findMany({ where: { campusId: { in: ids } }, orderBy: [{ campusId: "asc" }, { name: "asc" }], select: { id: true, name: true, campusId: true } }),
    prisma.section.findMany({ where: { campusId: { in: ids } }, orderBy: { name: "asc" }, select: { id: true, name: true, campusId: true, gradeLevel: { select: { name: true } } } }),
    prisma.role.findMany({ where: { tenantId: ctx.tenantId, NOT: { name: "Parent / Guardian" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const cname = new Map(reach.map((c) => [c.id, c.name]));
  const where = (campusId: string) => (multi ? ` (${cname.get(campusId)})` : "");

  return (
    <div>
      <div className="mb-4"><Link href="/portal/messages" className="text-sm text-brand-700 hover:underline">← Messages</Link></div>
      <PageHeader title="New announcement" subtitle="Write a message, choose who gets it, and check the audience before it goes out." />
      <ComposeForm
        canNotice={notice.length > 0}
        canEmergency={emergency.length > 0}
        emergencyBodyMax={EMERGENCY_BODY_MAX}
        campuses={reach.map((c) => ({ id: c.id, label: c.name }))}
        grades={grades.map((g) => ({ id: g.id, label: `${g.name}${where(g.campusId)}` }))}
        sections={sections.map((s) => ({ id: s.id, label: `${s.gradeLevel.name} · ${s.name}${where(s.campusId)}` }))}
        roles={roles.map((r) => ({ id: r.id, label: r.name }))}
      />
    </div>
  );
}
