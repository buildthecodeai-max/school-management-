/**
 * E2E: the owner builds a survey and a per-child consent request, the parent answers them from their own
 * portal, and the owner sees the results. Answers persist and can only be given once.
 */
import { test, expect } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

test.describe("Forms, surveys and consent", () => {
  test("owner builds a survey, the parent answers it once, the owner sees the result", async ({ page }) => {
    await login(page, "owner@hmss.edu");
    await page.goto("/portal/messages/forms/new");
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: /New form, survey or consent request/ })).toBeVisible();

    await page.locator('input[name="title"]').fill("Term feedback");
    await page.getByLabel("Question 1 wording").fill("How was the term?");
    await page.getByLabel("Question 1 options").fill("Good\nPoor");
    await page.getByLabel("Parents and guardians").check();

    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeDisabled();
    await page.getByRole("button", { name: "Preview audience" }).click();
    await expect(page.getByText(/would be requested from/)).toBeVisible();
    await expect(send).toBeEnabled();

    // Editing a question makes the preview stale again.
    await page.getByLabel("Question 1 wording").fill("How was this term?");
    await expect(send).toBeDisabled();
    await page.getByRole("button", { name: "Preview audience" }).click();
    await send.click();
    await expect(page.getByRole("status").filter({ hasText: /^Sent to \d+/ })).toBeVisible();

    const form = await db.form.findFirstOrThrow({ where: { title: "Term feedback" } });
    expect(form.status).toBe("OPEN");
    expect(form.recipientCount).toBeGreaterThan(0);
    await logout(page);

    await login(page, "parent@hmss.edu");
    await page.goto("/portal/messages");
    await expect(page.getByText(/Forms to complete:/)).toBeVisible();
    await page.getByRole("link", { name: /Forms to complete/ }).click();
    await page.waitForURL("**/portal/forms");
    await page.getByRole("link", { name: /Term feedback/ }).click();
    await page.waitForURL(/\/portal\/forms\/.+/);
    await page.waitForLoadState("networkidle");

    // A required question cannot be skipped.
    await page.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /How was this term/ })).toBeVisible();
    await page.getByLabel("Good").check();
    await page.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByText(/Your response is recorded/)).toBeVisible();

    const mine = await db.formRecipient.findFirstOrThrow({ where: { formId: form.id, respondedAt: { not: null } }, include: { response: true } });
    expect(mine.response?.answers).toEqual({ q1: "Good" });

    // Opening it again shows the answer, with no form to resubmit.
    await page.goto(`/portal/forms/${mine.id}`);
    await expect(page.getByText("Answered", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Submit" })).toHaveCount(0);
    await logout(page);

    await login(page, "owner@hmss.edu");
    await page.goto(`/portal/messages/forms/${form.id}`);
    await expect(page.getByRole("heading", { name: "Term feedback" })).toBeVisible();
    await expect(page.getByText(/1 of \d+/).first()).toBeVisible();
    await expect(page.getByText("1. How was this term?")).toBeVisible();
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Close now" }).click();
    await expect.poll(async () => (await db.form.findUniqueOrThrow({ where: { id: form.id } })).status).toBe("CLOSED");
    await logout(page);
  });

  test("a consent request can be sent per child and answered with agree or decline", async ({ page }) => {
    await login(page, "owner@hmss.edu");
    await page.goto("/portal/messages/forms/new");
    await page.waitForLoadState("networkidle");
    await page.getByText("Consent request", { exact: true }).click();
    await page.locator('input[name="title"]').fill("Museum trip");
    await page.locator('textarea[name="description"]').fill("A day trip to the science museum on 5 May.");
    await page.getByLabel("Question 1 wording").fill("Any allergies?");
    await page.getByLabel("Question 1 type").selectOption("TEXT");
    await page.getByLabel("Parents and guardians").check();
    await page.getByLabel(/One answer per child/).check();
    await page.getByRole("button", { name: "Preview audience" }).click();
    await expect(page.getByText(/would be requested from/)).toBeVisible();
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: /^Sent to \d+/ })).toBeVisible();

    const form = await db.form.findFirstOrThrow({ where: { title: "Museum trip" } });
    expect(form.kind).toBe("CONSENT");
    expect(form.perChild).toBe(true);
    const rows = await db.formRecipient.findMany({ where: { formId: form.id } });
    expect(rows.every((r) => r.studentId)).toBe(true);
    await logout(page);

    await login(page, "parent@hmss.edu");
    await page.goto("/portal/forms");
    await page.waitForLoadState("networkidle");
    const links = page.getByRole("link", { name: /Museum trip/ });
    const count = await links.count();
    expect(count).toBeGreaterThanOrEqual(1);
    await links.first().click();
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /agree or decline/i })).toBeVisible();
    await page.getByLabel("I do not agree").check();
    await page.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByText(/Your reply is recorded/)).toBeVisible();
    await expect(page.getByText("Declined", { exact: true })).toBeVisible();
    expect(await db.formResponse.count({ where: { formId: form.id, decision: "DECLINE" } })).toBe(1);
    await logout(page);
  });

  test("a parent cannot open the forms manager", async ({ page }) => {
    await login(page, "parent@hmss.edu");
    for (const path of ["/portal/messages/forms", "/portal/messages/forms/new"]) {
      await page.goto(path);
      await expect(page).toHaveURL(/denied=communication/);
    }
    await logout(page);
  });
});
