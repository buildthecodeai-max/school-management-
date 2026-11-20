import Link from "next/link";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser, can, canAnywhere } from "@/lib/rbac";
import { PageHeader, Card, Badge, EmptyState, ButtonLink } from "@/components/ui";

export default async function SentPage() {
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  if (!canAnywhere(ctx, "communication.send") && !canAnywhere(ctx, "communication.emergency")) redirect("/portal?denied=communication.send");

  // Organization-wide senders see every announcement; campus-level senders see their own.
  const orgWide = can(ctx, "communication.send") || can(ctx, "communication.emergency");
  const items = await prisma.announcement.findMany({
    where: { tenantId: ctx.tenantId, ...(orgWide ? {} : { senderUserId: ctx.user.id }) },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { sender: { select: { displayName: true } } },
  });

  return (
    <div>
      <div className="mb-4"><Link href="/portal/messages" className="text-sm text-brand-700 hover:underline">← Messages</Link></div>
      <PageHeader title="Sent announcements" subtitle={orgWide ? "Everything sent from this school." : "What you have sent."} action={<ButtonLink href="/portal/messages/compose">New announcement</ButtonLink>} />
      {items.length === 0 ? (
        <EmptyState title="Nothing sent yet" hint="Announcements and emergency broadcasts you send will be listed here with their delivery status." />
      ) : (
        <div className="space-y-3">
          {items.map((a) => (
            <Link key={a.id} href={`/portal/messages/sent/${a.id}`}>
              <Card>
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <p className="font-semibold">{a.title}</p>
                      {a.kind === "EMERGENCY" && <Badge tone="red">Emergency</Badge>}
                      {a.status === "SENDING" && <Badge tone="amber">Sending</Badge>}
                    </div>
                    <p className="mt-1 text-sm text-[color:var(--color-muted)]">
                      {a.recipientCount} recipient{a.recipientCount === 1 ? "" : "s"} · by {a.sender.displayName}
                    </p>
                  </div>
                  <span className="whitespace-nowrap text-xs text-[color:var(--color-muted)]">{a.createdAt.toLocaleString()}</span>
                </div>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
