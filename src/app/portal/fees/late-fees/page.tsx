import Link from "next/link";
import { requirePermission } from "@/lib/rbac";
import { allowedCampusIds } from "@/lib/scope";
import { prisma } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { previewLateFees, autoLateFeesEnabled } from "@/lib/late-fees-server";
import { PageHeader, Card, Badge } from "@/components/ui";
import { ActionForm } from "@/components/ActionForm";
import { applyLateFeesAction } from "./actions";

export const metadata = { title: "Late fees" };

export default async function LateFeesPage({ searchParams }: { searchParams: Promise<{ campusId?: string }> }) {
  const ctx = await requirePermission("fee.bill");
  const allowed = allowedCampusIds(ctx, "fee.bill");
  const sp = await searchParams;

  const campuses = await prisma.campus.findMany({
    where: { tenantId: ctx.tenantId!, status: "ACTIVE", ...(allowed ? { id: { in: allowed } } : {}) },
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });
  const campus = campuses.find((c) => c.id === sp.campusId) ?? campuses[0];
  const preview = campus ? await previewLateFees(ctx.tenantId!, campus.id) : null;
  const auto = campus ? await autoLateFeesEnabled(ctx.tenantId!, campus.id) : false;

  return (
    <div className="mx-auto max-w-4xl">
      <div className="mb-4">
        <Link href="/portal/fees" className="text-sm text-brand-700 hover:underline">← Finance</Link>
      </div>
      <PageHeader
        title="Late fees"
        subtitle="Add the late fee to invoices that are still unpaid after the grace period. Each invoice is charged once. Invoices on an active payment plan are left alone."
      />

      {campuses.length === 0 || !campus || !preview ? (
        <p className="text-sm text-[color:var(--color-muted)]">No campus available.</p>
      ) : (
        <>
          <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
            <label className="block text-sm">
              <span className="mb-1 block font-medium">Campus</span>
              <select name="campusId" defaultValue={campus.id} className="rounded-lg border border-[color:var(--color-line)] bg-white px-3 py-2 text-sm">
                {campuses.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
            <button type="submit" className="rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700">Show</button>
          </form>

          <Card className="mb-4">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
              <span>Late fee: <strong>{preview.feeCents > 0 ? formatMoney(preview.feeCents) : "off"}</strong></span>
              <span>Grace period: <strong>{preview.graceDays} day{preview.graceDays === 1 ? "" : "s"}</strong></span>
              <span>Automatic: <Badge tone={auto ? "green" : "slate"}>{auto ? "on (nightly job)" : "off"}</Badge></span>
            </div>
            <p className="mt-2 text-xs text-[color:var(--color-muted)]">
              These come from Settings → Fees for this campus. A late fee of 0 switches the feature off.
            </p>
          </Card>

          {preview.feeCents <= 0 ? (
            <Card><p className="text-sm">Late fees are switched off for {campus.name}. Set a late fee above 0 in Settings to use this page.</p></Card>
          ) : preview.candidates.length === 0 ? (
            <Card><p className="text-sm" data-testid="late-fee-none">No invoices at {campus.name} are due a late fee right now.</p></Card>
          ) : (
            <Card>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm" data-testid="late-fee-summary">
                  <strong>{preview.candidates.length}</strong> invoice{preview.candidates.length === 1 ? "" : "s"} would be charged {formatMoney(preview.feeCents)} each, {formatMoney(preview.total)} in total.
                </p>
                <ActionForm action={applyLateFeesAction} submit={`Add late fee to ${preview.candidates.length} invoice${preview.candidates.length === 1 ? "" : "s"}`} pendingLabel="Adding…" confirmText={`Add a ${formatMoney(preview.feeCents)} late fee to ${preview.candidates.length} invoice(s)? Guardians are notified. This cannot be undone except by a credit note.`}>
                  <input type="hidden" name="campusId" value={campus.id} />
                  <input type="hidden" name="expected" value={preview.candidates.length} />
                </ActionForm>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-[color:var(--color-muted)]">
                    <tr><th className="py-2 pr-4">Invoice</th><th className="py-2 pr-4">Student</th><th className="py-2 pr-4">Period</th><th className="py-2 pr-4">Due</th><th className="py-2 pr-4 text-right">Days late</th><th className="py-2 text-right">Balance</th></tr>
                  </thead>
                  <tbody>
                    {preview.candidates.map((c) => (
                      <tr key={c.invoiceId} className="border-t border-[color:var(--color-line)]">
                        <td className="py-2 pr-4"><Link href={`/portal/fees/invoices/${c.invoiceId}`} className="text-brand-700 hover:underline">{c.number}</Link></td>
                        <td className="py-2 pr-4">{c.studentName}</td>
                        <td className="py-2 pr-4">{c.periodLabel}</td>
                        <td className="py-2 pr-4 whitespace-nowrap">{c.dueDate.toLocaleDateString()}</td>
                        <td className="py-2 pr-4 text-right">{c.daysLate}</td>
                        <td className="py-2 text-right">{formatMoney(c.balance)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
