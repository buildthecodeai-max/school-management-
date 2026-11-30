/**
 * E2E: automatic late fees driven through the screen. The finance officer previews the invoices that are past their
 * grace period, adds the fee, and the invoice, its guardian notice and the next preview all reflect it.
 */
import { test, expect } from "@playwright/test";
import { login } from "./helpers";
import { db } from "./db";

const day = 86_400_000;

test.describe("Late fees", () => {
  test("finance previews, adds the late fee once, and invoices outside the rules are left alone", async ({ page }) => {
    const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
    const enrolled = await db.enrollment.findMany({ where: { campusId: campus.id, status: "ACTIVE" }, take: 3, select: { studentId: true } });
    expect(enrolled.length).toBe(3);
    const tag = Date.now().toString(36).toUpperCase();
    const make = (studentId: string, n: string, o: { due: number; status?: "OPEN" | "PAID"; balance?: number }) =>
      db.invoice.create({
        data: { tenantId: campus.tenantId, campusId: campus.id, studentId, number: `LF-${tag}-${n}`, periodLabel: "E2E late", dueDate: new Date(Date.now() - o.due * day), total: 20000, subtotal: 20000, balance: o.balance ?? 20000, status: o.status ?? "OPEN" },
      });
    const late = await make(enrolled[0].studentId, "LATE", { due: 30 });
    const inGrace = await make(enrolled[1].studentId, "GRACE", { due: 3 });
    const paid = await make(enrolled[2].studentId, "PAID", { due: 30, status: "PAID", balance: 0 });

    await login(page, "finance@hmss.edu");
    page.on("dialog", (d) => d.accept());
    await page.goto(`/portal/fees/late-fees?campusId=${campus.id}`);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Late fees", exact: true })).toBeVisible();

    // Preview lists the overdue invoice only.
    await expect(page.getByTestId("late-fee-summary")).toContainText("would be charged");
    await expect(page.getByRole("link", { name: late.number })).toBeVisible();
    await expect(page.getByRole("link", { name: inGrace.number })).toHaveCount(0);
    await expect(page.getByRole("link", { name: paid.number })).toHaveCount(0);

    const count = Number((await page.getByTestId("late-fee-summary").locator("strong").first().innerText()).trim());
    await page.getByRole("button", { name: /Add late fee to/ }).click();
    await expect(page.getByText(new RegExp(`Late fee added to ${count} invoice`)).first()).toBeVisible();

    const charged = await db.invoice.findUniqueOrThrow({ where: { id: late.id }, include: { lines: true } });
    expect(charged.total).toBe(20500);
    expect(charged.balance).toBe(20500);
    expect(charged.lines.map((l) => l.amount)).toEqual([500]);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: inGrace.id } })).total).toBe(20000);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: paid.id } })).total).toBe(20000);

    // Charged once: the page now has nothing to add, and the invoice shows the new line.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("link", { name: late.number })).toHaveCount(0);
    await page.goto(`/portal/fees/invoices/${late.id}`);
    await expect(page.getByText("Late fee (due")).toBeVisible();
  });

  test("a user without billing permission cannot open the page", async ({ page }) => {
    await login(page, "teacher@hmss.edu");
    await page.goto("/portal/fees/late-fees");
    await expect(page.getByRole("heading", { name: "Late fees", exact: true })).toHaveCount(0);
  });
});
