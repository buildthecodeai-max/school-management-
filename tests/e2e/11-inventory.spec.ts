/**
 * E2E: inventory driven through the screens: category, item, stock adjustment with the low-stock warning,
 * supplier, purchase order (draft, sent, received) and a requisition that a second person approves.
 */
import { test, expect, type Page } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

const NAME = "E2E Markers";

async function open(page: Page, campusId: string) {
  await page.goto(`/portal/inventory?campusId=${campusId}`);
  await page.waitForLoadState("networkidle");
}
const stockRow = (page: Page) => page.locator("tbody tr").filter({ hasText: NAME });

test.describe("Inventory", () => {
  // The demo seed's Campus Administrator has no inventory permissions (a school made through the app gets the full
  // standard role). Give it the approver permission on the disposable database so a second person can approve.
  test.beforeAll(async () => {
    const role = await db.role.findFirstOrThrow({ where: { name: "Campus Administrator" } });
    await db.role.update({ where: { id: role.id }, data: { permissions: [...new Set([...role.permissions, "inventory.requisition.approve"])] } });
  });

  test("owner stocks an item, adjusts it, orders more, and a second person approves a requisition", async ({ page }) => {
    const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
    await login(page, "owner@hmss.edu");
    await open(page, campus.id);
    await expect(page.getByRole("heading", { name: "Inventory", exact: true })).toBeVisible();

    // Category, then an item with opening stock above its reorder level.
    await page.getByPlaceholder("New category name").fill("E2E Stationery");
    await page.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText('Category "E2E Stationery" added.')).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");

    const addItem = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Add an item" }) });
    await addItem.getByLabel("Name").fill(NAME);
    await addItem.getByLabel("Category").selectOption({ label: "E2E Stationery" });
    await addItem.getByLabel("Reorder level").fill("5");
    await addItem.getByLabel("Opening stock").fill("10");
    await addItem.getByRole("button", { name: "Add item" }).click();
    await expect(stockRow(page)).toContainText("10 pcs");
    const item = await db.inventoryItem.findFirstOrThrow({ where: { name: NAME } });
    expect(item.reorderThreshold).toBe(5);

    // Adjust stock down: below the reorder level raises the warning; below zero is refused.
    const adjust = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Adjust stock" }) });
    await adjust.getByLabel("Item").selectOption({ label: NAME });
    await adjust.getByLabel(/Change/).fill("-99");
    await adjust.getByLabel("Reason").fill("Stock count");
    await adjust.getByRole("button", { name: "Record adjustment" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /./ }).first()).toBeVisible();
    await expect(stockRow(page)).toContainText("10 pcs");
    await adjust.getByLabel(/Change/).fill("-6");
    await adjust.getByRole("button", { name: "Record adjustment" }).click();
    await expect(stockRow(page)).toContainText("4 pcs");
    await expect(page.getByText(`${NAME}: 4 pcs (reorder at 5)`)).toBeVisible();

    // Supplier and a purchase order that restocks it.
    const supplier = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "Add a supplier" }) });
    await supplier.getByLabel("Name").fill("E2E Supplies Ltd");
    await supplier.getByRole("button", { name: "Add supplier" }).click();
    await expect(page.getByText('Supplier "E2E Supplies Ltd" added.')).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");
    const po = page.locator("div.card").filter({ has: page.getByRole("heading", { name: "New purchase order" }) });
    await po.getByLabel("Supplier").selectOption({ label: "E2E Supplies Ltd" });
    await po.getByLabel("Item").selectOption({ label: NAME });
    await po.getByLabel("Qty").fill("20");
    await po.getByLabel("Unit cost").fill("1.50");
    await po.getByRole("button", { name: "Create purchase order" }).click();
    await expect(page.getByText("Purchase order created.")).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");
    const order = await db.purchaseOrder.findFirstOrThrow({ where: { lines: { some: { itemId: item.id } } }, include: { lines: true } });
    expect(order.status).toBe("DRAFT");
    expect(order.totalAmount).toBe(3000); // 20 x 1.50, in cents

    const poCard = page.locator("div.card").filter({ hasText: "E2E Supplies Ltd" }).filter({ hasText: "DRAFT" });
    await poCard.getByRole("button", { name: "Mark sent" }).click();
    await expect.poll(async () => (await db.purchaseOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("SENT");
    await page.reload();
    await page.waitForLoadState("networkidle");
    page.once("dialog", (d) => d.accept());
    await page.locator("div.card").filter({ hasText: "E2E Supplies Ltd" }).filter({ hasText: "SENT" }).getByRole("button", { name: "Receive stock" }).click();
    await expect.poll(async () => (await db.purchaseOrder.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("RECEIVED");
    await page.reload();
    await expect(stockRow(page)).toContainText("24 pcs"); // 4 + 20

    // Requisition: the owner cannot approve their own, a second person does.
    await page.getByRole("link", { name: "New requisition" }).click();
    await page.waitForURL(/requisition\/new/);
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Item").selectOption({ label: `${NAME} (pcs)` });
    await page.getByLabel("Qty").fill("2");
    await page.getByRole("button", { name: "Submit for approval" }).click();
    await expect(page.getByText("Requisition submitted for approval.")).toBeVisible();
    await page.goto("/portal/approvals");
    await expect(page.getByText("Waiting for another approver.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve" })).toHaveCount(0);
    await logout(page);

    await login(page, "admin@hmss.edu");
    await page.goto("/portal/approvals");
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Approve" }).first().click();
    await expect(page.getByText(/Recently decided/)).toBeVisible();
    await logout(page);

    await login(page, "owner@hmss.edu");
    await open(page, campus.id);
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Issue stock" }).click();
    await expect(stockRow(page)).toContainText("22 pcs");
    const ledger = await db.stockLedgerEntry.aggregate({ where: { itemId: item.id }, _sum: { qty: true } });
    expect(ledger._sum.qty).toBe(22);
    await logout(page);
  });

  test("a teacher cannot open inventory", async ({ page }) => {
    await login(page, "teacher@hmss.edu");
    await page.goto("/portal/inventory");
    await expect(page).toHaveURL(/denied=inventory/);
    await logout(page);
  });
});
