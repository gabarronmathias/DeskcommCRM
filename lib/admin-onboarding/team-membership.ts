import type { createAdminClient } from "@/lib/supabase/admin";

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * Verifica a membership aceita do operador dentro da organização.
 * Um Admin ativo também pode responder pelo handoff; a role configurada no
 * convite continua sendo agent/manager, mas a membership promovida não deixa
 * de ser operacionalmente elegível.
 */
export async function hasAcceptedTeamMembership(
  admin: AdminClient,
  organizationId: string,
  email: string,
  role: "agent" | "manager",
): Promise<"accepted" | "missing" | "error"> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return "missing";

  const { data: memberships, error } = await admin.from("user_organizations")
    .select("user_id")
    .eq("organization_id", organizationId)
    .in("role", [role, "admin"])
    .not("accepted_at", "is", null)
    .is("revoked_at", null);
  if (error) return "error";

  for (const membership of memberships ?? []) {
    const { data, error: authError } = await admin.auth.admin.getUserById(membership.user_id);
    if (authError) return "error";
    if (data.user?.email?.trim().toLowerCase() === normalizedEmail) return "accepted";
  }
  return "missing";
}
