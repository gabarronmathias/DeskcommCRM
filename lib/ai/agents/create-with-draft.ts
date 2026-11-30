import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import type { VersionInput } from "./validation";

type AdminClient = SupabaseClient<Database>;

export type DraftVersionResult =
  | { ok: true; id: string; version_number: number }
  | { ok: false; message: string };

/**
 * Regra comum de criação de versão draft. Usada pelo editor normal e pelo
 * onboarding administrativo; toda leitura/escrita de versão fica escopada por
 * organization_id, mesmo quando o client usa service role.
 */
export async function createAgentVersionDraft(
  admin: AdminClient,
  params: { orgId: string; agentId: string; actorUserId: string; version: VersionInput },
): Promise<DraftVersionResult> {
  const { version: v } = params;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: maxRow, error: maxError } = await admin
      .from("ai_agent_versions")
      .select("version_number")
      .eq("organization_id", params.orgId)
      .eq("agent_id", params.agentId)
      .order("version_number", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (maxError) return { ok: false, message: maxError.message };

    const nextNumber = (maxRow?.version_number ?? 0) + 1;
    const { data, error } = await admin
      .from("ai_agent_versions")
      .insert({
        organization_id: params.orgId,
        agent_id: params.agentId,
        version_number: nextNumber,
        system_prompt: v.system_prompt,
        provider: v.provider,
        model: v.model,
        multimodal_input: v.multimodal_input,
        reasoning_effort: v.reasoning_effort,
        credential_id: v.credential_id,
        tool_ids: v.tool_ids,
        trigger_config: v.trigger_config ?? undefined,
        channel_session_id: v.channel_session_id,
        max_steps: v.max_steps,
        token_budget: v.token_budget,
        cost_budget_cents: v.cost_budget_cents,
        history_message_window: v.history_message_window,
        history_token_window: v.history_token_window,
        handoff_keywords: v.handoff_keywords,
        handoff_tool_enabled: v.handoff_tool_enabled,
        cases_enabled: v.cases_enabled,
        split_messages: v.split_messages,
        split_max_chars: v.split_max_chars,
        followup: v.followup,
        operator_enabled: v.operator_enabled,
        operator_model: v.operator_model,
        operator_tool_ids: v.operator_tool_ids,
        pipeline_ids: v.pipeline_ids,
        status: "draft",
        created_by: params.actorUserId,
      } as never)
      .select("id,version_number")
      .single();

    if (!error && data) return { ok: true, id: data.id, version_number: data.version_number };
    if (error?.code !== "23505") return { ok: false, message: error?.message ?? "version_insert_failed" };
  }
  return { ok: false, message: "version_number_conflict" };
}

export type CreateAgentWithDraftResult =
  | { ok: true; agentId: string; versionId: string; versionNumber: number }
  | { ok: false; stage: "agent" | "version"; message: string };

/**
 * Regra compartilhada do fluxo normal de criação de agente MCP: cria agente,
 * cria a primeira versão como draft e arquiva o agente se a versão falhar.
 */
export async function createAgentWithDraft(
  admin: AdminClient,
  params: {
    orgId: string;
    actorUserId: string;
    name: string;
    description: string | null;
    priority: number;
    version: VersionInput;
  },
): Promise<CreateAgentWithDraftResult> {
  const { version } = params;
  const { data: agent, error: agentError } = await admin
    .from("ai_agents")
    .insert({
      organization_id: params.orgId,
      name: params.name,
      description: params.description,
      model: `${version.provider}/${version.model}`,
      system_prompt: version.system_prompt,
      is_active: true,
      is_default: false,
      kind: "mcp_agent",
      priority: params.priority,
      created_by: params.actorUserId,
      } as never)
      .select("id")
    .single();
  if (agentError || !agent) {
    return { ok: false, stage: "agent", message: agentError?.message ?? "agent_insert_failed" };
  }

  const draft = await createAgentVersionDraft(admin, {
    orgId: params.orgId,
    agentId: agent.id,
    actorUserId: params.actorUserId,
    version,
  });
  if (!draft.ok) {
    await admin.from("ai_agents").update({ archived_at: new Date().toISOString() })
      .eq("id", agent.id).eq("organization_id", params.orgId);
    return { ok: false, stage: "version", message: draft.message };
  }
  return { ok: true, agentId: agent.id, versionId: draft.id, versionNumber: draft.version_number };
}

