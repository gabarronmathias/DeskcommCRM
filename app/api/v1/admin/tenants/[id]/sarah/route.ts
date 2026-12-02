import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";
import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { createAdminClient } from "@/lib/supabase/admin";
import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { createAgentVersionDraft } from "@/lib/ai/agents/create-with-draft";
import { publishAgentVersion } from "@/lib/ai/agents/publish";
import { versionCreateSchema } from "@/lib/ai/agents/validation";
import { createPool } from "@/lib/agent-engine/db/pool";
import { llmEdgeConfigFromEnv } from "@/lib/agent-engine/edge/llm/credentials";
import { testModelConnection } from "@/lib/agent-engine/edge/llm/test-model";

export const dynamic = "force-dynamic";
const uuid = z.string().uuid();
const changeSchema = z.object({ action: z.enum(["save_draft", "test", "publish", "rollback"]), provider: z.string().min(1).max(40).optional(), model: z.string().min(1).max(120).optional(), reasoning_effort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]).nullable().optional(), system_prompt: z.string().trim().min(10).max(20000).optional(), source_version_id: uuid.optional(), draft_version_id: uuid.optional(), confirm: z.literal(true) }).strict();

type Ctx = { params: Promise<{ id: string }> };
function readVersion(row: Record<string, unknown>) {
  return versionCreateSchema.parse({
    system_prompt: row.system_prompt, provider: row.provider, model: row.model, multimodal_input: row.multimodal_input ?? false,
    reasoning_effort: row.reasoning_effort ?? null, credential_id: row.credential_id ?? null,
    tool_ids: row.tool_ids ?? [], trigger_config: row.trigger_config ?? undefined,
    channel_session_id: row.channel_session_id, max_steps: row.max_steps,
    token_budget: row.token_budget, cost_budget_cents: row.cost_budget_cents,
    history_message_window: row.history_message_window, history_token_window: row.history_token_window,
    handoff_keywords: row.handoff_keywords, handoff_tool_enabled: row.handoff_tool_enabled,
    cases_enabled: row.cases_enabled, split_messages: row.split_messages, split_max_chars: row.split_max_chars,
    followup: row.followup ?? undefined, operator_enabled: row.operator_enabled,
    operator_model: row.operator_model, operator_tool_ids: row.operator_tool_ids ?? [],
    pipeline_ids: row.pipeline_ids ?? [],
  });
}

export async function GET(_req: NextRequest, { params }: Ctx) {
  const requestId = randomUUID();
  try { await requirePlatformAdmin(); } catch { return fail("forbidden", "Platform Admin required", 403, { requestId }); }
  const { id } = await params;
  if (!uuid.safeParse(id).success) return fail("invalid_id", "Invalid tenant id", 400, { requestId });
  const db = createAdminClient();
  const { data: org } = await db.from("organizations").select("id").eq("id", id).maybeSingle();
  if (!org) return fail("not_found", "Tenant not found", 404, { requestId });
  const { data: agents, error } = await db.from("ai_agents").select("id,name,published_version_id,archived_at").eq("organization_id", id).is("archived_at", null).eq("name", "Sarah").limit(1);
  if (error) return fail("internal_error", "Agent lookup failed", 500, { requestId });
  const agent = agents?.[0] ?? null;
  const versions = agent ? await db.from("ai_agent_versions").select("*").eq("organization_id", id).eq("agent_id", agent.id).order("version_number", { ascending: false }).limit(30) : { data: [], error: null };
  if (versions.error) return fail("internal_error", "Version history unavailable", 500, { requestId });
  const current = versions.data?.find((version) => version.id === agent?.published_version_id) ?? null;
  return ok({ agent, current_version: current ? { id: current.id, version_number: current.version_number, provider: current.provider, model: current.model, reasoning_effort: (current as unknown as { reasoning_effort?: string | null }).reasoning_effort ?? null, system_prompt: current.system_prompt } : null, draft_version: (versions.data ?? []).find((version) => version.status === "draft") ?? null, versions: (versions.data ?? []).map((version) => ({ id: version.id, version_number: version.version_number, status: version.status, provider: version.provider, model: version.model, reasoning_effort: (version as unknown as { reasoning_effort?: string | null }).reasoning_effort ?? null, published_at: version.published_at })) }, { requestId });
}

export async function POST(req: NextRequest, { params }: Ctx) {
  const requestId = randomUUID();
  let actor: Awaited<ReturnType<typeof requirePlatformAdmin>>;
  try { actor = await requirePlatformAdmin(); } catch { return fail("forbidden", "Platform Admin required", 403, { requestId }); }
  const { id } = await params;
  if (!uuid.safeParse(id).success) return fail("invalid_id", "Invalid tenant id", 400, { requestId });
  const parsed = changeSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail("validation_failed", "Invalid Sarah operation", 400, { requestId });
  const input = parsed.data;
  const db = createAdminClient();
  const { data: agent } = await db.from("ai_agents").select("id,published_version_id").eq("organization_id", id).eq("name", "Sarah").is("archived_at", null).maybeSingle();
  if (!agent) return fail("sarah_not_found", "Sarah is not provisioned for this tenant", 404, { requestId });
  const { data: published } = agent.published_version_id ? await db.from("ai_agent_versions").select("*").eq("organization_id", id).eq("agent_id", agent.id).eq("id", agent.published_version_id).maybeSingle() : { data: null };
  const { data: latestDraft } = await db.from("ai_agent_versions").select("*").eq("organization_id", id).eq("agent_id", agent.id).eq("status", "draft").order("version_number", { ascending: false }).limit(1).maybeSingle();
  if (input.action === "save_draft") {
    if (!published) return fail("published_version_required", "Publish a baseline version before changing its model", 409, { requestId });
    const version = readVersion(published as unknown as Record<string, unknown>);
    const changed = versionCreateSchema.parse({ ...version, provider: input.provider ?? version.provider, model: input.model ?? version.model, reasoning_effort: input.reasoning_effort === undefined ? version.reasoning_effort : input.reasoning_effort, system_prompt: input.system_prompt ?? version.system_prompt });
    const result = await createAgentVersionDraft(db, { orgId: id, agentId: agent.id, actorUserId: actor.user.id, version: changed });
    if (!result.ok) return fail("draft_failed", result.message, 500, { requestId });
    const promptChanged = changed.system_prompt !== version.system_prompt;
    await audit({ action: promptChanged ? "platform_admin.sarah_prompt_changed" : "platform_admin.sarah_model_changed", actorUserId: actor.user.id, actingAsPlatformAdmin: true, bypassedRls: true, organizationId: id, resourceType: "ai_agent_version", resourceId: result.id, requestId, metadata: { from_version_id: published.id, provider: changed.provider, model: changed.model, reasoning_effort: changed.reasoning_effort, prompt_changed: promptChanged, prompt_preserved: !promptChanged, tools_preserved: JSON.stringify(changed.tool_ids) === JSON.stringify(version.tool_ids) } });
    return ok({ draft_version_id: result.id, version_number: result.version_number, prompt_changed: promptChanged, tools_preserved: JSON.stringify(changed.tool_ids) === JSON.stringify(version.tool_ids) }, { requestId });
  }
  if (input.action === "test") {
    if (!latestDraft) return fail("draft_required", "Save a draft before testing the connection", 409, { requestId });
    const version = readVersion(latestDraft as unknown as Record<string, unknown>);
    const pool = createPool(process.env.SUPABASE_DB_URL ?? "");
    try {
      const result = await testModelConnection(pool, llmEdgeConfigFromEnv({ ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY, LLM_CACHE_TTL: process.env.LLM_CACHE_TTL }), id, {}, { provider: version.provider, model: version.model, credentialId: version.credential_id, reasoningEffort: version.reasoning_effort });
      await audit({ action: "platform_admin.sarah_model_tested", actorUserId: actor.user.id, actingAsPlatformAdmin: true, bypassedRls: true, organizationId: id, resourceType: "ai_agent_version", resourceId: latestDraft.id, requestId, metadata: { provider: result.provider, model: result.model, latency_ms: result.latencyMs, passed: true } });
      return ok({ provider: result.provider, model: result.model, latency_ms: result.latencyMs, validated: true }, { requestId });
    } catch (err) { return fail("model_test_failed", err instanceof Error ? err.message : "LLM connection failed", 422, { requestId }); }
    finally { await pool.end(); }
  }
  if (input.action === "publish") {
    if (!latestDraft) return fail("draft_required", "Save and test the draft before publishing", 409, { requestId });
    const version = readVersion(latestDraft as unknown as Record<string, unknown>);
    const pool = createPool(process.env.SUPABASE_DB_URL ?? "");
    try { await testModelConnection(pool, llmEdgeConfigFromEnv({ ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY, LLM_CACHE_TTL: process.env.LLM_CACHE_TTL }), id, {}, { provider: version.provider, model: version.model, credentialId: version.credential_id, reasoningEffort: version.reasoning_effort }); }
    catch (err) { return fail("model_test_failed", err instanceof Error ? err.message : "LLM connection failed", 422, { requestId }); }
    finally { await pool.end(); }
    const result = await publishAgentVersion(db, { orgId: id, agentId: agent.id, versionId: latestDraft.id, useInstallationKey: true });
    if (!result.ok) return fail(result.code, result.message, 422, { requestId });
    await audit({ action: "ai_agent.published", actorUserId: actor.user.id, actingAsPlatformAdmin: true, bypassedRls: true, organizationId: id, resourceType: "ai_agent_version", resourceId: result.version_id, requestId, metadata: { provider: version.provider, model: version.model, reasoning_effort: version.reasoning_effort, previous_version_id: result.previous_version_id } });
    return ok({ version_id: result.version_id, previous_version_id: result.previous_version_id, published_at: result.published_at }, { requestId });
  }
  if (!input.source_version_id) return fail("source_version_required", "Select the version to restore", 400, { requestId });
  const { data: source } = await db.from("ai_agent_versions").select("*").eq("organization_id", id).eq("agent_id", agent.id).eq("id", input.source_version_id).maybeSingle();
  if (!source) return fail("not_found", "Historical version not found in this tenant", 404, { requestId });
  const rollbackDraft = await createAgentVersionDraft(db, { orgId: id, agentId: agent.id, actorUserId: actor.user.id, version: readVersion(source as unknown as Record<string, unknown>) });
  if (!rollbackDraft.ok) return fail("rollback_draft_failed", rollbackDraft.message, 500, { requestId });
  const result = await publishAgentVersion(db, { orgId: id, agentId: agent.id, versionId: rollbackDraft.id, useInstallationKey: true });
  if (!result.ok) return fail(result.code, result.message, 422, { requestId });
  await audit({ action: "platform_admin.sarah_rollback", actorUserId: actor.user.id, actingAsPlatformAdmin: true, bypassedRls: true, organizationId: id, resourceType: "ai_agent_version", resourceId: rollbackDraft.id, requestId, metadata: { source_version_id: source.id, published_version_id: result.version_id } });
  return ok({ version_id: result.version_id, source_version_id: source.id }, { requestId });
}

