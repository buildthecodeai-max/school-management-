import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser } from "@/lib/rbac";
import { PageHeader, Card, Badge, EmptyState } from "@/components/ui";
import { KIND_LABEL, formIsOpen, type FormKindName } from "@/lib/forms";

export const metadata = { title: "Forms to complete" };

export default async function MyFormsPage() {
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  const rows = await prisma.formRecipient.findMany({
    where: { userId: ctx.user.id, form: { tenantId: ctx.tenantId } },
    orderBy: { form: { createdAt: "desc" } },
    take: 100,
    include: { form: true, student: { select: { person: { select: { firstName: true, lastName: true } } } } },
  });
  const now = new Date();
  const todo = rows.filter((r) => !r.respondedAt && formIsOpen(r.form.status, r.form.closesAt, now));
  const rest = rows.filter((r) => !todo.includes(r));

  const item = (r: (typeof rows)[number], action: boolean) => (
    <Link key={r.id} href={`/portal/forms/${r.id}`}>
      <Card>
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="font-semibold">{r.form.title}</p>
              <Badge tone="slate">{KIND_LABEL[r.form.kind as FormKindName]}</Badge>
              {r.student && <Badge tone="brand">For {r.student.person.firstName}</Badge>}
              {r.respondedAt ? <Badge tone="green">Answered</Badge> : action ? <Badge tone="amber">To do</Badge> : <Badge tone="slate">Closed</Badge>}
            </div>
            {r.form.closesAt && action && <p className="mt-1 text-sm text-[color:var(--color-muted)]">Please respond by {r.form.closesAt.toLocaleDateString()}</p>}
          </div>
        </div>
      </Card>
    </Link>
  );

  return (
    <div>
      <div className="mb-4"><Link href="/portal/messages" className="text-sm text-brand-700 hover:underline">← Messages</Link></div>
      <PageHeader title="Forms to complete" subtitle="Surveys, consent requests and forms the school has sent you." />
      {rows.length === 0 ? (
        <EmptyState title="Nothing to complete" hint="When the school sends you a form or survey it will appear here." />
      ) : (
        <div className="space-y-6">
          {todo.length > 0 && <div className="space-y-3">{todo.map((r) => item(r, true))}</div>}
          {rest.length > 0 && (
            <div className="space-y-3">
              <h2 className="text-sm font-semibold text-[color:var(--color-muted)]">Answered or closed</h2>
              {rest.map((r) => item(r, false))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
