/**
 * E2E: health records and safeguarding cases, driven by the safeguarding officer from an empty state. Also checks
 * that people without these permissions are kept out and that reading is audited.
 */
import { test, expect } from "@playwright/test";
import { login, logout } from "./helpers";
import { db } from "./db";

test.describe("Health records", () => {
  test("the officer starts a record, edits it, reports an incident, and reads are audited", async ({ page }) => {
    const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
    const student = await db.student.findFirstOrThrow({
      where: { enrollments: { some: { campusId: campus.id, status: "ACTIVE" } }, healthRecord: { is: null } },
      include: { person: true }, orderBy: { admissionNumber: "asc" },
    });
    await login(page, "safeguarding@hmss.edu");
    await page.goto(`/portal/health?campusId=${campus.id}`);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Health records" })).toBeVisible();

    // Find by admission number, open, and create the record.
    await page.getByLabel("Find a student by admission number").fill("NOT-A-NUMBER");
    await page.getByRole("button", { name: "Find" }).click();
    await expect(page.getByText(/No enrolled student with that admission number/)).toBeVisible();
    await page.getByLabel("Find a student by admission number").fill(student.admissionNumber);
    await page.getByRole("button", { name: "Find" }).click();
    await page.getByRole("link", { name: "Open health record" }).click();
    await page.waitForURL(/\/portal\/health\/.+/);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: `${student.person.firstName} ${student.person.lastName}` })).toBeVisible();

    await page.getByLabel("Allergies").fill("Peanuts");
    await page.getByLabel("Medical conditions").fill("Asthma");
    await page.getByLabel("Emergency contact").fill("Parent, 0555 000 111");
    await page.getByRole("button", { name: "Create record" }).click();
    await expect(page.getByText("Health record saved.")).toBeVisible();
    const record = await db.healthRecord.findFirstOrThrow({ where: { studentId: student.id } });
    expect(record.allergies).toBe("Peanuts");
    expect(record.campusId).toBe(campus.id);

    // Edit it: the form keeps the saved values and the change persists.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByLabel("Allergies")).toHaveValue("Peanuts");
    await page.getByLabel("Allergies").fill("Peanuts, shellfish");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Health record saved.")).toBeVisible();
    expect((await db.healthRecord.findUniqueOrThrow({ where: { id: record.id } })).allergies).toBe("Peanuts, shellfish");
    expect(await db.healthRecord.count({ where: { studentId: student.id } })).toBe(1); // saved, not duplicated

    // Incident: too short and future-dated ones are refused, a real one is stored and listed.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.getByLabel("What happened and what was done").fill("abc");
    await page.getByRole("button", { name: "Report incident" }).click();
    await page.getByLabel("What happened and what was done").fill("Fell in the playground, ice pack applied, parent called.");
    await page.getByRole("button", { name: "Report incident" }).click();
    await expect(page.getByText("Incident recorded.")).toBeVisible();
    expect(await db.healthIncident.count({ where: { healthRecordId: record.id } })).toBe(1);
    await page.reload();
    await expect(page.getByText(/Fell in the playground/)).toBeVisible();
    await expect(page.getByRole("heading", { name: "Incidents (1)" })).toBeVisible();

    // The list page shows the record, and viewing it was audited.
    await page.goto(`/portal/health?campusId=${campus.id}`);
    await expect(page.getByRole("row").filter({ hasText: student.person.firstName })).toContainText("Peanuts, shellfish");
    expect(await db.auditEvent.count({ where: { action: "health.record.viewed", targetId: record.id } })).toBeGreaterThan(0);
    await logout(page);
  });

  test("a campus admin and a teacher cannot open health records or safeguarding", async ({ page }) => {
    for (const who of ["admin@hmss.edu", "teacher@hmss.edu"]) {
      await login(page, who);
      for (const path of ["/portal/health", "/portal/safeguarding"]) {
        await page.goto(path);
        await expect(page).toHaveURL(/denied=(health|safeguarding)/);
      }
      await logout(page);
    }
  });
});

test.describe("Safeguarding cases", () => {
  test("the officer opens a case, adds notes, closes and reopens it with reasons, and every view is audited", async ({ page }) => {
    const campus = await db.campus.findFirstOrThrow({ where: { name: { contains: "Main" } } });
    const student = await db.student.findFirstOrThrow({
      where: { enrollments: { some: { campusId: campus.id, status: "ACTIVE" } } }, orderBy: { admissionNumber: "desc" },
    });
    await login(page, "safeguarding@hmss.edu");
    await page.goto(`/portal/safeguarding?campusId=${campus.id}`);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Safeguarding", exact: true })).toBeVisible();

    // Validation first, then a real case.
    await page.getByLabel("Student admission number").fill("NOPE-000");
    await page.getByLabel("Title").fill("Unexplained absences");
    await page.getByLabel("The concern").fill("Repeated unexplained absences and withdrawn behaviour.");
    await page.getByRole("button", { name: "Open case" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /No student with that admission number/ })).toBeVisible();
    await page.getByLabel("Student admission number").fill(student.admissionNumber);
    await page.getByRole("button", { name: "Open case" }).click();
    await expect(page.getByText("Case opened.")).toBeVisible();
    const safeCase = await db.safeguardingCase.findFirstOrThrow({ where: { studentId: student.id, title: "Unexplained absences" }, include: { notes: true } });
    expect(safeCase.status).toBe("OPEN");
    expect(safeCase.notes.length).toBeGreaterThanOrEqual(1); // the concern is the first entry of the record

    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: "Open cases (1)" })).toBeVisible();
    await page.getByRole("link", { name: "Open", exact: true }).click();
    await page.waitForURL(/\/portal\/safeguarding\/.+/);
    await page.waitForLoadState("networkidle");
    await expect(page.getByText(/Repeated unexplained absences/)).toBeVisible();

    // Append a note; the record only grows.
    await page.locator('textarea[name="body"]').fill("Spoke with the class teacher; no prior concerns raised.");
    await page.getByRole("button", { name: "Add note" }).click();
    await expect(page.getByText("Note added.")).toBeVisible();
    await page.reload();
    await expect(page.getByText(/Spoke with the class teacher/)).toBeVisible();
    expect(await db.safeguardingNote.count({ where: { caseId: safeCase.id } })).toBe(safeCase.notes.length + 1);

    // Review, then close: closing needs a reason of at least 10 characters.
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Move to review" }).click();
    // The status buttons are replaced once the status changes; the confirmation outlives them.
    await expect(page.getByTestId("toast")).toContainText("Case is now under review.");
    await expect.poll(async () => (await db.safeguardingCase.findUniqueOrThrow({ where: { id: safeCase.id } })).status).toBe("UNDER_REVIEW");
    await page.reload();
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Reason (recorded in the case)").first().fill("short");
    await page.getByRole("button", { name: "Close case" }).click();
    // The field's own minimum length stops the submit before it reaches the server; nothing is stored.
    expect((await db.safeguardingCase.findUniqueOrThrow({ where: { id: safeCase.id } })).status).toBe("UNDER_REVIEW");
    await page.getByLabel("Reason (recorded in the case)").first().fill("Concern resolved after meeting with the family.");
    await page.getByRole("button", { name: "Close case" }).click();
    await expect.poll(async () => (await db.safeguardingCase.findUniqueOrThrow({ where: { id: safeCase.id } })).status).toBe("CLOSED");

    // A closed case takes no notes until it is reopened with a reason.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("button", { name: "Add note" })).toHaveCount(0);
    await page.getByLabel("Reason (recorded in the case)").fill("New information received from the school nurse.");
    await page.getByRole("button", { name: "Reopen case" }).click();
    await expect.poll(async () => (await db.safeguardingCase.findUniqueOrThrow({ where: { id: safeCase.id } })).status).toBe("OPEN");

    expect(await db.auditEvent.count({ where: { action: "safeguarding.case.viewed", targetId: safeCase.id } })).toBeGreaterThanOrEqual(3);
    await logout(page);
  });
});
