import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/db";
import { requireUser, can, canAnywhere } from "@/lib/rbac";
import { PageHeader, Card, Badge } from "@/components/ui";
import { GROUP_LABEL, type AudienceGroup } from "@/lib/audience";

export default async function SentDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireUser();
  if (!ctx.tenantId) redirect("/portal");
  if (!canAnywhere(ctx, "communication.send") && !canAnywhere(ctx, "communication.emergency")) redirect("/portal?denied=communication.send");

  const orgWide = can(ctx, "communication.send") || can(ctx, "communication.emergency");
  const a = await prisma.announcement.findFirst({
    where: { id, tenantId: ctx.tenantId, ...(orgWide ? {} : { senderUserId: ctx.user.id }) },
    include: { sender: { select: { displayName: true } }, recipients: { include: { user: { select: { displayName: true, email: true } } } } },
  });
  if (!a) notFound();

  const messageIds = a.recipients.map((r) => r.messageId).filter((m): m is string => !!m);
  const attempts = messageIds.length
    ? await prisma.deliveryAttempt.findMany({ where: { tenantId: ctx.tenantId, messageId: { in: messageIds } }, orderBy: { attemptedAt: "asc" } })
    : [];

  // Latest attempt per message and channel is the current state of that delivery.
  const latest = new Map<string, (typeof attempts)[number]>();
  for (const t of attempts) latest.set(`${t.messageId}:${t.channel}`, t);
  const byChannel = new Map<string, { SENT: number; FAILED: number; SKIPPED: number }>();
  for (const t of latest.values()) {
    const row = byChannel.get(t.channel) ?? { SENT: 0, FAILED: 0, SKIPPED: 0 };
    row[t.status]++;
    byChannel.set(t.channel, row);
  }
  const problem = new Map<string, string[]>();
  for (const t of latest.values()) {
    if (t.status === "SENT") continue;
    const list = problem.get(t.messageId) ?? [];
    list.push(`${t.channel.toLowerCase()} ${t.status.toLowerCase()}${t.error ? `: ${t.error}` : ""}`);
    problem.set(t.messageId, list);
  }
  const groups = a.recipients.reduce<Record<string, number>>((m, r) => ({ ...m, [r.audienceGroup]: (m[r.audienceGroup] ?? 0) + 1 }), {});
  const th = "pb-2 pr-4 text-left text-xs font-semibold uppercase tracking-wide text-[color:var(--color-muted)]";

  return (
    <div className="space-y-6">
      <div><Link href="/portal/messages/sent" className="text-sm text-brand-700 hover:underline">← Sent announcements</Link></div>
      <PageHeader
        title={a.title}
        subtitle={`Sent ${a.sentAt?.toLocaleString() ?? "—"} by ${a.sender.displayName}`}
        action={a.kind === "EMERGENCY" ? <Badge tone="red">Emergency</Badge> : undefined}
      />
      <Card>
        <p className="whitespace-pre-wrap text-sm">{a.body}</p>
        {a.reason && <p className="mt-3 text-xs text-[color:var(--color-muted)]">Reason recorded: {a.reason}</p>}
      </Card>

      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <h3 className="mb-2 font-semibold">Reached in the portal</h3>
          <p className="text-2xl font-semibold">{a.recipientCount}</p>
          <p className="text-sm text-[color:var(--color-muted)]">
            {(Object.keys(GROUP_LABEL) as AudienceGroup[]).filter((g) => groups[g]).map((g) => `${groups[g]} ${GROUP_LABEL[g].toLowerCase()}`).join(" · ")}
          </p>
          {a.unreachableCount > 0 && <p className="mt-2 text-sm text-amber-700">{a.unreachableCount} more had no active login and were not messaged.</p>}
        </Card>
        <Card>
          <h3 className="mb-2 font-semibold">Delivery by channel</h3>
          {byChannel.size === 0 ? (
            <p className="text-sm text-[color:var(--color-muted)]">No external deliveries were attempted; the message is in each person&apos;s inbox.</p>
          ) : (
            <table className="w-full text-sm">
              <thead><tr><th className={th}>Channel</th><th className={th}>Sent</th><th className={th}>Failed</th><th className={th}>Skipped</th></tr></thead>
              <tbody>
                {[...byChannel].map(([ch, r]) => (
                  <tr key={ch}><td className="py-1 pr-4">{ch}</td><td className="pr-4">{r.SENT}</td><td className={`pr-4 ${r.FAILED ? "font-semibold text-red-700" : ""}`}>{r.FAILED}</td><td>{r.SKIPPED}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>

      <Card>
        <h3 className="mb-3 font-semibold">Recipients</h3>
        <table className="w-full text-sm">
          <thead><tr><th className={th}>Name</th><th className={th}>Group</th><th className={th}>Delivery</th></tr></thead>
          <tbody>
            {a.recipients
              .sort((x, y) => Number(!!problem.get(y.messageId ?? "")) - Number(!!problem.get(x.messageId ?? "")) || x.user.displayName.localeCompare(y.user.displayName))
              .map((r) => {
                const issues = r.messageId ? problem.get(r.messageId) : null;
                return (
                  <tr key={r.id} className="border-t border-[color:var(--color-line)]">
                    <td className="py-2 pr-4">{r.user.displayName}<span className="block text-xs text-[color:var(--color-muted)]">{r.user.email}</span></td>
                    <td className="pr-4">{GROUP_LABEL[r.audienceGroup as AudienceGroup] ?? r.audienceGroup}</td>
                    <td className="py-2">{!r.messageId ? <Badge tone="red">Not delivered</Badge> : issues ? <span className="text-amber-700">{issues.join("; ")}</span> : <Badge tone="green">Delivered</Badge>}</td>
                  </tr>
                );
              })}
          </tbody>
        </table>
        <p className="mt-3 text-xs text-[color:var(--color-muted)]">Failed external deliveries can be retried from the delivery log by staff who operate notifications.</p>
      </Card>
    </div>
  );
}
