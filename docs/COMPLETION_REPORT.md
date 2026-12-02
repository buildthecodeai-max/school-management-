# Completion report — 2026-11-20

Scope: take the existing Scholarum app, find what was incomplete, and make the core school
operations genuinely work through the UI, without rebuilding. The rule used throughout: a
feature counts only when an authorized user can finish the workflow from a screen, the data
persists, permissions and validation are enforced on the server, and it was verified.

This report covers the work from commit `de7986a` to `5888a52` (11 commits changing
123 files, about 7,700 lines added and 3,300 removed). Earlier phases are described in the other docs.

## How verification was done

| Check | Result |
| --- | --- |
| `npx tsc --noEmit` | clean |
| `next build` | compiles |
| Unit tests (`npm test`) | 179 passed, 28 files |
| Integration tests (real Postgres, throwaway tenants) | 228 passed, 36 files |
| Browser checks | Read-only passes over the new screens against the demo school, as the owner, campus admin and parent |
| End-to-end (Playwright) | 41 passed on a disposable database built from the migrations and seed, with its own server. Running it found two real defects in the interface (the attendance register lost its save confirmation; the emergency confirmation box reset the preview), both fixed. Specs 10–13 drive transport, inventory, library, health and safeguarding through their screens (vehicle to trip record; item to purchase order to second-person requisition approval; book to loan to reservation to late fine; health record to incident; safeguarding case to closure and reopening) and found no defects in those modules. Spec 14 drives late fees (preview, confirm, charged once); spec 15 drives a payment reversal spec 16 a credit note and a write-off, each from request to second-person approval, spec 17 recording payments (part payment from an invoice, the rest from the student page, the receipt) spec 18 a billing run (preview, confirm, post, then the same period shows as already invoiced) and spec 19 a payment plan (create, a payment fills the first instalment, cancel). Billing, payments, reversals and adjustments are driven through the screens; the remaining fees specs are page-load checks |

What "verified" does and does not mean here: every server action has integration tests that call
it as different users and check permissions, validation, persistence, audit entries and
cross-school isolation. Transport, inventory, library, health and safeguarding are also driven through the real
screens by end-to-end specs 10–13, on the disposable database. Bank-statement matching is still
proven by the integration tests only. Nothing was written to the development database.

## Completed (workflow works end to end, tested)

- **Sign-in security**: two-factor is now actually asked for at sign-in (pending session grants nothing).
- **New school setup**: provisioning gives an admin role, a one-time invite link, a trial subscription, default roles, attendance codes, a grade scale, leave types (staff and student) and competencies.
- **Academic configuration screens**: years, terms, grades, sections, subjects, rooms, grade scales, attendance codes, leave types, departments, with overlap and delete guards. Campus configuration clone with preview.
- **Approvals inbox** with maker-checker; refunds and requisitions execute on approval.
- **Fees**: assignment and discounts (bulk with preview), refunds limited to unapplied credit, payment reversal, per-payment receipts, filtered reports with CSV (collections, overdue and aging, discounts, refunds, ledger), bank-statement import with auto and manual matching, safe GL journal export.
- **Attendance**: any-date registers with rules, validated marks, amendments with reasons and history, locking, reports and CSV, student leave requests that pre-fill registers.
- **Exams**: plan creation, atomic validated marks, enforced status workflow, maker-checker approval, tie-aware ranks, printable report cards, competency ratings and conduct carried across corrections, timetable slot editor.
- **Staff**: leave requests, separation checklists. **Students**: documents with expiry, bulk promotion and section moves with preview.
- **Transport, inventory, library, health, safeguarding**: full management screens (they were view-only).
- **Family portal** for guardians and students, with privacy rules.
- **School-owner user and role management** (IAM-001): add people by one-time invite link, grant and revoke roles within the manager's own rights, disable and sign out, effective-access preview, custom roles from the permission catalog with escalation, lockout and built-in-role protections.
- **Forms, surveys and consent requests** (E.3): a builder (six question types, optional closing date), the same audience preview as announcements, anonymous surveys, one answer per child for consent, answer-once enforcement, reminders, close, results by question, per-person decisions and a CSV export. Recipients answer from Messages → Forms to complete.
- **Late fees** (FEE): Fees → Late fees previews the invoices of one campus that are unpaid after the grace period and adds the late fee once the finance officer confirms the count they saw. Amount, grace period and an automatic mode come from the campus settings; a fee of 0 switches it off. Each invoice is charged at most once (a conditional claim on `Invoice.lateFeeAppliedAt`, tested with the claim removed to prove the test fails), invoices on an active payment plan are skipped, guardians who are financially responsible are notified, and the run is audited. The automatic mode is a nightly cron endpoint that only touches campuses that opted in. The late fee is a normal invoice line on a "Late fee" fee head, so reports, balances and payments treat it like any other charge; its GL code is blank until finance sets one (the journal export shows `UNASSIGNED`), and the journal dates it with the invoice, not the day it was added.
- **Payment reversal with a second approver** (FEE-004): a reversal is now a request from the receipt; nothing changes until another person with fee-adjustment rights on that campus approves it under Approvals, which reverses the payment, reopens the invoices and audits both people. You cannot approve your own request; rejection needs a reason; one pending request per payment; an approval that would leave the student's account negative (a refund was already paid out) fails and the request stays open. A school with a single finance administrator can switch it off (Settings → Fees → "Payment reversals need a second approver" = 0), after which reversals are direct as before. While testing this I found that two approvers deciding the same request at the same moment could both execute it (a refund could be paid twice); decisions now claim the request first. A test with the claim removed fails 3 runs out of 3.
- **Recording payments** (FEE-003): `recordPayment` and `issueRefund` used to throw on bad input (an error page) and said nothing on success. Reading them against real behaviour found and fixed: two payments arriving together could both pay the same invoice balance (14,000 allocated against a 10,000 invoice in the test; the open invoices are now locked while allocating); two receipts could get the same number and one would crash (receipt numbers are now the higher of the count and the last number, and a clash is retried); a payment taken from an invoice was filed under the student's current campus instead of the invoice's, and could pay invoices of another campus; students who transferred in could not be paid for at all; an invalid method crashed. They now return messages ("Receipt …: $345.00 recorded, … applied to 2 invoices, $20.00 held as credit"), the invoice page links each payment to its receipt, and the gateway webhook uses the same code. The lock test fails 3 runs out of 3 with the lock removed; the receipt-number tests fail with the fix removed.
- **Billing run and bank reconciliation** (FEE-002, FEE-005): reading the billing run against real behaviour found and fixed: a structure with instalments could be billed again on every run (the "already invoiced" check compared the plain period label, but instalment invoices carry "… — Installment 1/3", so the second run billed every instalment student again; both the preview and the posting now recognise instalments); instalment invoices ignored tax while single invoices charged it, so the same structure billed different totals (instalments now add up to exactly the single-invoice tax, discount and total); a guardian was notified for only the first instalment student in the whole school, because every instalment notice shared one empty dedupe key; two people posting together could create duplicate invoices or crash on a number clash (posting now runs under a per-school numbering lock and re-reads who is already invoiced inside it); transferred-in students were never billed or assigned a fee; a student with two enrolment rows was invoiced twice; an inactive or expired structure could still be billed by posting directly; a bad due date or empty period crashed the page. The preview figure now comes from the same calculation as the posting, and the post button carries the number of students the user previewed: if the list changed, nothing is posted. Bank reconciliation: two people matching, setting aside or unmatching the same line could overwrite each other (each change now claims the line only if it is still in the state they saw), and reversing a receipt left its bank line matched to a receipt that no longer counts (the line now returns to unmatched with a note). Tests fail with the numbering lock removed, with the instalment check removed, and (4 runs out of 4) with the line claim removed.
- **Payment plans** (FEE): a plan could be created but then did nothing: the invoice page never showed it, instalments never recorded payments, it never completed or could be cancelled, and while "active" it excused the invoice from late fees for ever, however long the instalments went unpaid. Creating a second plan or a bad count crashed the page. Now the invoice page shows each plan with its instalments (paid, part-paid, due, overdue), progress is worked out from the invoice (payments fill instalments oldest first, the plan completes with the invoice and reopens if a payment is reversed), a plan can be cancelled, and creation reports problems as messages, locks the invoice so two plans cannot be made together, and clamps month ends (31 Jan + 1 month is 28 Feb, not 3 Mar). A plan excuses late fees only while it is kept: an instalment unpaid past the grace period brings the fee back, and cancelling ends the excuse. The lock test fails with the lock removed; the progress and late-fee tests fail with their code removed.
- **Credit notes and write-offs with a second approver** (FEE-004): both are now requests that another person with fee-adjustment rights approves under Approvals, switchable per school (`fees.adjustmentNeedsApproval`, default on). Approval re-checks the invoice: a credit larger than the balance now, or a write-off whose balance changed since it was requested (a payment arrived), fails and leaves the request open to reject. The balance check is a conditional update, so two overlapping adjustments cannot together credit more than is owed (tested with that condition removed: it fails 3 runs out of 3). These two actions had no tests and threw plain errors on bad input; they now return messages and have six integration tests and an E2E spec.
- **Plan limits and usage** (BIL-002): the billing page now reads the same counts and plan-version limits as the guards that block creation (it used to count only active enrolments and ignore plan versions), shows staff, and warns when a school is near or over a limit. `lib/entitlements.ts` had no tests; it now has six.
- **Regression guards** that fail the test run on the mistake classes that caused most of the defects below.

## Partially completed

| Area | What exists | What is missing |
| --- | --- | --- |
| Attendance | Daily registers, reports, amendments | Period / subject registers, trend charts |
| Fees | Everything above, plus late fees (see below) | Online payment, Excel export of fee reports (CSV only), a second approver is built for refunds, reversals, credit notes and write-offs |
| Report cards | Printable HTML, ratings | PDF generation, template editor, per-section bulk print |
| Exams | Workflow, schedules (not re-reviewed) | Accommodations, grade promotion decisions from results |
| Dashboards | Role-aware dashboards existed | Not reworked in this pass; new modules have no dashboard tiles |
| Student / guardian portals | Child hub, leave | Online payment, messaging with teachers, student-facing library and homework views |
| Translations | Existing screens | All new screens are English only |
| Pagination and filters | Reports and library have filters | List pages generally cap at 50–300 rows without paging |

## Not done

- Newsletters and notices (E.2), form file uploads and conditional questions, scheduled and attachment-bearing announcements, subscription upgrade flow, period usage snapshots and dunning (B.3–B.9), homeschool, native mobile, offline editions.
- Non-functional evidence: load, accessibility, restore drills, observability.
- Student photos and ID generation, emergency contact management, teacher and staff document upload.
- Seed data for the new modules (the demo school has none for transport, library, inventory, health, safeguarding).

## Defects found and fixed

Security and data isolation (the serious ones):

1. Stock adjustment, asset assignment and return trusted ids from the form: anyone with the permission on one campus could change another school's stock or assets.
2. Health records could be overwritten across schools (upsert by student id with no school check); safeguarding notes and closes could target another school's case.
3. Competency ratings trusted a campus from the form; the default-competency helper was callable by anyone with any school id.
4. Bulk promotion and section reassignment could write enrollments into another school's section; "false" for the preview flag was read as true.
5. GL journal export ignored campus scope (data leak to campus-limited users).
6. Transport trips, library issue/return and reservations, requisition lines, purchase-order lines all trusted ids and campuses from the form.
7. Marks could be saved for students outside the section; any status could be forced, including straight to Published.
8. Student documents accepted another school's student and `javascript:` links.

Correctness:

9. Two-factor was never asked for at sign-in. 10. Re-importing a bank statement doubled every line; CSV parsing broke on quoted commas. 11. Purchase orders could be received twice, doubling stock. 12. Tied students got arbitrary ranks. 13. A draft save re-opened a submitted attendance register. 14. Library issue looked up copies by internal id but asked for a barcode. 15. Money was written as "$1,234.00" inside CSV columns. 16. A "to" date overwrote the "from" date in the journal export. 17. Submitting one subject's marks submitted the whole plan.

Schema: deleting a school failed once it had trips, asset assignments, library or inventory rows (missing cascades); fixed. Test-helper campus codes occasionally collided; fixed.

## Core module status

| Module | Status | Verified by |
| --- | --- | --- |
| Academic configuration | Complete | integration tests, browser |
| Student lifecycle | Complete for registration, documents, bulk moves, transfer, merge; photos and IDs missing | integration tests |
| Fee management | Complete except the items under Partial | integration tests, browser (reports, receipts, CSV) |
| Attendance | Complete for daily registers | integration tests, browser (register, reports) |
| Exams, results, report cards | Complete for the workflow and printable cards | integration tests, browser (plan page) |
| Teacher / staff | Leave, separation, timetable, marks, registers | integration tests |
| Access management (users, roles) | Complete | integration tests (11), browser as owner and as a campus admin |
| Student & guardian portals | Child hub complete | integration tests, browser as parent |
| Library, transport, inventory, health, safeguarding | Complete management screens | integration tests and end-to-end specs 10–13 (driven through the UI) |
| HR | Staff, leave, payroll runs, recruitment, separation | integration tests |
| Finance (operational ledger), campus, notifications | Unchanged in this pass | earlier tests |

## Remaining risks

1. **Migrations**: closed on 2026-11-20 (`20261120000000_catch_up_to_schema`). A database built only from the migrations was compared with `schema.prisma` and with the development database and showed no difference. Remaining discipline: every future schema change needs a migration; `npm run db:drift` enforces it. Not tested: running `migrate deploy` against a database that already holds production data.
2. **Browser-level coverage is uneven**: the newer modules have full workflow specs, but admissions, HR, fees, finance, exams and students are mostly page-load checks.
3. **Manual pass**: do one with real data before go-live. When a save replaces the form that would have shown "saved" (a library reservation, a safeguarding status change), the confirmation now appears as a short page-level notice instead (`ToastHost`).
4. **Second approvers are on by default** for refunds, payment reversals, credit notes and write-offs, but a school can switch the last two off in Settings → Fees (for a single finance administrator). With them off, one person with fee-adjustment rights can adjust alone, with a reason and an audit entry.
5. **Real email, SMS and push delivery are still console stand-ins**, so "notified" in this report means an in-app message was created.
6. **Throwaway school**: "Test Academy" (`test-academy`) still exists in the dev database from UI testing; remove it if you do not want it.
7. **Accessibility and mobile layouts** were not audited.

## Files changed

Roughly: 68 files added, 53 modified, 2 deleted. By area (paths under `src/` unless noted):

- `app/portal/academics/config`, `app/portal/exams/*`, `app/portal/approvals`, `app/login/mfa`, `lib/provision.ts`, `lib/school-roles.ts`: configuration, workflow and sign-in work.
- `app/portal/fees/*`, `app/api/portal/fees/*`, `lib/fee-reports.ts`, `lib/bank-statement.ts`, `lib/refunds.ts`: fee work.
- `app/portal/attendance/*`, `lib/attendance*.ts`, `lib/leave.ts`: attendance and leave.
- `app/portal/{transport,inventory,library,health,safeguarding}/*`, `lib/{transport,inventory,library,restricted}.ts`: operational modules.
- `app/portal/family/*`, `lib/family.ts`, `components/PortalShell.tsx`: portals.
- `app/portal/students/*`, `app/portal/setup/*`, `app/portal/hr/*`: bulk actions, clone, separations.
- `prisma/schema.prisma`: attendance amendments, bank line constraints, renewal counter, cascades, MFA session flag.
- `tests/`: 25 integration files, 23 unit files and 5 (stale) end-to-end specs. `tests/unit/static-guards.test.ts` is the regression net.

Git: `git log --oneline de7986a..HEAD` lists every commit with its scope.
