import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePermission, canForCampus } from "@/lib/rbac";
import { allowedCampusIds } from "@/lib/scope";
import { prisma } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { PageHeader, Card, Badge, StatCard } from "@/components/ui";
import { effectiveSetting } from "@/lib/settings";
import { ActionForm } from "@/components/ActionForm";
import { recordPayment, addCreditNote, writeOffBalance, createPaymentPlan, cancelPaymentPlan } from "../../actions";

export default async function InvoiceDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const ctx = await requirePermission("fee.read");
  const { id } = await params;

  const invoice = await prisma.invoice.findFirst({
    where: { id, tenantId: ctx.tenantId! },
    include: {
      student: { include: { person: true } },
      lines: { include: { feeHead: true } },
      allocations: { include: { payment: true }, orderBy: { createdAt: "desc" } },
      creditNotes: { orderBy: { createdAt: "desc" } },
    },
  });
  if (!invoice) notFound();

  const allowed = allowedCampusIds(ctx, "fee.read");
  if (allowed && !allowed.includes(invoice.campusId)) notFound();

  const canCollect = canForCampus(ctx, "fee.collect", invoice.campusId);
  const canAdjust = canForCampus(ctx, "fee.adjust", invoice.campusId);
  const overdue = invoice.balance > 0 && invoice.dueDate < new Date();
  const waitingAdjustment = canAdjust
    ? await prisma.approvalRequest.findFirst({ where: { tenantId: ctx.tenantId!, requestType: "fee.creditnote", referenceId: invoice.id, status: "PENDING" } })
    : null;
  const plans = await prisma.paymentPlan.findMany({ where: { invoiceId: invoice.id, tenantId: ctx.tenantId! }, include: { installments: { orderBy: { dueDate: "asc" } } }, orderBy: { createdAt: "desc" } });
  const activePlan = plans.find((p) => p.status === "ACTIVE");
  const adjustNeedsApproval = canAdjust && (await effectiveSetting(ctx.tenantId!, invoice.campusId, "fees.adjustmentNeedsApproval")) !== "0";

  return (
    <div>
      <div className="mb-4">
        <Link href="/portal/fees/invoices" className="text-sm text-brand-700 hover:underline">
          ← Invoices
        </Link>
      </div>

      <PageHeader
        title={invoice.number}
        subtitle={`${invoice.student.person.firstName} ${invoice.student.person.lastName} · ${invoice.periodLabel} · due ${invoice.dueDate.toLocaleDateString()}`}
        action={
          <div className="flex items-center gap-2">
            <a
              href={`/portal/fees/invoices/${invoice.id}/print`}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg bg-white px-3 py-1.5 text-sm font-medium ring-1 ring-inset ring-[color:var(--color-line)] hover:bg-slate-50"
            >
              Print invoice
            </a>
            {(invoice.allocations.length > 0 || invoice.creditNotes.length > 0) && (
              <a
                href={`/portal/fees/invoices/${invoice.id}/receipt`}
                target="_blank"
                rel="noopener noreferrer"
                className="rounded-lg bg-white px-3 py-1.5 text-sm font-medium ring-1 ring-inset ring-[color:var(--color-line)] hover:bg-slate-50"
              >
                View receipt
              </a>
            )}
            <Badge tone={invoice.status === "PAID" ? "green" : invoice.status === "PARTIAL" ? "amber" : "sky"}>{invoice.status}</Badge>
          </div>
        }
      />

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <StatCard label="Total" value={formatMoney(invoice.total)} />
        <StatCard label="Balance" value={formatMoney(invoice.balance)} tone={invoice.balance > 0 ? "amber" : "green"} />
        <StatCard label="Discount" value={formatMoney(invoice.discountTotal)} tone="slate" />
        <StatCard label="Tax" value={formatMoney(invoice.taxTotal)} tone="slate" />
      </div>

      {overdue && (
        <div className="mt-4 rounded-lg bg-red-50 px-4 py-2 text-sm text-red-700 ring-1 ring-inset ring-red-200">
          This invoice is overdue.
        </div>
      )}

      <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <Card>
            <h3 className="mb-3 font-semibold">Line items</h3>
            <table className="w-full text-sm">
              <tbody>
                {invoice.lines.map((l) => (
                  <tr key={l.id} className="border-b border-[color:var(--color-line)] last:border-0">
                    <td className="py-2">{l.description}</td>
                    <td className="py-2 text-right text-[color:var(--color-muted)]">
                      {l.taxAmount > 0 ? `+${formatMoney(l.taxAmount)} tax` : ""}
                    </td>
                    <td className="py-2 text-right font-medium">{formatMoney(l.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-[color:var(--color-line)]">
                  <td className="pt-2 font-semibold" colSpan={2}>Total</td>
                  <td className="pt-2 text-right font-semibold">{formatMoney(invoice.total)}</td>
                </tr>
              </tfoot>
            </table>
          </Card>

          <Card>
            <h3 className="mb-3 font-semibold">Payments &amp; adjustments</h3>
            {invoice.allocations.length === 0 && invoice.creditNotes.length === 0 ? (
              <p className="text-sm text-[color:var(--color-muted)]">Nothing applied yet.</p>
            ) : (
              <ul className="divide-y divide-[color:var(--color-line)] text-sm">
                {invoice.allocations.map((a) => (
                  <li key={a.id} className="flex items-center justify-between py-2">
                    <span>Payment <Link href={`/portal/fees/receipt/${a.payment.id}`} className="text-brand-700 hover:underline">{a.payment.number}</Link> · {a.payment.method}</span>
                    <span className="font-medium text-green-700">{formatMoney(a.amount)}</span>
                  </li>
                ))}
                {invoice.creditNotes.map((c) => (
                  <li key={c.id} className="flex items-center justify-between py-2">
                    <span>Credit note · {c.reason}</span>
                    <span className="font-medium text-sky-700">−{formatMoney(c.amount)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <div className="space-y-4">
          {invoice.balance > 0 && canCollect && (
            <Card>
              <h3 className="mb-3 font-semibold">Record payment</h3>
              <ActionForm action={recordPayment} submit="Record & allocate" pendingLabel="Recording…" className="space-y-3">
                <input type="hidden" name="studentId" value={invoice.studentId} />
                <input type="hidden" name="invoiceId" value={invoice.id} />
                <div>
                  <label className={labelCls}>Amount ($)</label>
                  <input name="amount" type="number" step="0.01" min="0.01" required defaultValue={(invoice.balance / 100).toFixed(2)} className={input} />
                </div>
                <div>
                  <label className={labelCls}>Method</label>
                  <select name="method" className={input} defaultValue="CASH">
                    <option value="CASH">Cash</option>
                    <option value="BANK">Bank transfer</option>
                    <option value="CARD">Card</option>
                    <option value="WALLET">Wallet</option>
                    <option value="CHEQUE">Cheque</option>
                    <option value="GATEWAY">Online gateway</option>
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Reference</label>
                  <input name="reference" className={input} placeholder="Optional" />
                </div>
                <p className="text-xs text-[color:var(--color-muted)]">
                  Payment is allocated to open invoices oldest-first; any excess is held as advance credit.
                </p>
              </ActionForm>
            </Card>
          )}

          {invoice.balance > 0 && (
            <Card>
              <h3 className="mb-3 font-semibold">Adjustment / credit note</h3>
              {canAdjust && waitingAdjustment ? (
                <p className="text-sm" data-testid="adjustment-waiting">
                  An adjustment of this invoice is waiting for another approver (requested {waitingAdjustment.createdAt.toLocaleDateString()}). Nothing has changed yet.
                </p>
              ) : canAdjust ? (
                <ActionForm action={addCreditNote} submit={adjustNeedsApproval ? "Request credit note" : "Apply credit note"} variant="ghost" className="space-y-3" confirmText={adjustNeedsApproval ? undefined : "Apply this credit note? It lowers what the family owes."}>
                  <input type="hidden" name="invoiceId" value={invoice.id} />
                  <div>
                    <label className={labelCls}>Amount ($)</label>
                    <input name="amount" type="number" step="0.01" min="0.01" required className={input} />
                  </div>
                  <div>
                    <label className={labelCls}>Reason (required)</label>
                    <input name="reason" required minLength={5} maxLength={300} className={input} placeholder="e.g. hardship waiver" />
                  </div>
                  {adjustNeedsApproval && <p className="text-xs text-[color:var(--color-muted)]">A second person must approve it before anything changes.</p>}
                </ActionForm>
              ) : (
                <p className="text-sm text-[color:var(--color-muted)]">
                  Credit notes and refunds require approval rights (separation of duties). Ask a campus administrator.
                </p>
              )}
            </Card>
          )}

          {invoice.balance > 0 && canAdjust && !waitingAdjustment && (
            <Card>
              <h3 className="mb-3 font-semibold">Write off balance</h3>
              <ActionForm action={writeOffBalance} submit={adjustNeedsApproval ? `Request write-off of ${formatMoney(invoice.balance)}` : `Write off ${formatMoney(invoice.balance)}`} variant="danger" className="space-y-3" confirmText={adjustNeedsApproval ? undefined : `Write off ${formatMoney(invoice.balance)}? The invoice is marked paid.`}>
                <input type="hidden" name="invoiceId" value={invoice.id} />
                <div>
                  <label className={labelCls}>Reason (required)</label>
                  <input name="reason" required minLength={5} maxLength={300} className={input} placeholder="e.g. bad debt — unable to collect" />
                </div>
                <p className="text-xs text-[color:var(--color-muted)]">
                  Credits the full balance of {formatMoney(invoice.balance)} and marks the invoice as paid.{adjustNeedsApproval ? " A second person must approve it first." : ""} It cannot be undone from this screen.
                </p>
              </ActionForm>
            </Card>
          )}

          {plans.map((plan) => (
            <Card key={plan.id}>
              <div className="mb-2 flex items-center justify-between">
                <h3 className="font-semibold">Payment plan</h3>
                <Badge tone={plan.status === "ACTIVE" ? "sky" : plan.status === "COMPLETED" ? "green" : "slate"}>{plan.status}</Badge>
              </div>
              {plan.note && <p className="mb-2 text-xs text-[color:var(--color-muted)]">{plan.note}</p>}
              <table className="w-full text-sm" data-testid="plan-installments">
                <tbody>
                  {plan.installments.map((i, n) => {
                    const late = plan.status === "ACTIVE" && i.status !== "PAID" && i.dueDate < new Date();
                    return (
                      <tr key={i.id} className="border-b border-[color:var(--color-line)] last:border-0">
                        <td className="py-1.5 pr-2">{n + 1}</td>
                        <td className="py-1.5 pr-2">{i.dueDate.toLocaleDateString()}</td>
                        <td className="py-1.5 pr-2 text-right">{formatMoney(i.amount)}</td>
                        <td className="py-1.5 text-right">{i.status === "PAID" ? <Badge tone="green">Paid</Badge> : late ? <Badge tone="red">Overdue</Badge> : i.paidAmount > 0 ? <Badge tone="amber">{formatMoney(i.paidAmount)} paid</Badge> : <Badge tone="slate">Due</Badge>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {plan.status === "ACTIVE" && canCollect && (
                <ActionForm action={cancelPaymentPlan} submit="Cancel plan" variant="danger" className="mt-3" confirmText="Cancel this payment plan? Late fees can then apply to the invoice.">
                  <input type="hidden" name="planId" value={plan.id} />
                </ActionForm>
              )}
            </Card>
          ))}

          {invoice.balance > 0 && canCollect && !activePlan && (
            <Card>
              <h3 className="mb-3 font-semibold">Payment plan</h3>
              <ActionForm action={createPaymentPlan} submit="Create payment plan" pendingLabel="Creating…" className="space-y-3">
                <input type="hidden" name="invoiceId" value={invoice.id} />
                <div>
                  <label className={labelCls}>Number of installments</label>
                  <select name="installments" className={input} defaultValue="3">
                    {[2, 3, 4, 6, 9, 12].map((n) => (
                      <option key={n} value={n}>{n} installments ({formatMoney(Math.floor(invoice.balance / n))} each)</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Note (optional)</label>
                  <input name="note" maxLength={300} className={input} placeholder="e.g. agreed with parent on call" />
                </div>
              </ActionForm>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

const input =
  "w-full rounded-lg border border-[color:var(--color-line)] bg-white px-3 py-2 text-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-200";
const labelCls = "mb-1 block text-xs text-[color:var(--color-muted)]";
