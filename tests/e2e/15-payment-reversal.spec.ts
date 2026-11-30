/**
 * E2E: reversing a payment needs a second person. The owner requests it from the receipt; nothing changes until the
 * campus administrator approves it under Approvals, and then the receipt shows REVERSED and the invoice reopens.
 */
import { test, expect } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

test.describe("Payment reversal approval", () => {
  test("owner requests, the campus administrator approves, the receipt is reversed", async ({ page }) => {
    const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
    const enrolment = await db.enrollment.findFirstOrThrow({ where: { campusId: campus.id, status: "ACTIVE" } });
    const tag = Date.now().toString(36).toUpperCase();
    const invoice = await db.invoice.create({ data: { tenantId: campus.tenantId, campusId: campus.id, studentId: enrolment.studentId, number: `RV-${tag}`, periodLabel: "E2E reversal", dueDate: new Date(), total: 30000, subtotal: 30000, balance: 0, status: "PAID" } });
    const payment = await db.payment.create({ data: { tenantId: campus.tenantId, campusId: campus.id, studentId: enrolment.studentId, number: `RC-${tag}`, method: "CASH", amount: 30000, status: "CONFIRMED", receivedAt: new Date() } });
    await db.allocation.create({ data: { tenantId: campus.tenantId, paymentId: payment.id, invoiceId: invoice.id, amount: 30000 } });

    // Owner asks for the reversal.
    await login(page, "owner@hmss.edu");
    page.on("dialog", (d) => d.accept());
    await page.goto(`/portal/fees/receipt/${payment.id}`);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Request a reversal of this payment" })).toBeVisible();
    await page.getByPlaceholder("Reason").fill("Cheque bounced at the bank");
    await page.getByRole("button", { name: "Request reversal" }).click();
    await expect(page.getByText(/sent for approval/).first()).toBeVisible();

    expect((await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("CONFIRMED");
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByTestId("reversal-waiting")).toBeVisible();

    // The requester cannot decide their own request.
    await page.goto("/portal/approvals");
    await expect(page.getByText(`Reverse receipt RC-${tag}`)).toBeVisible();
    await expect(page.getByText("Waiting for another approver.").first()).toBeVisible();
    await logout(page);

    // Campus administrator approves.
    await login(page, "admin@hmss.edu");
    await page.goto("/portal/approvals");
    await page.waitForLoadState("networkidle");
    const card = page.locator("div.card").filter({ hasText: `Reverse receipt RC-${tag}` });
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByText("Approved and executed.").first()).toBeVisible();

    expect((await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe("REVERSED");
    const reopened = await db.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
    expect(reopened.status).toBe("OPEN");
    expect(reopened.balance).toBe(30000);

    await page.goto(`/portal/fees/receipt/${payment.id}`);
    await expect(page.getByText("REVERSED").first()).toBeVisible();
  });
});
