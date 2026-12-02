/**
 * E2E: the finance officer splits an invoice into a payment plan, sees the instalments fill as money comes in, and
 * cancels the plan.
 */
import { test, expect } from "@playwright/test";
import { login } from "./helpers";
import { db } from "./db";

test("finance creates a payment plan, a payment fills the first instalment, and the plan can be cancelled", async ({ page }) => {
  const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
  const enrolment = await db.enrollment.findFirstOrThrow({ where: { campusId: campus.id, status: "ACTIVE" } });
  const tag = Date.now().toString(36).toUpperCase();
  const invoice = await db.invoice.create({ data: { tenantId: campus.tenantId, campusId: campus.id, studentId: enrolment.studentId, number: `PL-${tag}`, periodLabel: `E2E plan ${tag}`, dueDate: new Date(Date.now() + 30 * 86_400_000), total: 30000, subtotal: 30000, balance: 30000 } });

  await login(page, "finance@hmss.edu");
  await page.goto(`/portal/fees/invoices/${invoice.id}`);
  await page.waitForLoadState("networkidle");
  const card = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Payment plan" }) });
  await card.locator("select[name=installments]").selectOption("3");
  await card.getByRole("button", { name: "Create payment plan" }).click();

  const table = page.getByTestId("plan-installments");
  await expect(table).toBeVisible();
  await expect(table.locator("tr")).toHaveCount(3);
  await expect(table.getByText("$100.00")).toHaveCount(3);
  // The form is replaced by the plan once one exists.
  await expect(page.getByRole("button", { name: "Create payment plan" })).toHaveCount(0);

  // $120 pays the first instalment and $20 of the second.
  const pay = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Record payment" }) });
  await pay.locator('input[name="amount"]').fill("120.00");
  await pay.getByRole("button", { name: "Record & allocate" }).click();
  await expect(page.getByText(/recorded, \$120\.00 applied/).first()).toBeVisible();
  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(table.getByText("Paid", { exact: true })).toHaveCount(1);
  await expect(table.getByText("$20.00 paid")).toBeVisible();

  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Cancel plan" }).click();
  await expect(page.getByText("CANCELLED")).toBeVisible();
  expect((await db.paymentPlan.findFirstOrThrow({ where: { invoiceId: invoice.id } })).status).toBe("CANCELLED");
});
