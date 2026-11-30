import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser, canForCampus } from "@/lib/rbac";
import { PageHeader } from "@/components/ui";
import { FormBuilder } from "./FormBuilder";

export const metadata = { title: "New form or survey" };

export default async function NewFormPage() {
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  const campuses = await prisma.campus.findMany({ where: { tenantId: ctx.tenantId }, orderBy: { name: "asc" }, select: { id: true, name: true } });
  const reach = campuses.filter((c) => canForCampus(ctx, "communication.forms", c.id));
  if (reach.length === 0) redirect("/portal?denied=communication.forms");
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
      <div className="mb-4"><Link href="/portal/messages/forms" className="text-sm text-brand-700 hover:underline">← Forms and surveys</Link></div>
      <PageHeader title="New form, survey or consent request" subtitle="Build it, choose who answers, and check the audience before it goes out." />
      <FormBuilder
        campuses={reach.map((c) => ({ id: c.id, label: c.name }))}
        grades={grades.map((g) => ({ id: g.id, label: `${g.name}${where(g.campusId)}` }))}
        sections={sections.map((s) => ({ id: s.id, label: `${s.gradeLevel.name} · ${s.name}${where(s.campusId)}` }))}
        roles={roles.map((r) => ({ id: r.id, label: r.name }))}
      />
    </div>
  );
}
