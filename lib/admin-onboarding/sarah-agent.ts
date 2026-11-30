import type { SupabaseClient } from "@supabase/supabase-js";
import { createAgentWithDraft, createAgentVersionDraft } from "@/lib/ai/agents/create-with-draft";
import { publishAgentVersion } from "@/lib/ai/agents/publish";
import { chaveDePlataforma } from "@/lib/ai/runtime/agent";
import { versionCreateSchema } from "@/lib/ai/agents/validation";
import { operationSchema, sarahSettingsSchema } from "./schema";
import { resolveSarahProvider, type SarahProviderModel } from "./sarah-provider";

const CHOPPERIA_ID = "20e9decd-4c08-4363-a080-e088e1357ffd";
const CHOPPERIA_META_PHONE_NUMBER_ID = "1173046102563059";
const FOOD_TOOL_IDS = ["crm_search_food_products", "crm_request_human_handoff"];

type Row = Record<string, unknown>;
const record = (value: unknown): Row => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Row : {};

export type SarahAgentStatus = "not_provisioned" | "draft" | "published";

export interface SarahAgentState {
  status: SarahAgentStatus;
  agentId: string | null;
  versionId: string | null;
  versionNumber: number | null;
}

export async function readSarahAgentState(admin: SupabaseClient, organizationId: string): Promise<SarahAgentState> {
  const { data: agent, error } = await admin.from("ai_agents")
    .select("id,published_version_id")
    .eq("organization_id", organizationId).eq("name", "Sarah").is("archived_at", null)
    .maybeSingle();
  if (error) throw new Error("Não foi possível consultar o estado do agente Sarah.");
  if (!agent) return { status: "not_provisioned", agentId: null, versionId: null, versionNumber: null };

  const { data: draft, error: draftError } = await admin.from("ai_agent_versions")
    .select("id,version_number,status")
    .eq("organization_id", organizationId).eq("agent_id", agent.id).eq("status", "draft")
    .order("version_number", { ascending: false }).limit(1).maybeSingle();
  if (draftError) throw new Error("Não foi possível consultar o rascunho da Sarah.");
  if (draft) return { status: "draft", agentId: agent.id, versionId: draft.id, versionNumber: draft.version_number };

  const { data: published } = agent.published_version_id
    ? await admin.from("ai_agent_versions").select("id,version_number,status")
      .eq("organization_id", organizationId).eq("agent_id", agent.id)
      .eq("id", agent.published_version_id).maybeSingle()
    : { data: null };
  return published?.status === "published"
    ? { status: "published", agentId: agent.id, versionId: published.id, versionNumber: published.version_number }
    : { status: "not_provisioned", agentId: agent.id, versionId: null, versionNumber: null };
}

function buildFoodservicePrompt(input: {
  businessName: string;
  sarah: ReturnType<typeof sarahSettingsSchema.parse>;
  operation: ReturnType<typeof operationSchema.parse>;
  deliveryRules: unknown;
}): string {
  const payments: Record<string, string> = {
    pix: "Pix", cash: "dinheiro", credit_card: "crédito", debit_card: "débito",
  };
  return [
    `Você é ${input.sarah.name}, atendente de pedidos da ${input.businessName}. Converse em português brasileiro, com cordialidade e objetividade.`,
    "Use o catálogo Foodservice da própria empresa pela ferramenta crm_search_food_products para consultar itens, preços, disponibilidade e adicionais. Não estime nem invente produtos ou valores.",
    `Horário de atendimento: ${input.operation.opens_at}–${input.operation.closes_at}. Pedido mínimo: R$ ${(input.operation.minimum_order_cents / 100).toFixed(2)}. Preparo aproximado: ${input.operation.average_prep_minutes} minutos.`,
    `Pagamentos aceitos: ${input.operation.payment_methods.map((method) => payments[method]).join(", ")}.`,
    `Regras estruturadas de operação e entrega: ${JSON.stringify({
      delivery_enabled: input.operation.delivery_enabled,
      pickup_enabled: input.operation.pickup_enabled,
      service_areas: input.operation.service_areas,
      delivery_fee_cents: input.operation.delivery_fee_cents,
      delivery_rules: input.deliveryRules,
    })}`,
    input.sarah.greeting ? `Mensagem inicial: ${input.sarah.greeting}` : "",
    input.sarah.rules ? `Regras da casa: ${input.sarah.rules}` : "",
    input.sarah.commercial_guidance ? `Orientação comercial: ${input.sarah.commercial_guidance}` : "",
    input.sarah.priority_products ? `Produtos prioritários: ${input.sarah.priority_products}` : "",
    input.sarah.upsell_guidance ? `Venda adicional: ${input.sarah.upsell_guidance}` : "",
    input.sarah.handoff_guidance ? `Orientação para chamar uma pessoa: ${input.sarah.handoff_guidance}` : "",
    "Nunca afirme que um pedido foi confirmado ou pago. Explique que o preparo começa após a confirmação humana quando isso for necessário.",
    "Quando o cliente pedir atendente ou a confirmação do pedido depender da equipe, acione crm_request_human_handoff com motivo genérico; não escolha nem invente o nome de uma pessoa.",
  ].filter(Boolean).join("\n\n");
}

const SUPPORTED_PROVIDER_IDS = ["anthropic", "openai", "google", "openrouter", "alibaba"];

/** Cria ou atualiza somente a versão draft da Sarah, sempre no tenant informado. */
export async function provisionSarahDraft(
  admin: SupabaseClient,
  input: { organizationId: string; actorUserId: string; sarahInput: unknown },
): Promise<{ ok: true; state: SarahAgentState } | { ok: false; error: string }> {
  const parsedSarah = sarahSettingsSchema.safeParse(input.sarahInput);
  if (!parsedSarah.success) return { ok: false, error: "Confira as orientações da Sarah antes de provisionar." };
  if (parsedSarah.data.name !== "Sarah") return { ok: false, error: "O nome do agente Foodservice deve ser Sarah." };

  const { data: org, error: orgError } = await admin.from("organizations")
    .select("id,display_name,settings,onboarding_state")
    .eq("id", input.organizationId).maybeSingle();
  if (orgError || !org) return { ok: false, error: "Empresa não encontrada." };

  const settings = record(org.settings);
  const foodservice = record(settings.foodservice);
  const setup = record(record(org.onboarding_state).foodservice_setup);
  const operationParsed = operationSchema.safeParse(foodservice.operation ?? setup.operation);
  if (!operationParsed.success) return { ok: false, error: "Configure primeiro as regras estruturadas da operação Foodservice." };
  const operation = input.organizationId === CHOPPERIA_ID
    ? operationSchema.parse({
        ...operationParsed.data,
        opens_at: "11:30",
        closes_at: "23:00",
        minimum_order_cents: 0,
        average_prep_minutes: 30,
        payment_methods: ["pix", "cash", "credit_card", "debit_card"],
      })
    : operationParsed.data;

  // Antes de gravar a versão, a sessão é resolvida e confirmada por tenant,
  // provider, estado e número; nenhum channel_session_id vem do navegador.
  const { data: channels, error: channelError } = await admin.from("channel_sessions")
    .select("id,organization_id,meta_phone_number_id,status")
    .eq("organization_id", input.organizationId).eq("provider", "meta_cloud")
    .eq("status", "WORKING").is("archived_at", null).limit(2);
  if (channelError) return { ok: false, error: "Não foi possível validar a sessão Meta do tenant." };
  if ((channels ?? []).length !== 1 || channels?.[0]?.organization_id !== input.organizationId) {
    return { ok: false, error: "É necessário haver exatamente uma sessão Meta ativa vinculada a esta empresa." };
  }
  if (input.organizationId === CHOPPERIA_ID && channels[0]?.meta_phone_number_id !== CHOPPERIA_META_PHONE_NUMBER_ID) {
    return { ok: false, error: "A sessão Meta ativa não corresponde ao Phone Number ID da Chopperia." };
  }

  const { count: productCount, error: catalogError } = await admin.from("food_products")
    .select("id", { count: "exact", head: true }).eq("organization_id", input.organizationId);
  if (catalogError || !productCount) return { ok: false, error: "O catálogo Foodservice desta empresa está vazio ou indisponível." };
  if (input.organizationId === CHOPPERIA_ID && productCount !== 192) {
    return { ok: false, error: `O catálogo da Chopperia precisa conter 192 produtos; encontrados: ${productCount}.` };
  }

  const providerIds = [...new Set([
    ...SUPPORTED_PROVIDER_IDS,
    ...(typeof record(record(settings).llm).provider === "string" ? [String(record(record(settings).llm).provider)] : []),
  ])];
  const { data: credential, error: credentialError } = await admin.from("ai_provider_credentials")
    .select("id,provider").eq("organization_id", input.organizationId).in("provider", providerIds)
    .eq("is_active", true).not("validated_at", "is", null).order("created_at", { ascending: false });
  if (credentialError) return { ok: false, error: "Não foi possível validar a credencial de IA da empresa." };
  const credentialsByProvider: Record<string, string> = {};
  for (const item of credential ?? []) {
    if (!credentialsByProvider[item.provider]) credentialsByProvider[item.provider] = item.id;
  }

  const { data: models, error: modelsError } = await admin.from("ai_models")
    .select("provider,model_id,is_default_for_provider,supports_tools,input_price_per_million_cents,output_price_per_million_cents")
    .in("provider", providerIds).is("deprecated_at", null);
  if (modelsError) return { ok: false, error: "Não foi possível carregar os modelos disponíveis da empresa." };
  const resolution = resolveSarahProvider({
    settings,
    models: (models ?? []) as SarahProviderModel[],
    credentialsByProvider,
    hasPlatformKey: (provider) => chaveDePlataforma(provider) !== null,
  });
  if (!resolution.ok) {
    return resolution.reason === "credential"
      ? { ok: false, error: `Não há uma credencial validada nem uma chave de instalação para ${resolution.provider}.` }
      : { ok: false, error: "Não há modelo disponível com suporte a ferramentas para publicar a Sarah." };
  }
  const { provider, modelId, credentialId } = resolution;

  const version = versionCreateSchema.safeParse({
    system_prompt: buildFoodservicePrompt({
      businessName: org.display_name,
      sarah: parsedSarah.data,
      operation,
      deliveryRules: foodservice.delivery_rules ?? record(foodservice.operation).delivery_rules ?? setup.delivery_rules ?? null,
    }),
    provider,
    model: modelId,
    credential_id: credentialId,
    tool_ids: FOOD_TOOL_IDS,
    channel_session_id: channels[0]!.id,
    handoff_keywords: ["falar com atendente", "quero uma pessoa", "atendente humano"],
    handoff_tool_enabled: true,
  });
  if (!version.success) return { ok: false, error: "A configuração da Sarah não passou pela validação do agente." };

  if (input.organizationId === CHOPPERIA_ID) {
    const { error: settingsError } = await admin.from("organizations").update({
      settings: { ...settings, foodservice: { ...foodservice, operation } },
    }).eq("id", input.organizationId);
    if (settingsError) return { ok: false, error: "Não foi possível gravar as regras Foodservice da Chopperia." };
  }

  const current = await readSarahAgentState(admin, input.organizationId);
  let agentId = current.agentId;
  if (!agentId) {
    const created = await createAgentWithDraft(admin, {
      orgId: input.organizationId,
      actorUserId: input.actorUserId,
      name: "Sarah",
      description: "Atendimento Foodservice com catálogo nativo e encaminhamento humano.",
      priority: 0,
      version: version.data,
    });
    if (!created.ok) return { ok: false, error: "Não foi possível criar a Sarah e seu rascunho." };
    agentId = created.agentId;
  } else {
    const { data: draft, error: draftError } = await admin.from("ai_agent_versions")
      .select("id")
      .eq("organization_id", input.organizationId).eq("agent_id", agentId).eq("status", "draft")
      .order("version_number", { ascending: false }).limit(1).maybeSingle();
    if (draftError) return { ok: false, error: "Não foi possível consultar o rascunho da Sarah." };
    if (draft) {
      const { error } = await admin.from("ai_agent_versions").update({
        system_prompt: version.data.system_prompt,
        provider: version.data.provider,
        model: version.data.model,
        credential_id: version.data.credential_id,
        tool_ids: version.data.tool_ids,
        trigger_config: version.data.trigger_config,
        channel_session_id: version.data.channel_session_id,
        max_steps: version.data.max_steps,
        token_budget: version.data.token_budget,
        cost_budget_cents: version.data.cost_budget_cents,
        history_message_window: version.data.history_message_window,
        history_token_window: version.data.history_token_window,
        handoff_keywords: version.data.handoff_keywords,
        handoff_tool_enabled: version.data.handoff_tool_enabled,
        cases_enabled: version.data.cases_enabled,
        split_messages: version.data.split_messages,
        split_max_chars: version.data.split_max_chars,
        followup: version.data.followup,
        operator_enabled: version.data.operator_enabled,
        operator_model: version.data.operator_model,
        operator_tool_ids: version.data.operator_tool_ids,
      }).eq("organization_id", input.organizationId).eq("agent_id", agentId).eq("id", draft.id).eq("status", "draft");
      if (error) return { ok: false, error: "Não foi possível atualizar o rascunho da Sarah." };
    } else {
      const created = await createAgentVersionDraft(admin, {
        orgId: input.organizationId, agentId, actorUserId: input.actorUserId, version: version.data,
      });
      if (!created.ok) return { ok: false, error: "Não foi possível criar o rascunho da Sarah." };
    }
  }

  const state = await readSarahAgentState(admin, input.organizationId);
  return { ok: true, state };
}

/** Publica a versão draft somente depois de revalidar a sessão Meta no tenant. */
export async function publishSarahDraft(
  admin: SupabaseClient,
  input: { organizationId: string },
): Promise<{ ok: true; state: SarahAgentState } | { ok: false; error: string }> {
  const state = await readSarahAgentState(admin, input.organizationId);
  if (!state.agentId || !state.versionId || state.status !== "draft") {
    return { ok: false, error: "A Sarah não possui um rascunho pronto para publicar." };
  }

  const { data: version, error: versionError } = await admin.from("ai_agent_versions")
    .select("id,provider,credential_id,channel_session_id,tool_ids")
    .eq("organization_id", input.organizationId).eq("agent_id", state.agentId).eq("id", state.versionId)
    .eq("status", "draft").maybeSingle();
  if (versionError || !version) return { ok: false, error: "Não foi possível validar o rascunho da Sarah." };

  const { data: channel, error: channelError } = await admin.from("channel_sessions")
    .select("id,organization_id,meta_phone_number_id,status")
    .eq("organization_id", input.organizationId).eq("id", version.channel_session_id)
    .eq("provider", "meta_cloud").eq("status", "WORKING").is("archived_at", null).maybeSingle();
  if (channelError || !channel || channel.organization_id !== input.organizationId) {
    return { ok: false, error: "A sessão Meta do rascunho não está ativa neste tenant." };
  }
  if (input.organizationId === CHOPPERIA_ID && channel.meta_phone_number_id !== CHOPPERIA_META_PHONE_NUMBER_ID) {
    return { ok: false, error: "O rascunho não está vinculado ao Phone Number ID da Chopperia." };
  }
  const toolIds = (version.tool_ids ?? []) as string[];
  if (!toolIds.includes("crm_search_food_products") || !toolIds.includes("crm_request_human_handoff")) {
    return { ok: false, error: "O rascunho não contém as capacidades Foodservice e handoff exigidas." };
  }

  const useInstallationKey = version.credential_id === null;
  if (useInstallationKey && !chaveDePlataforma(version.provider)) {
    return { ok: false, error: `Não há uma credencial validada nem uma chave de instalação para ${version.provider}.` };
  }

  const result = await publishAgentVersion(admin, {
    orgId: input.organizationId, agentId: state.agentId, versionId: state.versionId, useInstallationKey,
  });
  if (!result.ok) return { ok: false, error: "O fluxo normal de publicação recusou a versão da Sarah." };
  return { ok: true, state: await readSarahAgentState(admin, input.organizationId) };
}

