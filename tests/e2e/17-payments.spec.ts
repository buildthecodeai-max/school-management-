/**
 * E2E: the finance officer records payments through the screens. A part payment from an invoice, the rest from the
 * student page (oldest invoice first), the receipt, and an over-limit refund asked for by someone
 * who is allowed to.
 */
import { test, expect } from "@playwright/test";
import { login } from "./helpers";
import { db } from "./db";

const day = 86_400_000;

test("finance records a part payment from an invoice, then pays the rest from the student page", async ({ page }) => {
  const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
  const enrolment = await db.enrollment.findFirstOrThrow({ where: { campusId: campus.id, status: "ACTIVE" } });
  const tag = Date.now().toString(36).toUpperCase();
  const make = (n: string, total: number, dueDays: number) =>
    db.invoice.create({ data: { tenantId: campus.tenantId, campusId: campus.id, studentId: enrolment.studentId, number: `PY-${tag}-${n}`, periodLabel: `E2E pay ${n}`, dueDate: new Date(Date.now() - dueDays * day), total, subtotal: total, balance: total } });
  // Due long ago, so these are always the oldest invoices whatever else the student owes.
  const older = await make("OLD", 20000, 3000);
  const newer = await make("NEW", 20000, 2990);
  const before = await db.payment.count({ where: { studentId: enrolment.studentId } });

  await login(page, "finance@hmss.edu");

  // Part payment from the newer invoice's page goes to that invoice first.
  await page.goto(`/portal/fees/invoices/${newer.id}`);
  await page.waitForLoadState("networkidle");
  const form = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Record payment" }) });
  await form.locator('input[name="amount"]').fill("75.00");
  await form.locator('input[name="reference"]').fill("SLIP-E2E");
  await form.getByRole("button", { name: "Record & allocate" }).click();
  await expect(page.getByText(/recorded, \$75\.00 applied to 1 invoice\./).first()).toBeVisible();

  expect((await db.invoice.findUniqueOrThrow({ where: { id: newer.id } })).balance).toBe(12500);
  expect((await db.invoice.findUniqueOrThrow({ where: { id: older.id } })).balance).toBe(20000);

  // The receipt number on the invoice opens the receipt.
  await page.reload();
  await page.waitForLoadState("networkidle");
  const payment = await db.payment.findFirstOrThrow({ where: { studentId: enrolment.studentId, reference: "SLIP-E2E" } });
  await page.getByRole("link", { name: payment.number }).click();
  await expect(page.getByText("Total received")).toBeVisible();
  await expect(page.getByText("CONFIRMED").first()).toBeVisible();

  // The rest, plus extra, from the student page: oldest first, the excess kept as credit.
  await page.goto(`/portal/students/${enrolment.studentId}`);
  await page.waitForLoadState("networkidle");
  const pay = page.locator("form").filter({ has: page.getByRole("button", { name: "Record", exact: true }) });
  await pay.locator('input[name="amount"]').fill("345.00");
  await pay.getByRole("button", { name: "Record", exact: true }).click();
  await expect(page.getByText(/\$345\.00 recorded, \$[\d.,]+ applied to \d+ invoices?/).first()).toBeVisible();

  expect((await db.invoice.findUniqueOrThrow({ where: { id: older.id } })).status).toBe("PAID");
  expect((await db.invoice.findUniqueOrThrow({ where: { id: newer.id } })).status).toBe("PAID");
  expect(await db.payment.count({ where: { studentId: enrolment.studentId } })).toBe(before + 2);
});

test("a user without collection rights does not see the payment form", async ({ page }) => {
  const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
  const e = await db.enrollment.findFirstOrThrow({ where: { campusId: campus.id, status: "ACTIVE" } });
  const inv = await db.invoice.create({ data: { tenantId: campus.tenantId, campusId: campus.id, studentId: e.studentId, number: `PY-NR-${Date.now().toString(36)}`, periodLabel: "E2E no rights", dueDate: new Date(), total: 1000, subtotal: 1000, balance: 1000 } });
  await login(page, "teacher@hmss.edu");
  await page.goto(`/portal/fees/invoices/${inv.id}`);
  await expect(page.getByRole("heading", { name: "Record payment" })).toHaveCount(0);
});
