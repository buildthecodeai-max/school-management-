/**
 * E2E: the finance officer runs billing from the screens. Preview, post (with the confirmation), then see the same
 * period as already invoiced, and an instalment structure billed once rather than again on a second look.
 */
import { test, expect } from "@playwright/test";
import { login } from "./helpers";
import { db } from "./db";

test("finance previews and posts a billing run, and the same period cannot be billed twice", async ({ page }) => {
  const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
  const enrolment = await db.enrollment.findFirstOrThrow({ where: { campusId: campus.id, status: "ACTIVE" } });
  const grade = enrolment.gradeLevelId;
  const head = await db.feeHead.findFirstOrThrow({ where: { tenantId: campus.tenantId } });
  const tag = Date.now().toString(36).toUpperCase();
  const structure = await db.feeStructure.create({ data: { tenantId: campus.tenantId, campusId: campus.id, gradeLevelId: grade, name: `E2E bill ${tag}` } });
  await db.feeStructureLine.create({ data: { tenantId: campus.tenantId, structureId: structure.id, feeHeadId: head.id, amount: 30000, installmentCount: 3 } });
  const students = new Set((await db.enrollment.findMany({ where: { campusId: campus.id, gradeLevelId: grade, status: "ACTIVE" }, select: { studentId: true } })).map((e) => e.studentId)).size;
  const period = `E2E ${tag}`;
  const url = `/portal/fees/billing?campusId=${campus.id}&structureId=${structure.id}&period=${encodeURIComponent(period)}&due=2099-01-31`;

  await login(page, "finance@hmss.edu");
  await page.goto(url);
  await page.waitForLoadState("networkidle");
  await expect(page.getByText(`${students} to bill · 0 already invoiced`)).toBeVisible();
  await expect(page.getByText("$300.00").first()).toBeVisible();

  page.once("dialog", (d) => d.accept());
  await page.getByRole("button", { name: /Post \d+ students?'? invoices/ }).click();
  await expect(page).toHaveURL(/\/portal\/fees\/invoices\?posted=/);
  await expect(page.getByText(`Posted ${students * 3} invoices successfully.`)).toBeVisible();

  const invoices = await db.invoice.findMany({ where: { feeStructureId: structure.id } });
  expect(invoices).toHaveLength(students * 3);
  expect(invoices.reduce((s, i) => s + i.total, 0)).toBe(students * 30000);
  expect(new Set(invoices.map((i) => i.number)).size).toBe(invoices.length);

  // The same period again: everyone is already invoiced, including the instalment students, and there is nothing to post.
  await page.goto(url);
  await page.waitForLoadState("networkidle");
  await expect(page.getByText(`0 to bill · ${students} already invoiced`)).toBeVisible();
  await expect(page.getByRole("button", { name: /Post \d+/ })).toHaveCount(0);
  expect(await db.invoice.count({ where: { feeStructureId: structure.id } })).toBe(students * 3);
});
