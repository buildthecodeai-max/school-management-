import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser, can, canAnywhere } from "@/lib/rbac";
import { PageHeader, Card, Badge, EmptyState, ButtonLink } from "@/components/ui";
import { KIND_LABEL, formIsOpen, type FormKindName } from "@/lib/forms";

export const metadata = { title: "Forms and surveys" };

export default async function FormsAdminPage() {
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  if (!canAnywhere(ctx, "communication.forms")) redirect("/portal?denied=communication.forms");

  // School-wide holders see every form; campus-level holders see their own.
  const orgWide = can(ctx, "communication.forms");
  const forms = await prisma.form.findMany({
    where: { tenantId: ctx.tenantId, ...(orgWide ? {} : { createdByUserId: ctx.user.id }) },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { creator: { select: { displayName: true } }, _count: { select: { recipients: { where: { respondedAt: { not: null } } } } } },
  });

  return (
    <div>
      <div className="mb-4"><Link href="/portal/messages" className="text-sm text-brand-700 hover:underline">← Messages</Link></div>
      <PageHeader title="Forms and surveys" subtitle={orgWide ? "Everything sent from this school." : "What you have sent."} action={<ButtonLink href="/portal/messages/forms/new">New form or survey</ButtonLink>} />
      {forms.length === 0 ? (
        <EmptyState title="Nothing sent yet" hint="Surveys, consent requests and forms you send will be listed here with their response rates." />
      ) : (
        <div className="space-y-3">
          {forms.map((f) => {
            const open = formIsOpen(f.status, f.closesAt);
            const pct = f.recipientCount ? Math.round((f._count.recipients / f.recipientCount) * 100) : 0;
            return (
              <Link key={f.id} href={`/portal/messages/forms/${f.id}`}>
                <Card>
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-semibold">{f.title}</p>
                        <Badge tone="slate">{KIND_LABEL[f.kind as FormKindName]}</Badge>
                        {open ? <Badge tone="green">Open</Badge> : <Badge tone="amber">Closed</Badge>}
                        {f.anonymous && <Badge tone="sky">Anonymous</Badge>}
                      </div>
                      <p className="mt-1 text-sm text-[color:var(--color-muted)]">
                        {f._count.recipients} of {f.recipientCount} answered ({pct}%) · by {f.creator.displayName}
                      </p>
                    </div>
                    <span className="whitespace-nowrap text-xs text-[color:var(--color-muted)]">{f.createdAt.toLocaleString()}</span>
                  </div>
                </Card>
              </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
