"use server";

import { revalidatePath } from "next/cache";
import { requireUser, canForCampus } from "@/lib/rbac";
import { applyLateFees } from "@/lib/late-fees-server";
import { formatMoney } from "@/lib/money";

export type LateFeeState = { ok?: boolean; error?: string; message?: string };

// Adds the late fee to the invoices the person previewed. The campus comes from
// the form but the permission is checked against it, and the count they saw is
// re-checked against the live list before anything is charged.
export async function applyLateFeesAction(_prev: LateFeeState, formData: FormData): Promise<LateFeeState> {
  const ctx = await requireUser();
  const campusId = String(formData.get("campusId") ?? "");
  const expected = Number(formData.get("expected"));
  if (!campusId || !Number.isInteger(expected) || expected < 1) return { error: "Preview the list first." };
  if (!canForCampus(ctx, "fee.bill", campusId)) return { error: "You cannot run billing for this campus." };

  const result = await applyLateFees({ tenantId: ctx.tenantId!, campusId, actorUserId: ctx.user.id, expected });
  if (!result.ok) return { error: result.error };
  revalidatePath("/portal/fees/late-fees");
  revalidatePath("/portal/fees");
  return { ok: true, message: `Late fee added to ${result.charged} invoice${result.charged === 1 ? "" : "s"} (${formatMoney(result.total)} in total).` };
}
