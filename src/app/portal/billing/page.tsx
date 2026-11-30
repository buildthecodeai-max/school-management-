import { requirePermission } from "@/lib/rbac";
import { prisma } from "@/lib/db";
import { PageHeader, Card, Badge } from "@/components/ui";
import { getUsageSummary } from "@/lib/entitlements";

export default async function BillingPage() {
  const ctx = await requirePermission("billing.read");

  const sub = await prisma.subscription.findUnique({
    where: { tenantId: ctx.tenantId! },
    include: { plan: true },
  });

  // Same counts and the same (plan-version aware) limits the creation guards use,
  // so this page can never disagree with the error a user gets when blocked.
  const usage = await getUsageSummary(ctx.tenantId!);

  if (!sub) {
    return (
      <div>
        <PageHeader title="Subscription" />
        <Card>
          <p className="text-sm text-[color:var(--color-muted)]">
            No subscription on file.
          </p>
        </Card>
      </div>
    );
  }

  const meters = [
    { label: "Students", ...usage.students },
    { label: "Campuses", ...usage.campuses },
    { label: "Staff", ...usage.staff },
  ];
  const over = meters.filter((m) => m.used > m.limit);
  const near = meters.filter((m) => m.used <= m.limit && Number.isFinite(m.limit) && m.used / m.limit >= 0.9);

  return (
    <div>
      <PageHeader
        title="Subscription"
        subtitle="Your plan, entitlements and usage against limits."
        action={
          <Badge
            tone={
              sub.status === "ACTIVE"
                ? "green"
                : sub.status === "TRIAL"
                  ? "sky"
                  : "amber"
            }
          >
            {sub.status}
          </Badge>
        }
      />

      {over.length > 0 && (
        <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          Over plan limit: {over.map((m) => `${m.label} ${m.used.toLocaleString()} of ${m.limit.toLocaleString()}`).join(", ")}. Existing records are kept, but you cannot add more until you upgrade or free up space. Contact your account manager to change plan.
        </div>
      )}
      {over.length === 0 && near.length > 0 && (
        <div role="status" className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          Approaching plan limit: {near.map((m) => `${m.label} ${m.used.toLocaleString()} of ${m.limit.toLocaleString()}`).join(", ")}.
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <p className="text-sm text-[color:var(--color-muted)]">Current plan</p>
          <p className="mt-1 text-2xl font-semibold">{sub.plan.name}</p>
          <p className="mt-1 text-sm text-[color:var(--color-muted)]">
            ${(sub.plan.priceMonthly / 100).toLocaleString()} / month ·{" "}
            {sub.plan.currency}
          </p>
          <p className="mt-4 text-sm">
            Renews:{" "}
            <span className="font-medium">
              {sub.currentPeriodEnd
                ? sub.currentPeriodEnd.toLocaleDateString()
                : "—"}
            </span>
          </p>
        </Card>

        <div className="space-y-4">
          {meters.map((m) => (
            <UsageCard key={m.label} label={m.label} used={m.used} limit={m.limit} />
          ))}
        </div>
      </div>

      <div className="mt-6">
        <Card>
          <h3 className="mb-3 font-semibold">Entitlements</h3>
          <div className="flex flex-wrap gap-2">
            {sub.plan.features.map((f) => (
              <Badge key={f} tone="brand">
                {f}
              </Badge>
            ))}
          </div>
          <p className="mt-4 text-xs text-[color:var(--color-muted)]">
            Entitlements and limits are evaluated server-side (BIL-002). Actions
            that would exceed a limit are blocked with upgrade guidance.
          </p>
        </Card>
      </div>
    </div>
  );
}

function UsageCard({ label, used, limit }: { label: string; used: number; limit: number }) {
  const unlimited = !Number.isFinite(limit);
  const pct = unlimited ? 0 : limit <= 0 ? 100 : Math.min(100, Math.round((used / limit) * 100));
  const tone = used > limit ? "bg-red-500" : pct >= 90 ? "bg-amber-500" : "bg-green-500";
  return (
    <div className="card p-5">
      <div className="flex items-baseline justify-between">
        <p className="text-sm text-[color:var(--color-muted)]">{label}</p>
        <p className="text-sm font-medium">
          {used.toLocaleString()} / {unlimited ? "Unlimited" : limit.toLocaleString()}
        </p>
      </div>
      {!unlimited && (
        <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-100">
          <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct}%` }} />
        </div>
      )}
      <p className="mt-2 text-xs text-[color:var(--color-muted)]">
        {unlimited ? "No limit on this plan" : `${pct}% of plan limit used`}
      </p>
    </div>
  );
}
