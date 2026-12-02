"use client";

import { ActionForm } from "@/components/ActionForm";
import { postBillingRun } from "../actions";

// Posting is tied to the preview the user just read: the student count goes with
// it, and the server refuses if the list has changed in the meantime.
export function PostBillingForm({ structureId, period, due, expected }: { structureId: string; period: string; due: string; expected: number }) {
  return (
    <ActionForm
      action={postBillingRun}
      submit={`Post ${expected} student${expected === 1 ? "" : "s"}' invoices`}
      pendingLabel="Posting…"
      confirmText={`Post invoices for ${expected} student${expected === 1 ? "" : "s"}? This cannot be undone from here.`}
    >
      <input type="hidden" name="feeStructureId" value={structureId} />
      <input type="hidden" name="periodLabel" value={period} />
      <input type="hidden" name="dueDate" value={due} />
      <input type="hidden" name="expected" value={expected} />
    </ActionForm>
  );
}
