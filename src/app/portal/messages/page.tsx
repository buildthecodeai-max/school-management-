import { requireUser, can, canAnywhere } from "@/lib/rbac";
import { prisma } from "@/lib/db";
import Link from "next/link";
import { PageHeader, Card, Badge, EmptyState, ButtonLink } from "@/components/ui";

export default async function MessagesPage() {
  const ctx = await requireUser();

  const messages = await prisma.message.findMany({
    where: { recipientUserId: ctx.user.id },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  // Forms and surveys addressed to me that are still open and unanswered.
  const pendingForms = ctx.tenantId
    ? await prisma.formRecipient.findMany({
        where: {
          userId: ctx.user.id, respondedAt: null,
          form: { tenantId: ctx.tenantId, status: "OPEN", OR: [{ closesAt: null }, { closesAt: { gt: new Date() } }] },
        },
        include: { form: { select: { title: true } } },
        orderBy: { form: { createdAt: "desc" } },
        take: 5,
      })
    : [];

  const canOperate =
    can(ctx, "notifications.operate") ||
    [...ctx.campusPermissions.values()].some((s) => s.has("notifications.operate") || s.has("*"));

  const canSend = canAnywhere(ctx, "communication.send") || canAnywhere(ctx, "communication.emergency");

  return (
    <div>
      <PageHeader
        title="Messages"
        subtitle="Your notices, alerts and school communications."
        action={
          <div className="flex gap-2">
            {ctx.tenantId && canSend && (
              <>
                <ButtonLink href="/portal/messages/compose">New announcement</ButtonLink>
                <ButtonLink href="/portal/messages/sent" variant="ghost">Sent</ButtonLink>
              </>
            )}
            {ctx.tenantId && canAnywhere(ctx, "communication.forms") && (
              <ButtonLink href="/portal/messages/forms" variant="ghost">Forms and surveys</ButtonLink>
            )}
            {ctx.tenantId && (
              <ButtonLink href="/portal/preferences" variant="ghost">
                Preferences
              </ButtonLink>
            )}
            {canOperate && (
              <ButtonLink href="/portal/notifications" variant="ghost">
                Delivery log
              </ButtonLink>
            )}
          </div>
        }
      />

      {pendingForms.length > 0 && (
        <Link href="/portal/forms" className="mb-4 block rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-inset ring-amber-200 hover:bg-amber-100">
          <strong>Forms to complete:</strong> {pendingForms.map((p) => p.form.title).join(", ")}. Open them to respond.
        </Link>
      )}

      {messages.length === 0 ? (
        <EmptyState
          title="No messages"
          hint="Attendance alerts and school notices will appear here."
        />
      ) : (
        <div className="space-y-3">
          {messages.map((m) => (
            <Card key={m.id}>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    <p className={m.title.startsWith("EMERGENCY:") ? "font-semibold text-red-700" : "font-semibold"}>{m.title}</p>
                    {m.relatedType && (
                      <Badge
                        tone={
                          m.relatedType === "attendance"
                            ? "amber"
                            : m.relatedType === "finance"
                              ? "sky"
                              : "slate"
                        }
                      >
                        {m.relatedType}
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 text-sm text-[color:var(--color-muted)]">
                    {m.body}
                  </p>
                </div>
                <span className="whitespace-nowrap text-xs text-[color:var(--color-muted)]">
                  {m.createdAt.toLocaleDateString()}
                </span>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
