import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { fail, ok } from "@/lib/api/wrappers";

const uuid = z.string().uuid();
const bodySchema = z.object({ confirm: z.literal(true) }).strict();

/** Promote an active accepted tenant member to Admin through the audited SQL transaction. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; user_id: string }> }) {
  const requestId = randomUUID();
  let actor: Awaited<ReturnType<typeof requirePlatformAdmin>>;
  try { actor = await requirePlatformAdmin(); }
  catch { return fail("forbidden", "Platform Admin required", 403, { requestId }); }
  const { id, user_id } = await params;
  if (!uuid.safeParse(id).success || !uuid.safeParse(user_id).success) return fail("invalid_id", "Invalid tenant or user id", 400, { requestId });
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail("explicit_confirmation_required", "Confirm the tenant-scoped role change", 400, { requestId });

  const admin = createAdminClient();
  const { data: org } = await admin.from("organizations").select("id").eq("id", id).maybeSingle();
  if (!org) return fail("not_found", "Tenant not found", 404, { requestId });
  const { data: userData, error: userError } = await admin.auth.admin.getUserById(user_id);
  if (userError || !userData.user) return fail("not_found", "User not found", 404, { requestId });
  const session = await createClient();
  const invoke = session.rpc.bind(session) as unknown as (name: string, args: { p_organization_id: string; p_user_id: string; p_confirm: boolean }) => Promise<{ data: unknown; error: { message?: string; code?: string } | null }>;
  const { data, error } = await invoke("fn_platform_promote_tenant_admin", { p_organization_id: id, p_user_id: user_id, p_confirm: parsed.data.confirm });
  if (error) {
    const status = error.code === "42501" ? 403 : error.code === "P0002" ? 404 : 409;
    return fail(error.message ?? "role_change_failed", "Could not promote tenant member", status, { requestId });
  }
  return ok({ membership: Array.isArray(data) ? data[0] : data, actor_user_id: actor.user.id }, { requestId });
}

