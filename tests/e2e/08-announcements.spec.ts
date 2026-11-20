/**
 * E2E: the owner previews and sends an announcement, the parent finds it in their inbox,
 * and an emergency broadcast needs its own confirmation.
 */
import { test, expect } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

test.describe("Announcements", () => {
  test("owner previews the audience, sends, and the parent receives it", async ({ page }) => {
    await login(page, "owner@hmss.edu");
    await page.goto("/portal/messages/compose");
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "New announcement" })).toBeVisible();

    await page.locator('input[name="title"]').fill("Sports day moved");
    await page.locator('textarea[name="body"]').fill("Sports day is now on Friday afternoon.");
    await page.getByLabel("Parents and guardians").check();

    // Sending is not possible until the audience has been previewed.
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeDisabled();
    await page.getByRole("button", { name: "Preview audience" }).click();
    await expect(page.getByText(/would receive this/)).toBeVisible();
    await expect(send).toBeEnabled();

    // Changing the audience makes the preview stale again.
    await page.getByLabel("Students", { exact: true }).check();
    await expect(send).toBeDisabled();
    await page.getByRole("button", { name: "Preview audience" }).click();
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByText(/^Sent to \d+/)).toBeVisible();

    const a = await db.announcement.findFirstOrThrow({ where: { title: "Sports day moved" } });
    expect(a.status).toBe("SENT");
    expect(a.recipientCount).toBeGreaterThan(0);
    await page.getByRole("link", { name: "View delivery status" }).click();
    await expect(page.getByRole("heading", { name: "Sports day moved" })).toBeVisible();
    await logout(page);

    await login(page, "parent@hmss.edu");
    await page.goto("/portal/messages");
    await expect(page.getByText("Sports day moved")).toBeVisible();
    await logout(page);
  });

  test("an emergency broadcast needs a reason and an explicit confirmation", async ({ page }) => {
    await login(page, "owner@hmss.edu");
    await page.goto("/portal/messages/compose");
    await page.waitForLoadState("networkidle");
    await page.getByText("Emergency broadcast", { exact: true }).click();
    await expect(page.getByText(/ignoring quiet hours/)).toBeVisible();
    await page.locator('input[name="title"]').fill("Lockdown drill");
    await page.locator('textarea[name="body"]').fill("Stay in your classroom until further notice.");
    await page.locator('input[name="reason"]').fill("Scheduled lockdown exercise");
    await page.getByLabel("Staff", { exact: true }).check();
    await page.getByRole("button", { name: "Preview audience" }).click();
    await expect(page.getByText(/would receive this/)).toBeVisible();

    const send = page.getByRole("button", { name: "Send emergency broadcast" });
    await send.click();
    await expect(page.getByRole("alert").filter({ hasText: /confirm this is an emergency/ })).toBeVisible();
    expect(await db.announcement.count({ where: { title: "Lockdown drill" } })).toBe(0);

    await page.getByLabel(/I confirm this is an emergency/).check();
    await send.click();
    await expect(page.getByText(/^Sent to \d+/)).toBeVisible();
    const a = await db.announcement.findFirstOrThrow({ where: { title: "Lockdown drill" } });
    expect(a.kind).toBe("EMERGENCY");
    expect(a.reason).toBe("Scheduled lockdown exercise");
    await logout(page);
  });

  test("a parent cannot compose or see sent announcements", async ({ page }) => {
    await login(page, "parent@hmss.edu");
    for (const path of ["/portal/messages/compose", "/portal/messages/sent"]) {
      await page.goto(path);
      await expect(page).toHaveURL(/denied=communication/);
    }
    await logout(page);
  });
});
