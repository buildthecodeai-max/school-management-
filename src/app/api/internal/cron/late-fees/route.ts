// FEE: nightly late-fee job. Only campuses that opted in (Settings → Fees →
// "Add late fees automatically" = 1) are touched; everyone else uses the manual
// preview screen. Safe to run repeatedly: each invoice is charged at most once.

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { checkCronAuth } from "@/lib/cron-auth";
import { applyLateFees, autoLateFeesEnabled } from "@/lib/late-fees-server";

export async function GET(req: NextRequest) {
  const denied = checkCronAuth(req.headers.get("authorization"));
  if (denied) return denied;

  const campuses = await prisma.campus.findMany({
    where: { status: "ACTIVE", tenant: { status: "ACTIVE" } },
    select: { id: true, tenantId: true },
  });

  let invoices = 0;
  let campusesRun = 0;
  const failures: string[] = [];
  for (const c of campuses) {
    try {
      if (!(await autoLateFeesEnabled(c.tenantId, c.id))) continue;
      const r = await applyLateFees({ tenantId: c.tenantId, campusId: c.id, actorUserId: null });
      campusesRun++;
      if (r.ok) invoices += r.charged;
    } catch (e) {
      failures.push(`${c.id}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
  return NextResponse.json({ ok: failures.length === 0, campuses: campusesRun, invoices, failures });
}
