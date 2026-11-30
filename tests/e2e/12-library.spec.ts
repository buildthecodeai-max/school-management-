/**
 * E2E: the library driven through the screens: category, book with a copy, issue, a second issue refused,
 * a reservation, renewal, and an overdue return that raises a fine which is then paid.
 */
import { test, expect } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

const TITLE = "E2E Novel";

test.describe("Library", () => {
  test("owner catalogues a book, lends it, reserves it, and settles a late fine", async ({ page }) => {
    const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
    await login(page, "owner@hmss.edu");
    await page.goto(`/portal/library?campusId=${campus.id}`);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();

    // Category, then a book with one copy.
    await page.getByPlaceholder("e.g. Fiction").fill("E2E Fiction");
    await page.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText('Category "E2E Fiction" added.')).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");

    const add = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Add a book" }) });
    await add.getByLabel("Title").fill(TITLE);
    await add.getByLabel("Author").fill("A. Writer");
    await add.getByLabel("Category").selectOption({ label: "E2E Fiction" });
    await add.getByLabel("Copies").fill("1");
    await add.getByRole("button", { name: "Add book" }).click();
    await expect(page.getByText(`"${TITLE}" added with 1 copy.`)).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");
    const book = await db.libraryItem.findFirstOrThrow({ where: { title: TITLE }, include: { copies: true } });
    expect(book.copies).toHaveLength(1);
    const barcode = book.copies[0].barcode;
    await expect(page.locator("tbody tr").filter({ hasText: TITLE })).toContainText(barcode);
    await expect(page.locator("tbody tr").filter({ hasText: TITLE })).toContainText("1/1");

    // Issue to the parent's account; the copy is then out and a second issue is refused.
    const issue = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Issue a book" }) });
    await issue.getByLabel("Copy barcode").fill(barcode);
    await issue.getByLabel("Borrower email").fill("parent@hmss.edu");
    await issue.getByRole("button", { name: "Issue" }).click();
    await expect(page.getByText(new RegExp(`"${TITLE}" issued to parent@hmss.edu, due`))).toBeVisible();
    // The form clears after a success, so fill it again: the copy is no longer available.
    await issue.getByLabel("Copy barcode").fill(barcode);
    await issue.getByLabel("Borrower email").fill("owner@hmss.edu");
    await issue.getByRole("button", { name: "Issue" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /This copy is not available/ })).toBeVisible();
    expect(await db.libraryCirculation.count({ where: { copyId: book.copies[0].id, type: "ISSUE", returnedAt: null } })).toBe(1);
    await issue.getByLabel("Borrower email").fill("nobody@nowhere.test");
    await issue.getByRole("button", { name: "Issue" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /No user with that email/ })).toBeVisible();

    // The copy is out, so someone else can reserve it, and renewal works on a loan that is not overdue.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.locator("tbody tr").filter({ hasText: TITLE }).first()).toContainText("0/1");
    await page.locator("tbody tr").filter({ hasText: TITLE }).first().getByRole("button", { name: "Reserve" }).click();
    await expect(page.getByText("Reserved by you")).toBeVisible(); // the button turns into this badge
    await expect(page.getByTestId("toast")).toContainText("Reserved. You are notified"); // and the confirmation outlives it
    expect(await db.libraryReservation.count({ where: { itemId: book.id, cancelledAt: null, fulfilledAt: null } })).toBe(1);
    await page.reload();
    await page.waitForLoadState("networkidle");
    // Someone is waiting for this title, so the loan cannot be renewed until the reservation is gone.
    const loanRow = page.getByRole("row").filter({ hasText: TITLE }).filter({ hasText: "On loan" });
    await loanRow.getByRole("button", { name: "Renew" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /Someone is waiting for this title/ })).toBeVisible();
    await page.getByRole("listitem").filter({ hasText: TITLE }).getByRole("button", { name: "Cancel" }).click();
    await expect.poll(() => db.libraryReservation.count({ where: { itemId: book.id, cancelledAt: null, fulfilledAt: null } })).toBe(0);
    await page.reload();
    await page.waitForLoadState("networkidle");
    await loanRow.getByRole("button", { name: "Renew" }).click();
    await expect(page.getByText(/^Renewed until/)).toBeVisible();
    const loan = await db.libraryCirculation.findFirstOrThrow({ where: { copyId: book.copies[0].id, returnedAt: null } });
    expect((await db.libraryCirculation.findUniqueOrThrow({ where: { id: loan.id } })).renewCount).toBe(1);

    // Make the loan ten days overdue on the disposable database, return it, and a fine is raised.
    await db.libraryCirculation.update({ where: { id: loan.id }, data: { dueDate: new Date(Date.now() - 10 * 86_400_000) } });
    await page.reload();
    await page.waitForLoadState("networkidle");
    const ret = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Return a book" }) });
    await ret.getByLabel("Copy barcode").fill(barcode);
    await ret.getByRole("button", { name: "Return" }).click();
    await expect(page.getByText(/^Returned\. Late fine .* applied\./)).toBeVisible();
    const returned = await db.libraryCirculation.findUniqueOrThrow({ where: { id: loan.id } });
    expect(returned.returnedAt).not.toBeNull();
    expect(returned.fineAmount).toBeGreaterThan(0);
    expect(returned.finePaid).toBe(false);

    // Returning again is refused; the fine shows up and can be marked paid.
    await ret.getByLabel("Copy barcode").fill(barcode);
    await ret.getByRole("button", { name: "Return" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /not on loan|already returned/i })).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: /Unpaid fines \(1\)/ })).toBeVisible();
    await page.getByRole("button", { name: "Mark paid" }).click();
    await expect.poll(async () => (await db.libraryCirculation.findUniqueOrThrow({ where: { id: loan.id } })).finePaid).toBe(true);
    await logout(page);
  });

  test("a parent cannot open library management", async ({ page }) => {
    await login(page, "parent@hmss.edu");
    await page.goto("/portal/library");
    await expect(page).toHaveURL(/denied=library/);
    await logout(page);
  });
});
