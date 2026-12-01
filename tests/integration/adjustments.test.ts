import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

let current: unknown;
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/rbac", async (orig) => ({ ...(await orig<typeof import("@/lib/rbac")>()), requireUser: async () => current }));

import { addCreditNote, writeOffBalance } from "@/app/portal/fees/actions";
import { decideApproval } from "@/app/portal/approvals/actions";
import { prisma, makeTenant, makeCampus, makeUser, makeStudent, authContextFor, cleanupAll, uid } from "./helpers";

const fd = (o: Record<string, string>) => { const f = new FormData(); for (const [k, v] of Object.entries(o)) f.set(k, v); return f; };

describe("credit notes and write-offs need a second approver", () => {
  let tenantId: string, campusId: string, otherCampus: string, studentId: string;
  let maker: unknown, makerId: string, checker: unknown, clerk: unknown, otherCampusAdjuster: unknown;

  const adjuster = async (campus: string) => { const u = await makeUser({ tenantId, permissions: ["fee.read", "fee.adjust"], scope: "CAMPUS", campusId: campus }); return { u, ctx: await authContextFor(u.id) }; };
  const invoice = async (total = 10000, status: "OPEN" | "VOID" = "OPEN") =>
    (await prisma.invoice.create({ data: { tenantId, campusId, studentId, number: uid("INV"), periodLabel: "T1", dueDate: new Date(), total, subtotal: total, balance: total, status } })).id;
  const creditNote = (invoiceId: string, amount: string, reason = "Hardship waiver") => { current = maker; return addCreditNote({}, fd({ invoiceId, amount, reason })); };
  const writeOff = (invoiceId: string, reason = "Unable to collect") => { current = maker; return writeOffBalance({}, fd({ invoiceId, reason })); };
  const pending = (invoiceId: string) => prisma.approvalRequest.findFirstOrThrow({ where: { tenantId, referenceId: invoiceId, requestType: "fee.creditnote" }, orderBy: { createdAt: "desc" } });
  const approve = (id: string, as: unknown = checker) => { current = as; return decideApproval({}, fd({ id, decision: "APPROVED" })); };
  const get = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    tenantId = (await makeTenant("Adjust Org")).id;
    campusId = (await makeCampus(tenantId, "A")).id;
    otherCampus = (await makeCampus(tenantId, "B")).id;
    studentId = (await makeStudent({ tenantId, campusId, firstName: "Ada", lastName: "Just", admissionNumber: uid("A") })).id;
    const m = await adjuster(campusId); maker = m.ctx; makerId = m.u.id;
    checker = (await adjuster(campusId)).ctx;
    otherCampusAdjuster = (await adjuster(otherCampus)).ctx;
    clerk = await authContextFor((await makeUser({ tenantId, permissions: ["fee.read"], scope: "CAMPUS", campusId })).id);
  });
  afterAll(async () => { await cleanupAll(); await prisma.$disconnect(); });

  it("checks rights, reason, amount and invoice state before anything is requested", async () => {
    const id = await invoice();
    current = clerk;
    expect((await addCreditNote({}, fd({ invoiceId: id, amount: "10", reason: "Hardship waiver" }))).error).toMatch(/fee-adjustment rights/);
    current = otherCampusAdjuster;
    expect((await writeOffBalance({}, fd({ invoiceId: id, reason: "Unable to collect" }))).error).toMatch(/fee-adjustment rights/);
    expect((await creditNote(id, "10", "no")).error).toMatch(/reason/);
    expect((await creditNote(id, "0")).error).toMatch(/positive/);
    expect((await creditNote(id, "100.01")).error).toMatch(/cannot exceed/);
    expect((await creditNote(await invoice(5000, "VOID"), "10")).error).toMatch(/no longer open/);
    expect((await creditNote("missing", "10")).error).toMatch(/not found/);
    expect(await prisma.approvalRequest.count({ where: { tenantId, requestType: "fee.creditnote" } })).toBe(0);
  });

  it("a credit note is only a request until someone else approves it", async () => {
    const id = await invoice();
    const r = await creditNote(id, "30.00");
    expect(r.message).toMatch(/sent for approval/);
    expect((await get(id)).balance).toBe(10000);
    expect(await prisma.creditNote.count({ where: { invoiceId: id } })).toBe(0);
    expect((await creditNote(id, "5.00")).error).toMatch(/already waiting/);
    expect((await writeOff(id)).error).toMatch(/already waiting/);

    const req = await pending(id);
    expect((await approve(req.id, maker)).error).toMatch(/cannot approve your own/);
    expect((await approve(req.id, clerk)).error).toMatch(/not allowed/);
    expect((await approve(req.id, otherCampusAdjuster)).error).toMatch(/not allowed/);
    expect((await get(id)).balance).toBe(10000);

    expect((await approve(req.id)).ok).toBe(true);
    const inv = await get(id);
    expect(inv.balance).toBe(7000);
    expect(inv.status).toBe("PARTIAL");
    const note = await prisma.creditNote.findFirstOrThrow({ where: { invoiceId: id } });
    expect(note.amount).toBe(3000);
    expect(note.approvedByUserId).not.toBe(makerId);

    const ev = await prisma.auditEvent.findFirstOrThrow({ where: { chainKey: tenantId, action: "fee.creditnote", targetId: id } });
    expect(JSON.stringify(ev.metadata)).toContain(req.id);
    expect(JSON.stringify(ev.metadata)).toContain(makerId);
    expect((await approve(req.id)).error).toMatch(/already approved/);
  });

  it("a write-off approved by someone else clears the balance and marks the invoice paid", async () => {
    const id = await invoice(8000);
    expect((await writeOff(id)).message).toMatch(/sent for approval/);
    expect((await approve((await pending(id)).id)).ok).toBe(true);
    const inv = await get(id);
    expect(inv.balance).toBe(0);
    expect(inv.status).toBe("PAID");
    expect(await prisma.auditEvent.count({ where: { chainKey: tenantId, action: "fee.writeoff", targetId: id } })).toBe(1);
  });

  it("a rejected request changes nothing and can be asked again", async () => {
    const id = await invoice();
    await creditNote(id, "10");
    const req = await pending(id);
    current = checker;
    expect((await decideApproval({}, fd({ id: req.id, decision: "REJECTED" }))).error).toMatch(/reason/);
    expect((await decideApproval({}, fd({ id: req.id, decision: "REJECTED", note: "Not agreed" }))).ok).toBe(true);
    expect((await get(id)).balance).toBe(10000);
    expect((await creditNote(id, "10")).ok).toBe(true);
  });

  it("an approval that no longer fits the invoice fails and the request stays open", async () => {
    // Write-off requested at 100.00, then 40.00 is paid: approving would forgive 100.00 of a 60.00 balance.
    const id = await invoice();
    await writeOff(id);
    const payment = await prisma.payment.create({ data: { tenantId, campusId, studentId, number: uid("R"), method: "CASH", amount: 4000, status: "CONFIRMED", receivedAt: new Date() } });
    await prisma.allocation.create({ data: { tenantId, paymentId: payment.id, invoiceId: id, amount: 4000 } });
    await prisma.invoice.update({ where: { id }, data: { balance: 6000, status: "PARTIAL" } });
    const req = await pending(id);
    const r = await approve(req.id);
    expect(r.error).toMatch(/no longer matches.*Reject the request/);
    expect((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("PENDING");
    expect((await get(id)).balance).toBe(6000);
  });

  it("a school with one finance administrator can apply directly, and overlapping credits cannot exceed the balance", async () => {
    await prisma.orgSetting.create({ data: { tenantId, key: "fees.adjustmentNeedsApproval", value: "0" } });
    const id = await invoice();
    const one = await creditNote(id, "25.00");
    expect(one.message).toMatch(/applied/);
    expect((await get(id)).balance).toBe(7500);

    // Two 60.00 credits at once against 75.00: exactly one may land.
    const [a, b] = await Promise.all([creditNote(id, "60.00"), creditNote(id, "60.00")]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect((await get(id)).balance).toBe(1500);
    expect(await prisma.creditNote.count({ where: { invoiceId: id } })).toBe(2);

    const wo = await invoice(4000);
    expect((await writeOff(wo)).ok).toBe(true);
    expect((await get(wo)).status).toBe("PAID");
  });
});
