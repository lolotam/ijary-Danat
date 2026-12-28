import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { requirePermission } from "@/fns/requirePermission";
import { USER_ROLE_BUSY } from "@/lib/userConflicts";

const schema = z.object({
  userId: z.string().uuid(),
  role: z.enum(["admin", "accountant", "collector", "readonly", "tenant"]),
});

/**
 * يسحب دوراً من مستخدم داخل الشركة الحالية عبر RPC ذرية واحدة، مع حماية
 * المالك الأساسي وتنظيف روابط المستأجر عبر قاعدة البيانات وتدقيق داخلها.
 *
 * The revoke is one `public.revoke_user_role` call on the user-scoped client
 * (`authenticated`): the RPC resolves the company from `current_company_id()`
 * and the actor from `auth.uid()`, locks the target profile `NOWAIT`, deletes
 * the role row, lets migration 359's trigger clear the renter links, and
 * writes the `user.role.revoke` audit row in the same transaction. The server
 * still gates on `users.delete` first so a refused caller is recorded and gets
 * the same refusal sentence as before.
 *
 * A `55P03` lock conflict (an ownership transfer is holding the profile row)
 * becomes `USER_ROLE_BUSY` with no automatic retry — a retry could duplicate
 * audit work and must stay a deliberate user action.
 */
export const revokeUserRole = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((data: unknown) => schema.parse(data))
  .handler(async ({ data, context }) => {
    // Errors are thrown as `Error`, never `Response`: TanStack Start returns a
    // thrown Response to the caller instead of rejecting it.
    await requirePermission(context, {
      code: "users.delete",
      attempted: "user.revoke_role",
      refusal: "You do not have permission to revoke roles.",
      entityType: "user",
      entityId: data.userId,
    });

    const { data: result, error } = await context.supabase.rpc("revoke_user_role", {
      p_user_id: data.userId,
      p_role: data.role,
    });
    if (error) {
      if (error.code === "55P03") throw new Error(USER_ROLE_BUSY);
      throw new Error(error.message);
    }

    return result;
  });
