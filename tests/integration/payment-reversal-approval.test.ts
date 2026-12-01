import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
let queue: unknown[] = [];
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
// Normally `current`; a test can queue contexts so several overlapping calls each get their own person.
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => (queue.length ? queue.shift() : current) }));

import { reversePayment } from "@/app/portal/fees/payment-actions";
import { issueRefund } from "@/app/portal/fees/actions";
import { decideApproval } from "@/app/portal/approvals/actions";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

describe("payment reversal needs a second approver", () => {
  let tenantId: string, campusId: string, otherCampus: string, studentId: string;
  let maker: unknown, makerId: string, checker: unknown, checker2: unknown, clerk: unknown, otherCampusAdjuster: unknown;

  const adjuster = async (campus: string) => { const u = await makeUser({ tenantId, permissions: ["fee.read", "fee.adjust"], scope: "CAMPUS", campusId: campus }); return { u, ctx: await authContextFor(u.id) }; };
  // A paid invoice: payment fully allocated to it.
  const paidInvoice = async (amount = 10000) => {
    const invoice = await prisma.invoice.create({ data: { tenantId, campusId, studentId, number: uid("INV"), periodLabel: "T1", dueDate: new Date(), total: amount, subtotal: amount, balance: 0, status: "PAID" } });
    const payment = await prisma.payment.create({ data: { tenantId, campusId, studentId, number: uid("R"), method: "CASH", amount, status: "CONFIRMED", receivedAt: new Date() } });
    await prisma.allocation.create({ data: { tenantId, paymentId: payment.id, invoiceId: invoice.id, amount } });
    return { invoice, payment };
  };
  const request = async (paymentId: string) => { current = maker; return reversePayment({}, fd({ paymentId, reason: "Cheque bounced" })); };
  const pendingFor = (paymentId: string) => prisma.approvalRequest.findFirstOrThrow({ where: { tenantId, referenceId: paymentId, requestType: "fee.payment.reverse" }, orderBy: { createdAt: "desc" } });

  beforeAll(async () => {
    tenantId = (await makeTenant("Reversal Org")).id;
    campusId = (await makeCampus(tenantId, "A")).id;
    otherCampus = (await makeCampus(tenantId, "B")).id;
    studentId = (await makeStudent({ tenantId, campusId, firstName: "Rae", lastName: "Verse", admissionNumber: uid("A") })).id;
    const m = await adjuster(campusId); maker = m.ctx; makerId = m.u.id;
    checker = (await adjuster(campusId)).ctx;
    checker2 = (await adjuster(campusId)).ctx;
    otherCampusAdjuster = (await adjuster(otherCampus)).ctx;
    clerk = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read"], scope: "CAMPUS", campusId })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  it("a request changes nothing until someone else approves it", async () => {
    const { invoice, payment } = await paidInvoice();
    const r = await request(payment.id);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/sent for approval/);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("CONFIRMED");
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status).toBe("PAID");
    expect((await pendingFor(payment.id)).status).toBe("PENDING");
    expect((await request(payment.id)).error).toMatch(/already waiting/);
    expect(await prisma.approvalRequest.count({ where: { tenantId, referenceId: payment.id } })).toBe(1);
  });

  it("only another person with fee adjustment rights on that campus can decide it", async () => {
    const { payment } = await paidInvoice();
    await request(payment.id);
    const req = await pendingFor(payment.id);
    for (const [who, expected] of [[maker, /cannot approve your own/], [clerk, /not allowed/], [otherCampusAdjuster, /not allowed/]] as const) {
      current = who;
      expect((await decideApproval({}, fd({ id: req.id, decision: "APPROVED" }))).error, String(expected)).toMatch(expected);
    }
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("CONFIRMED");
  });

  it("approval reverses the payment, reopens the invoice, audits both people and tells the requester", async () => {
    const { invoice, payment } = await paidInvoice();
    await request(payment.id);
    const req = await pendingFor(payment.id);
    current = checker;
    const r = await decideApproval({}, fd({ id: req.id, decision: "APPROVED" }));
    expect(r.ok).toBe(true);

    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("REVERSED");
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(inv.balance).toBe(10000);
    expect(inv.status).toBe("OPEN");
    expect(await prisma.allocation.count({ where: { paymentId: payment.id } })).toBe(0);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("APPROVED");

    const ev = await prisma.auditEvent.findFirstOrThrow({ where: { chainKey: tenantId, action: "fee.payment.reversed", targetId: payment.id } });
    expect(JSON.stringify(ev.metadata)).toContain(req.id);
    expect(JSON.stringify(ev.metadata)).toContain(makerId);
    expect(await prisma.message.count({ where: { tenantId, recipientUserId: makerId, relatedId: req.id, title: "Request approved" } })).toBe(1);

    // decided requests cannot be decided again
    expect((await decideApproval({}, fd({ id: req.id, decision: "APPROVED" }))).error).toMatch(/already approved/);
  });

  it("rejection needs a reason, leaves the payment alone and allows a new request", async () => {
    const { payment } = await paidInvoice();
    await request(payment.id);
    const req = await pendingFor(payment.id);
    current = checker;
    expect((await decideApproval({}, fd({ id: req.id, decision: "REJECTED" }))).error).toMatch(/reason/);
    expect((await decideApproval({}, fd({ id: req.id, decision: "REJECTED", note: "Cheque cleared" }))).ok).toBe(true);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("CONFIRMED");
    expect((await request(payment.id)).ok).toBe(true);
  });

  it("an approval that would leave the account negative fails and the request stays open", async () => {
    // Paid 100.00 unallocated, 40.00 refunded: reversing it would leave -40.00.
    const payment = await prisma.payment.create({ data: { tenantId, campusId, studentId, number: uid("R"), method: "CASH", amount: 4000, status: "CONFIRMED", receivedAt: new Date() } });
    await prisma.refund.create({ data: { tenantId, studentId, amount: 4000, method: "BANK", reason: "Overpayment" } });
    await request(payment.id);
    const req = await pendingFor(payment.id);
    current = checker;
    const r = await decideApproval({}, fd({ id: req.id, decision: "APPROVED" }));
    expect(r.error).toMatch(/already issued.*Reject the request/);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("PENDING");
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("CONFIRMED");
  });

  it("two approvers deciding at once execute a refund only once", async () => {
    await prisma.payment.create({ data: { tenantId, campusId, studentId, number: uid("R"), method: "CASH", amount: 50000, status: "CONFIRMED", receivedAt: new Date() } });
    const before = await prisma.refund.count({ where: { tenantId, studentId } });
    current = maker;
    await issueRefund({}, fd({ studentId, amount: "10.00", reason: "Duplicate fee", method: "BANK" }));
    const req = await prisma.approvalRequest.findFirstOrThrow({ where: { tenantId, requestType: "fee.adjust", status: "PENDING" }, orderBy: { createdAt: "desc" } });

    queue = [checker, checker2];
    const results = await Promise.all([decideApproval({}, fd({ id: req.id, decision: "APPROVED" })), decideApproval({}, fd({ id: req.id, decision: "APPROVED" }))]);
    queue = [];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await prisma.refund.count({ where: { tenantId, studentId } })).toBe(before + 1);
  });

  it("a school with one finance administrator can switch the second approver off, and the reversal is then direct", async () => {
    await prisma.orgSetting.create({ data: { tenantId, key: "fees.reversalNeedsApproval", value: "0" } });
    const { payment } = await paidInvoice();
    current = maker;
    const r = await reversePayment({}, fd({ paymentId: payment.id, reason: "Duplicate payment" }));
    expect(r.message).toMatch(/reversed\./);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("REVERSED");
    await prisma.orgSetting.deleteMany({ where: { tenantId, key: "fees.reversalNeedsApproval" } });
  });
});
