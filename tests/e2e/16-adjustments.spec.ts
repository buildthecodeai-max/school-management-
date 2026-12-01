/**
 * E2E: credit notes and write-offs need a second person. The owner requests them from the invoice page; the invoice is
 * unchanged until the campus administrator approves under Approvals.
 */
import { test, expect } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

test("owner requests a credit note and a write-off, the campus administrator approves both", async ({ page }) => {
  const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
  const enrolled = await db.enrollment.findMany({ where: { campusId: campus.id, status: "ACTIVE" }, take: 2 });
  const tag = Date.now().toString(36).toUpperCase();
  const make = (studentId: string, n: string) => db.invoice.create({ data: { tenantId: campus.tenantId, campusId: campus.id, studentId, number: `AD-${tag}-${n}`, periodLabel: "E2E adjust", dueDate: new Date(), total: 50000, subtotal: 50000, balance: 50000, status: "OPEN" } });
  const credit = await make(enrolled[0].studentId, "CN");
  const wo = await make(enrolled[1].studentId, "WO");

  await login(page, "owner@hmss.edu");
  page.on("dialog", (d) => d.accept());

  // Credit note request
  await page.goto(`/portal/fees/invoices/${credit.id}`);
  await page.waitForLoadState("networkidle");
  const adjust = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Adjustment / credit note" }) });
  await adjust.locator('input[name="amount"]').fill("125.00");
  await page.getByPlaceholder("e.g. hardship waiver").fill("Hardship waiver agreed with parent");
  await page.getByRole("button", { name: "Request credit note" }).click();
  await expect(page.getByText(/sent for approval/).first()).toBeVisible();
  expect((await db.invoice.findUniqueOrThrow({ where: { id: credit.id } })).balance).toBe(50000);
  await page.reload();
  await page.waitForLoadState("networkidle");
  await expect(page.getByTestId("adjustment-waiting")).toBeVisible();

  // Write-off request
  await page.goto(`/portal/fees/invoices/${wo.id}`);
  await page.waitForLoadState("networkidle");
  await page.getByPlaceholder("e.g. bad debt — unable to collect").fill("Family left the country");
  await page.getByRole("button", { name: /Request write-off of/ }).click();
  await expect(page.getByText(/sent for approval/).first()).toBeVisible();
  expect((await db.invoice.findUniqueOrThrow({ where: { id: wo.id } })).status).toBe("OPEN");

  // The requester sees them waiting but cannot decide.
  await page.goto("/portal/approvals");
  await expect(page.getByText(`Credit note of $125.00 on invoice ${credit.number}`)).toBeVisible();
  await expect(page.getByText(`Write off $500.00 on invoice ${wo.number}`)).toBeVisible();
  await logout(page);

  await login(page, "admin@hmss.edu");
  for (const text of [`invoice ${credit.number}`, `invoice ${wo.number}`]) {
    await page.goto("/portal/approvals");
    await page.waitForLoadState("networkidle");
    await page.locator("div.card").filter({ hasText: text }).getByRole("button", { name: "Approve" }).click();
    await expect(page.getByText("Approved and executed.").first()).toBeVisible();
  }

  const a = await db.invoice.findUniqueOrThrow({ where: { id: credit.id } });
  expect(a.balance).toBe(37500);
  expect(a.status).toBe("PARTIAL");
  const b = await db.invoice.findUniqueOrThrow({ where: { id: wo.id } });
  expect(b.balance).toBe(0);
  expect(b.status).toBe("PAID");
});
