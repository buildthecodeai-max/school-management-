/**
 * E2E: the transport module driven from an empty school, the way a new school would use it:
 * add a vehicle, create a route, add a stop, assign students up to the seat limit, record a trip.
 */
import { test, expect } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

test.describe("Transport", () => {
  test("owner sets up a vehicle and route, fills the bus, and records a trip", async ({ page }) => {
    const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
    const students = await db.student.findMany({
      where: { enrollments: { some: { campusId: campus.id, status: "ACTIVE" } }, routeAssignments: { none: {} } },
      orderBy: { admissionNumber: "asc" }, take: 3,
    });
    expect(students.length).toBe(3);
    const reg = `E2E-BUS-${Date.now().toString(36)}`.toUpperCase(); // the app stores registrations in capitals

    await login(page, "owner@hmss.edu");
    await page.goto(`/portal/transport?campusId=${campus.id}`);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Transport", exact: true })).toBeVisible();

    // Vehicle
    await page.getByLabel("Registration").fill(reg);
    await page.getByLabel("Model").fill("Coaster");
    await page.getByLabel("Seats").fill("2");
    await page.getByRole("button", { name: "Add vehicle" }).click();
    await expect(page.getByText(reg).first()).toBeVisible();
    const vehicle = await db.vehicle.findFirstOrThrow({ where: { regNumber: reg } });
    expect(vehicle.capacity).toBe(2);

    // Route on that vehicle
    await page.getByLabel("Route name").fill("North loop");
    await page.getByLabel("Vehicle").selectOption({ label: reg });
    await page.getByRole("button", { name: "Create route" }).click();
    await expect(page.getByText("2 seats free")).toBeVisible();
    const route = await db.route.findFirstOrThrow({ where: { name: "North loop", campusId: campus.id } });
    expect(route.vehicleId).toBe(vehicle.id);

    // The seeded school already has a route, so work inside the new route's card.
    const card = page.locator("div.card").filter({ has: page.getByText("North loop", { exact: true }) }).filter({ hasText: "Add stop" });

    // Stop
    await card.getByPlaceholder("Stop name").fill("Gate A");
    await card.getByRole("button", { name: "Add stop" }).click();
    await expect(card.getByText("1. Gate A")).toBeVisible();

    // Students: two fit, the third is refused because the bus is full.
    const assign = async (admissionNumber: string) => {
      await card.getByPlaceholder("Admission number").fill(admissionNumber);
      await card.getByRole("button", { name: "Assign student" }).click();
    };
    await assign(students[0].admissionNumber);
    await expect(page.getByText(/assigned to North loop/)).toBeVisible();
    await assign(students[1].admissionNumber);
    await expect(page.getByText("0 seats free")).toBeVisible();
    await assign(students[2].admissionNumber);
    await expect(page.getByRole("alert").filter({ hasText: /is full/ })).toBeVisible();
    expect(await db.routeAssignment.count({ where: { routeId: route.id } })).toBe(2);

    // A student who does not exist on this campus is refused.
    await card.getByPlaceholder("Admission number").fill("NOPE-000");
    await card.getByRole("button", { name: "Assign student" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /No actively enrolled student/ })).toBeVisible();

    // Record the trip
    await card.getByRole("link", { name: "Record trip" }).click();
    await page.waitForURL(/\/portal\/transport\/trip\?routeId=/);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: /Record trip — North loop/ })).toBeVisible();
    await page.locator("tbody select").last().selectOption("ABSENT");
    await page.getByRole("button", { name: "Record trip" }).click();
    await expect(page.getByText("Trip recorded for 2 student(s).")).toBeVisible();
    const trip = await db.tripAttendance.findFirstOrThrow({ where: { routeId: route.id } });
    expect((trip.records as { status: string }[]).map((r) => r.status).sort()).toEqual(["ABSENT", "BOARDED"]);

    // The same trip cannot be recorded twice.
    await page.getByRole("button", { name: "Record trip" }).click();
    await expect(page.getByText(/already been recorded/)).toBeVisible();
    expect(await db.tripAttendance.count({ where: { routeId: route.id } })).toBe(1);
    await logout(page);
  });

  test("a parent cannot open transport management", async ({ page }) => {
    await login(page, "parent@hmss.edu");
    await page.goto("/portal/transport");
    await expect(page).toHaveURL(/denied=transport/);
    await logout(page);
  });
});
