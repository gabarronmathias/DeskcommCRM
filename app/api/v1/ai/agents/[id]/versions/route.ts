/**
 * GET  /api/v1/ai/agents/:id/versions  — list (manager+).
 * POST /api/v1/ai/agents/:id/versions  — create new draft (admin) = "Save".
 *
 * Spec 10 §4.4. Calcula próximo version_number = max(version_number)+1 com
 * unique constraint cobrindo a corrida; em caso de 23505, tenta novamente uma
 * vez.
 */
import { randomUUID } from "node:crypto";
import { type NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { versionCreateSchema } from "@/lib/ai/agents/validation";
import { lerAmbiente } from "@/lib/instalacao/ambiente";
import { createAgentVersionDraft } from "@/lib/ai/agents/create-with-draft";

export const dynamic = "force-dynamic";

const VERSION_COLUMNS =
  "id, organization_id, agent_id, version_number, system_prompt, provider, model, credential_id, tool_ids, trigger_config, channel_session_id, max_steps, token_budget, cost_budget_cents, history_message_window, history_token_window, handoff_keywords, handoff_tool_enabled, cases_enabled, split_messages, split_max_chars, followup, operator_enabled, operator_model, operator_tool_ids, status, published_at, superseded_at, created_at, created_by,pipeline_ids";

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Ctx = { params: Promise<{ id: string }> };

async function assertAgentInOrg(
  agentId: string,
  orgId: string,
): Promise<{ ok: true; kind: string } | { ok: false }> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("ai_agents")
    .select("id, kind, archived_at")
    .eq("id", agentId)
    .eq("organization_id", orgId)
    .maybeSingle();
  if (!data || data.archived_at) return { ok: false };
  return { ok: true, kind: (data as { kind: string }).kind };
}

export async function GET(_req: NextRequest, ctx: Ctx): Promise<Response> {
  const requestId = randomUUID();
  const { id } = await ctx.params;
  if (!UUID_RX.test(id)) return fail("invalid_request", "id inválido.", 400, { requestId });

  const authz = await requireRole("manager", { requestId, resource: "ai_agents" });
  if (!authz.ok) return authz.response;
  const { org: activeOrg } = authz;

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("ai_agent_versions")
    .select(VERSION_COLUMNS)
    .eq("organization_id", activeOrg.orgId)
    .eq("agent_id", id)
    .order("version_number", { ascending: false });

  if (error) return fail("internal_error", "Erro ao listar versions.", 500, { requestId });
  return ok(data ?? [], { requestId });
}

export async function POST(req: NextRequest, ctx: Ctx): Promise<Response> {
  const requestId = randomUUID();
  const { id } = await ctx.params;
  if (!UUID_RX.test(id)) return fail("invalid_request", "id inválido.", 400, { requestId });

  const authz = await requireRole("admin", { requestId, resource: "ai_agents" });
  if (!authz.ok) return authz.response;
  const { user: authUser, org: activeOrg } = authz;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return fail("invalid_request", "Body JSON inválido.", 400, { requestId });
  }

  const parsed = versionCreateSchema.safeParse(raw);
  if (!parsed.success) {
    return fail("validation_failed", "Campos inválidos.", 422, {
      requestId,
      details: parsed.error.flatten(),
    });
  }
  const v = parsed.data;

  const agentCheck = await assertAgentInOrg(id, activeOrg.orgId);
  if (!agentCheck.ok) {
    return fail("not_found", "Agent não encontrado.", 404, { requestId });
  }

  const admin = createAdminClient();

  // ⚠️ FALHA FECHADA: null usa chave da instalação; sem ela o agente ficaria
  // publicado, mas não responderia. O ambiente é validado antes de gravar.
  if (v.credential_id === null && lerAmbiente().chavesDeProvedor[v.provider] !== true) {
    return fail(
      "credential_required",
      `Esta instalação não tem chave de ${v.provider} no ambiente. Cadastre uma chave em IA › Credenciais ou escolha outra empresa de inteligência artificial.`,
      422,
      { requestId },
    );
  }

  const result = await createAgentVersionDraft(admin, {
    orgId: activeOrg.orgId,
    agentId: id,
    actorUserId: authUser.id,
    version: v,
  });
  if (!result.ok) return fail("internal_error", "Erro ao criar version.", 500, { requestId });

  const { data } = await admin.from("ai_agent_versions").select(VERSION_COLUMNS)
    .eq("organization_id", activeOrg.orgId).eq("agent_id", id).eq("id", result.id).single();
  if (!data) return fail("internal_error", "Version criada, mas não foi possível carregá-la.", 500, { requestId });

  void audit({
    action: "ai_agent.version_created",
    actorUserId: authUser.id,
    organizationId: activeOrg.orgId,
    resourceType: "ai_agent_version",
    resourceId: data.id,
    requestId,
    metadata: { agent_id: id, version_number: result.version_number },
  });
  return ok(data, { status: 201, requestId });
}
