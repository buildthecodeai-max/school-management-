import "server-only";
import { prisma } from "./db";
import { can, canAnywhere, type AuthzContext } from "./rbac";

/**
 * A form can be managed (read results, remind, close) by the person who sent it and by anyone holding the
 * permission school-wide, and only while they still hold it somewhere. Returns null otherwise, so a form from
 * another school and a form you may not manage look the same.
 */
export async function loadManageableForm(ctx: AuthzContext, formId: string) {
  if (!ctx.tenantId || !canAnywhere(ctx, "communication.forms")) return null;
  const form = await prisma.form.findFirst({ where: { id: formId, tenantId: ctx.tenantId } });
  if (!form) return null;
  if (form.createdByUserId !== ctx.user.id && !can(ctx, "communication.forms")) return null;
  return form;
}
