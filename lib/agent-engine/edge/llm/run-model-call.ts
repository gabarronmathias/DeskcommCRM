/**
 * SEAM ÚNICO de chamada de modelo: TODA chamada de LLM do harness passa por
 * runModelCall — agente, classificadores auxiliares e compaction usam esta MESMA
 * função (nenhum call site instancia provider).
 *
 * Por chamada: resolve a config da org no DB (BYOK em ai_provider_credentials +
 * knobs em organizations.settings->'llm'; troca de modelo/provider = UPDATE na
 * config, vale no run seguinte, sem restart) → checa o budget mensal ANTES de
 * sair byte para o provider → generateText do AI SDK → grava usage/custo em
 * llm_calls. A chave da org nunca entra em prompt, tool result ou log — ela só
 * cruza a fronteira na instância do provider.
 *
 * Shape do usage: `LanguageModelUsage` (node_modules/ai/dist/index.d.ts):
 * inputTokens/outputTokens totais + inputTokenDetails.{cacheReadTokens,
 * cacheWriteTokens}. Validado no ai@7 via scripts/smoke-llm.sh (modelo real) —
 * upgrade de major re-valida esses paths pelo mesmo gate (regra dura 16).
 */
import { createHash, randomUUID } from "node:crypto";

import { generateText, Output, stepCountIs, type ModelMessage, type StopCondition, type ToolSet } from "ai";
import type pg from "pg";
import { z } from "zod";

import { scrubMessage } from "@/lib/sentry/scrub";

import type { Logger } from "../../obs/logger";
import { decidirParaOSeam } from "./binding-do-ponto";
import { resolveOrgLlmConfig, type LlmEdgeConfig, type LlmResolveOverride } from "./credentials";
import { costCents, estimateWorstCaseCostCents } from "./pricing";
import { createDefaultRegistry, type ProviderRegistry } from "./providers";
import { buildStablePrefix, stablePrefixHash } from "./stable-prefix";
import { prepareToolResultsForStep, type PruneToolResultsKnobs } from "../../agent/prune-tool-results";
import { estimatePromptTokenComponents, type PromptTokenComponentEstimate } from "./prompt-token-estimates";

// Call sites FORA da camada importam os tipos daqui — nunca de 'ai' direto
// (o seam é a única porta). `tool` idem: é como o agente define ToolSet sem
// tocar no SDK.
export { tool } from "ai";
export type { ModelMessage, ToolSet } from "ai";
export type { LlmEdgeConfig } from "./credentials";
export { llmEdgeConfigFromEnv, LlmNotConfiguredError } from "./credentials";

/** Teto mensal da org esgotado — runs recusados ANTES do provider (zero tokens). */
export class LlmBudgetExceededError extends Error {
  override readonly name = "llm_budget_exceeded";
  constructor() {
    super(
      "orçamento mensal de LLM da org esgotado — chamada recusada; ajuste o teto ou aguarde a virada do mês (agent_inbox_items kind=budget_exceeded)",
    );
  }
}

/** Recognizes the budget guard through SDK/job wrappers without matching text. */
export function isLlmBudgetExceededError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && !visited.has(current); depth += 1) {
    visited.add(current);
    if (
      current instanceof LlmBudgetExceededError ||
      (typeof current === "object" && current !== null &&
        ("name" in current && (current as { name?: unknown }).name === "llm_budget_exceeded" ||
         "errorCode" in current && (current as { errorCode?: unknown }).errorCode === "llm_budget_exceeded"))
    ) return true;
    current = typeof current === "object" && current !== null && "cause" in current
      ? (current as { cause?: unknown }).cause
      : null;
  }
  return false;
}

/** Provider da config sem entrada no registry — erro de config, nunca fallback. */
export class LlmProviderUnknownError extends Error {
  override readonly name = "llm_provider_unknown";
  constructor(provider: string) {
    super(`provider LLM desconhecido na config da org: ${provider}`);
  }
}

/** Modelo pedido fora de enabled_models da org. */
export class LlmModelNotEnabledError extends Error {
  override readonly name = "llm_model_not_enabled";
  constructor(model: string) {
    super(`modelo não habilitado para a org (enabled_models): ${model}`);
  }
}

// Whitelist de params da org (jsonb livre no DB → só o que o seam entende passa).
const paramsSchema = z
  .object({
    temperature: z.number().optional(),
    topP: z.number().optional(),
    topK: z.number().int().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
  })
  .passthrough();

export interface RunModelCallInput {
  tenantId: string;
  conversationId?: string | null;
  agentVersionId?: string | null;
  leadId?: string | null;
  jobId?: string | null;
  variantId?: string | null;
  /** atribuição de custo: 'agent_turn' (default) | 'classifier' | 'compaction' | 'connection_test' */
  purpose?: string;
  system?: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  /**
   * Override do modelo default da org — é como classificador/compaction usam um
   * modelo pequeno pela MESMA camada. Sujeito a enabled_models quando a lista
   * não é vazia. NUNCA um id hardcoded: o valor vem de config de quem chama.
   */
  model?: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;
  /**
   * Teto do loop de tool-calls do generateText (vira stopWhen: stepCountIs). Sem
   * ele o SDK para no 1º step (default stepCountIs(1)) — tools executam mas o
   * modelo não vê o resultado. Quem chama passa o knob (ex.: AGENT_MAX_STEPS do
   * agente), nunca constante.
   */
  maxSteps?: number;
  /** Podar resultados grandes de ferramentas antigas enquanto o loop ainda está rodando. */
  toolResultPruning?: PruneToolResultsKnobs;
  /** Opt-in do harness: grava estimativas por componente, nunca o conteúdo do prompt. */
  measurePromptTokenComponents?: boolean;
  /**
   * Override de provider/credencial vindo da versão PUBLICADA do agente (Fase
   * 2B) — resolvido no seam, nunca no call site. Sem ele, config da org.
   */
  llmOverride?: LlmResolveOverride;
  /** Structured output stays on the shared provider/credential/cache/usage seam. */
  outputSchema?: z.ZodTypeAny;
  /** Stop only after one of these tools has returned `{ ok: true }`. */
  stopAfterSuccessfulTools?: readonly string[];
}

export interface RunModelCallDeps {
  registry?: ProviderRegistry;
  log?: Logger;
}

const BUDGETED_MAX_OUTPUT_TOKENS = 4096;
const BUDGET_RESERVATION_SAFETY_FACTOR = 1.5;

async function hasActiveBudgetEnforcement(db: pg.Pool, organizationId: string): Promise<boolean> {
  try {
    const { rows } = await db.query<{ enforcement_enabled: boolean }>(
      `select enforcement_enabled from ai_budgets where organization_id = $1 limit 1`,
      [organizationId],
    );
    return rows[0]?.enforcement_enabled === true;
  } catch {
    // Fail closed: this is an enforcement lookup, not an optional analytics read.
    throw new LlmBudgetExceededError();
  }
}

async function settleBudgetReservation(
  db: pg.Pool,
  organizationId: string,
  runId: string | null,
  operation: "finish_ai_budget_call" | "retain_ai_budget_call",
): Promise<void> {
  if (runId === null) return;
  await db.query(`select public.${operation}($1::uuid, $2::uuid)`, [organizationId, runId]);
}

function stopAfterSuccessfulTool(toolNames: readonly string[]): StopCondition<ToolSet> {
  return ({ steps }) => {
    const lastStep = steps.at(-1);
    return lastStep?.toolResults.some((result) => {
      if (!toolNames.includes(result.toolName)) return false;
      return typeof result.output === "object" && result.output !== null &&
        "ok" in result.output && result.output.ok === true;
    }) ?? false;
  };
}

function instrumentTools(
  tools: ToolSet | undefined,
  log: Logger | undefined,
  fields: { tenant_id: string; conversation_id: string | null; correlation_id: string | null },
): ToolSet | undefined {
  if (tools === undefined || log === undefined) return tools;
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => {
      const execute = definition.execute;
      if (typeof execute !== "function") return [name, definition];
      return [name, {
        ...definition,
        execute: async (...args: Parameters<typeof execute>) => {
          const startedAt = Date.now();
          log.info("sarah latency: tool started", { ...fields, tool: name });
          try { return await execute(...args); }
          finally {
            log.info("sarah latency: tool completed", {
              ...fields, tool: name, tool_duration_ms: Date.now() - startedAt,
            });
          }
        },
      }];
    }),
  ) as ToolSet;
}

/**
 * Budget é enforcement do harness: agregado mensal de llm_calls × teto da org
 * (organizations.settings.llm.monthly_budget_cents), checado antes de QUALQUER
 * byte ao provider. Estouro → agent_inbox_items (1 por episódio: enquanto houver
 * item 'budget_exceeded' aberto, recusas novas não duplicam o alerta) + erro
 * tipado. ponytail: o insert-if-not-exists é um único statement; duas recusas
 * exatamente simultâneas podem duplicar o alerta — inócuo.
 */
async function assertBudget(
  db: pg.Pool,
  organizationId: string,
  budgetCents: number | null,
): Promise<void> {
  if (budgetCents === null) {
    return;
  }
  const { rows } = await db.query<{ spent: number }>(
    `select coalesce(sum(cost_cents), 0)::float8 as spent
     from llm_calls
     where organization_id = $1 and created_at >= date_trunc('month', now())`,
    [organizationId],
  );
  const spent = rows[0]?.spent ?? 0;
  if (spent < budgetCents) {
    return;
  }
  await db.query(
    `insert into agent_inbox_items (organization_id, kind, severity, title, body)
     select $1, 'budget_exceeded', 'critical',
            'Orçamento mensal de LLM esgotado — agente pausado para esta org',
            'gasto do mês atingiu o teto configurado em organizations.settings.llm.monthly_budget_cents; aumente o teto ou aguarde a virada do mês'
     where not exists (
       select 1 from agent_inbox_items
       where organization_id = $1 and kind = 'budget_exceeded' and status = 'open'
     )`,
    [organizationId],
  );
  throw new LlmBudgetExceededError();
}

/**
 * Chave do OpenCode Zen lida do Supabase Vault — modelo com prefixo
 * `opencode/` usa ESTA chave, nunca a BYOK/chave de plataforma do provider.
 * O valor existe só em memória, no instante da chamada: não loga, não grava
 * em llm_calls, não entra em mensagem de erro nem em metadata.
 */
async function lerChaveOpenCodeZenDoVault(db: pg.Pool): Promise<string> {
  const { rows } = await db.query<{ decrypted_secret: string }>(
    `select decrypted_secret
     from vault.decrypted_secrets
     where name = $1
     limit 1`,
    ["OPENCODE_ZEN_API_KEY"],
  );
  const segredo = rows[0]?.decrypted_secret;
  if (typeof segredo !== "string" || segredo === "") {
    throw new Error("OPENCODE_ZEN_API_KEY ausente no Vault");
  }
  return segredo;
}

export async function runModelCall(
  db: pg.Pool,
  cfg: LlmEdgeConfig,
  input: RunModelCallInput,
  deps: RunModelCallDeps = {},
) {
  const registry = deps.registry ?? createDefaultRegistry();
  const purpose = input.purpose ?? "agent_turn";

  // A config da org é lida ANTES da decisão porque o resolvedor precisa dela
  // como último degrau da precedência (o padrão, quando ninguém mais opinou).
  const padrao = await resolveOrgLlmConfig(db, cfg, input.tenantId, input.llmOverride);

  // O painel de provedores entra AQUI, e é o que faz `purpose` deixar de ser
  // só um rótulo de custo e virar decisão. Sem binding configurado, `decisao`
  // reproduz exatamente o comportamento anterior — a origem volta como
  // 'variavel_de_ambiente' ou 'padrao_da_organizacao'.
  const decisao = await decidirParaOSeam(
    db,
    {
      organizationId: input.tenantId,
      purpose,
      modeloDoCallSite: input.model,
      overrideDoAgente:
        input.llmOverride === undefined
          ? null
          : {
              provider: input.llmOverride.provider ?? padrao.provider,
              credentialId: input.llmOverride.credentialId ?? null,
              model: input.model,
            },
      padraoDaOrganizacao: { provider: padrao.provider, defaultModel: padrao.defaultModel },
    },
    deps.log ? { log: deps.log } : {},
  );

  // Só re-resolve a credencial quando o painel apontou para OUTRA que não a já
  // carregada — decifrar duas vezes a mesma chave é custo puro no caminho
  // quente, e cada decifragem é mais um instante com plaintext em memória.
  const publishedAgentCall = input.agentVersionId != null;
  const precisaOutraCredencial =
    !publishedAgentCall &&
    decisao.origem === "binding" &&
    (decisao.provider !== padrao.provider || decisao.credentialId !== null);

  const config = precisaOutraCredencial
    ? await resolveOrgLlmConfig(db, cfg, input.tenantId, {
        provider: decisao.provider,
        credentialId: decisao.credentialId,
      })
    : padrao;

  const budgetEnforced = await hasActiveBudgetEnforcement(db, input.tenantId);
  if (!budgetEnforced) await assertBudget(db, input.tenantId, config.monthlyBudgetCents);

  const model = publishedAgentCall ? input.model : decisao.modelId;
  if (model === null || model === undefined) {
    throw new Error(
      "modelo LLM não definido — configure o ponto no painel de provedores, " +
        "organizations.settings.llm.default_model, ou passe input.model",
    );
  }
  if (config.enabledModels.length > 0 && !config.enabledModels.includes(model)) {
    throw new LlmModelNotEnabledError(model);
  }
  const factory = registry[config.provider];
  if (factory === undefined) {
    throw new LlmProviderUnknownError(config.provider);
  }
  const parsedParams = paramsSchema.safeParse(config.params);
  if (!parsedParams.success) {
    throw new Error(
      "params inválidos em organizations.settings.llm.params — corrija a config da org",
    );
  }
  const { temperature, topP, topK, maxOutputTokens } = parsedParams.data;
  const effectiveMaxOutputTokens = budgetEnforced
    ? Math.min(maxOutputTokens ?? BUDGETED_MAX_OUTPUT_TOKENS, BUDGETED_MAX_OUTPUT_TOKENS)
    : maxOutputTokens;

  // Disciplina de cache: o prefixo estável org-wide (system do playbook + tools
  // em ordem determinística) ganha os breakpoints AQUI, no seam — call sites
  // passam system/tools crus. Tudo por-lead vive em input.messages, DEPOIS do
  // breakpoint. TTL: knob LLM_CACHE_TTL; '1h' é a doutrina.
  const prefix = buildStablePrefix({
    system: input.system,
    tools: input.tools,
    cacheTtl: cfg.cacheTtl ?? "1h",
    provider: config.provider,
  });
  const staticPrefixHash = await stablePrefixHash({ system: input.system, tools: prefix.tools });
  const promptCacheKey = createHash("sha256")
    .update(["foodservice", input.tenantId, input.agentVersionId ?? "runtime", staticPrefixHash].join(":"), "utf8")
    .digest("hex");
  const toolFields = {
    tenant_id: input.tenantId,
    conversation_id: input.conversationId ?? null,
    correlation_id: input.jobId ?? input.conversationId ?? null,
  };
  const measuredTools = instrumentTools(prefix.tools, deps.log, toolFields);

  const startedAt = Date.now();
  let result: Awaited<ReturnType<typeof generateText>>;
  let effectiveConfig = config;
  let effectiveModel = model;
  let effectiveOrigin: string = decisao.origem;
  let activeBudgetRunId: string | null = null;

  const executar = async (
    callConfig: typeof config,
    callModel: string,
    callFactory: NonNullable<(typeof registry)[string]>,
    baseUrl?: string,
  ) => {
    const budgetRunId = budgetEnforced ? randomUUID() : null;
    activeBudgetRunId = budgetRunId;
    // Modelo OpenCode Zen: a chave é a do Vault, resolvida aqui no seam (o
    // registry só roteia pelo prefixo). A chave nunca sai deste escopo.
    const apiKey = callModel.startsWith("opencode/")
      ? await lerChaveOpenCodeZenDoVault(db)
      : callConfig.apiKey;
    deps.log?.info("sarah latency: model request started", {
      ...toolFields, provider: callConfig.provider, model: callModel, purpose,
      reasoning_effort: (callModel === "gpt-6.1-terra" || callModel === "gpt-6-luna") ? input.reasoningEffort ?? "low" : null,
    });
    const requestStartedAt = Date.now();
    let stepStartedAt = requestStartedAt;
    let currentStep = 0;
    let stepComponents: PromptTokenComponentEstimate | null = null;
    const generated = await generateText({
      model: callFactory(apiKey, callModel, baseUrl),
      system: prefix.system,
      messages: input.messages,
      tools: measuredTools,
      stopWhen: [
        ...(input.maxSteps === undefined ? [] : [stepCountIs(input.maxSteps)]),
        ...(input.stopAfterSuccessfulTools?.length
          ? [stopAfterSuccessfulTool(input.stopAfterSuccessfulTools)]
          : []),
      ],
      prepareStep: async ({ stepNumber, messages }) => {
        currentStep = stepNumber + 1;
        const nextMessages =
          stepNumber === 0 || input.toolResultPruning === undefined
            ? messages
            : prepareToolResultsForStep(messages, stepNumber, input.toolResultPruning);
        const components = (input.measurePromptTokenComponents || budgetEnforced)
          ? estimatePromptTokenComponents({
              system: prefix.system ?? "",
              tools: prefix.tools,
              messages: nextMessages,
            })
          : null;
        stepComponents = input.measurePromptTokenComponents ? components : null;
        if (budgetEnforced) {
          const estimated = components === null
            ? null
            : estimateWorstCaseCostCents(
                callModel,
                components.total_tokens_estimated,
                effectiveMaxOutputTokens ?? BUDGETED_MAX_OUTPUT_TOKENS,
              );
          const paddedEstimate = estimated === null
            ? null
            : Math.max(
                0.0001,
                Math.ceil(estimated * BUDGET_RESERVATION_SAFETY_FACTOR * 10_000) / 10_000,
              );
          let reservation: string | undefined;
          try {
            const reserved = await db.query<{ reserve_ai_budget_step: string }>(
              `select public.reserve_ai_budget_step($1::uuid, $2::uuid, $3::integer,
                       $4::numeric, $5::text, $6::text) as reserve_ai_budget_step`,
              [input.tenantId, budgetRunId, currentStep, paddedEstimate, purpose, callModel],
            );
            reservation = reserved.rows[0]?.reserve_ai_budget_step;
          } catch {
            throw new LlmBudgetExceededError();
          }
          if (reservation !== "reserved") throw new LlmBudgetExceededError();
        }
        if (stepComponents !== null) {
          deps.log?.info("llm: estimativa de tokens por componente", {
            ...toolFields,
            purpose,
            model: effectiveModel,
            model_step: currentStep,
            tokenizer: "gpt-tokenizer estimate",
            ...stepComponents,
          });
        }
        return nextMessages === messages ? undefined : { messages: nextMessages };
      },
      temperature,
      topP,
      topK,
      maxOutputTokens: effectiveMaxOutputTokens,
      ...(budgetEnforced ? { maxRetries: 0 } : {}),
      ...(input.outputSchema !== undefined
        ? { output: Output.object({ schema: input.outputSchema }) }
        : {}),
      ...(callConfig.provider === "openai" ? {
        providerOptions: {
          openai: {
            ...((callModel === "gpt-6.1-terra" || callModel === "gpt-6-luna") ? { reasoningEffort: (input.reasoningEffort ?? "low") as "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", reasoningMode: "standard" as const } : {}),
            promptCacheKey,
            promptCacheOptions: { mode: "explicit" as const, ttl: "30m" as const },
          },
        },
      } : {}),
      onStepFinish: ({ finishReason, usage: stepUsage }) => {
        const now = Date.now();
        deps.log?.info("sarah latency: model step completed", {
          ...toolFields, provider: callConfig.provider, model: callModel, purpose,
          model_step: currentStep,
          step_duration_ms: now - stepStartedAt, finish_reason: finishReason,
          input_tokens: stepUsage.inputTokens ?? 0,
          output_tokens: stepUsage.outputTokens ?? 0,
          cache_read_tokens: stepUsage.inputTokenDetails.cacheReadTokens ?? 0,
          cache_write_tokens: stepUsage.inputTokenDetails.cacheWriteTokens ?? 0,
          ...(stepComponents ?? {}),
        });
        stepStartedAt = now;
      },
    });
    deps.log?.info("sarah latency: model response complete", {
      ...toolFields, provider: callConfig.provider, model: callModel, purpose,
      openai_total_ms: callConfig.provider === "openai" ? Date.now() - requestStartedAt : null,
    });
    return generated;
  };

  try {
    // `decisao.baseUrl` só é preenchido quando o painel apontou um endpoint
    // OpenAI-compatível. Providers canônicos ignoram o terceiro argumento.
    result = await executar(config, model, factory, decisao.baseUrl ?? undefined);
  } catch (err) {
    if (budgetEnforced && activeBudgetRunId !== null) {
      await settleBudgetReservation(db, input.tenantId, activeBudgetRunId, "retain_ai_budget_call").catch((settleError) => {
        deps.log?.error("ai budget: reserva retida para proteção após falha", {
          organization_id: input.tenantId,
          error: settleError instanceof Error ? settleError.name : "unknown",
        });
      });
    }
    // ─── A LINHA QUE FALTAVA ────────────────────────────────────────────────
    //
    // Até aqui o INSERT em llm_calls vivia só DEPOIS desta chamada, sem `try`
    // em volta. Provedor recusou a chave, modelo não existe, conta sem saldo? A
    // exceção subia e NADA ficava gravado. A tabela que deveria explicar era
    // justamente a que ficava vazia no caso que precisa de explicação — e é a
    // causa direta de "o agente não responde e não aparece erro em lugar
    // nenhum".
    //
    // Grava e RELANÇA: quem chama continua decidindo o que fazer com a falha
    // (o worker reagenda, o dry-run mostra na tela). Engolir aqui trocaria uma
    // falha invisível por uma silenciosa, que é pior.
    await registrarFalha(db, {
      input,
      purpose,
      provider: config.provider,
      model,
      origem: decisao.origem,
      latencyMs: Date.now() - startedAt,
      erro: err,
    }).catch(() => {
      // O log da falha não pode causar uma segunda falha. Se o próprio INSERT
      // de erro falhar, o erro ORIGINAL é o que interessa a quem chamou.
    });
    deps.log?.error("llm: chamada falhou", {
      organization_id: input.tenantId,
      purpose,
      provider: config.provider,
      model,
      origem_da_escolha: decisao.origem,
      ...normalizarErro(err),
    });

    const falhaPrimaria = normalizarErro(err);
    const fallback = publishedAgentCall ? null : config.fallback;
    const falhaElegivel = new Set([
      "credencial_recusada",
      "modelo_inexistente",
      "limite_ou_saldo",
      "provedor_indisponivel",
    ]).has(falhaPrimaria.error_code);
    const fallbackDiferente =
      fallback !== null && (fallback.provider !== config.provider || fallback.model !== model);

    // Nunca repete uma chamada por erro de tool/negócio: ela pode ter produzido
    // efeito externo antes de falhar. O fallback é reservado a falhas do
    // provedor/modelo, quando ainda é seguro tentar a segunda rota.
    if (!fallback || !fallbackDiferente || !falhaElegivel) throw err;

    const fallbackStartedAt = Date.now();
    try {
      const fallbackConfig = await resolveOrgLlmConfig(db, cfg, input.tenantId, {
        provider: fallback.provider,
        credentialId: fallback.credentialId,
      });
      if (
        fallbackConfig.enabledModels.length > 0 &&
        !fallbackConfig.enabledModels.includes(fallback.model)
      ) {
        throw new LlmModelNotEnabledError(fallback.model);
      }
      const fallbackFactory = registry[fallbackConfig.provider];
      if (fallbackFactory === undefined) {
        throw new LlmProviderUnknownError(fallbackConfig.provider);
      }
      result = await executar(fallbackConfig, fallback.model, fallbackFactory);
      effectiveConfig = fallbackConfig;
      effectiveModel = fallback.model;
      effectiveOrigin = "fallback_da_organizacao";
      deps.log?.warn("llm: fallback da organização assumiu a chamada", {
        organization_id: input.tenantId,
        purpose,
        primary_provider: config.provider,
        primary_model: model,
        fallback_provider: fallbackConfig.provider,
        fallback_model: fallback.model,
        primary_error_code: falhaPrimaria.error_code,
      });
    } catch (fallbackErr) {
      if (budgetEnforced && activeBudgetRunId !== null) {
        await settleBudgetReservation(db, input.tenantId, activeBudgetRunId, "retain_ai_budget_call").catch((settleError) => {
          deps.log?.error("ai budget: reserva do fallback retida após falha", {
            organization_id: input.tenantId,
            error: settleError instanceof Error ? settleError.name : "unknown",
          });
        });
      }
      await registrarFalha(db, {
        input,
        purpose,
        provider: fallback.provider,
        model: fallback.model,
        origem: "fallback_da_organizacao",
        latencyMs: Date.now() - fallbackStartedAt,
        erro: fallbackErr,
      }).catch(() => {});
      deps.log?.error("llm: fallback da organização também falhou", {
        organization_id: input.tenantId,
        purpose,
        provider: fallback.provider,
        model: fallback.model,
        ...normalizarErro(fallbackErr),
      });
      throw fallbackErr;
    }
  }
  const latencyMs = Date.now() - startedAt;

  const usage = {
    inputTokens: result.usage.inputTokens ?? 0,
    outputTokens: result.usage.outputTokens ?? 0,
    cacheReadTokens: result.usage.inputTokenDetails.cacheReadTokens ?? 0,
    cacheWriteTokens: result.usage.inputTokenDetails.cacheWriteTokens ?? 0,
  };
  const cost = costCents(effectiveModel, usage);

  const insertSql = `insert into llm_calls
       (organization_id, contact_id, job_id, variant_id, purpose, provider, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cents, latency_ms,
        status, origem_da_escolha)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'ok', $14)
     returning id`;
  const insertValues = [
    input.tenantId,
    input.leadId ?? null,
    input.jobId ?? null,
    input.variantId ?? null,
    purpose,
    effectiveConfig.provider,
    effectiveModel,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    cost,
    latencyMs,
    effectiveOrigin,
  ];
  let rows: { id: string }[];
  if (budgetEnforced && activeBudgetRunId !== null) {
    const client = await db.connect();
    try {
      await client.query("begin");
      const inserted = await client.query<{ id: string }>(insertSql, insertValues);
      await client.query(
        `select public.finish_ai_budget_call($1::uuid, $2::uuid)`,
        [input.tenantId, activeBudgetRunId],
      );
      await client.query("commit");
      rows = inserted.rows;
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } else {
    const inserted = await db.query<{ id: string }>(insertSql, insertValues);
    rows = inserted.rows;
  }

  // Só métricas — nunca conteúdo de mensagem (PII) nem chave.
  deps.log?.info("llm: chamada concluída", {
    organization_id: input.tenantId,
    conversation_id: input.conversationId ?? null,
    correlation_id: input.jobId ?? input.conversationId ?? null,
    provider: effectiveConfig.provider,
    model: effectiveModel,
    purpose,
    reasoning_effort: (effectiveModel === "gpt-6.1-terra" || effectiveModel === "gpt-6-luna") ? input.reasoningEffort ?? "low" : null,
    prompt_cache_mode: effectiveConfig.provider === "openai" ? "explicit" : null,
    prompt_cache_ttl: effectiveConfig.provider === "openai" ? "30m" : null,
    cache_hit: usage.cacheReadTokens > 0,
    cached_input_percent: usage.inputTokens > 0 ? Math.round((usage.cacheReadTokens / usage.inputTokens) * 10000) / 100 : 0,
    // POR QUE este modelo, e não só QUAL: é a diferença entre um log que
    // confirma o que aconteceu e um que explica uma configuração que não
    // pegou. Vira coluna em llm_calls na frente de logs.
    origem_da_escolha: effectiveOrigin,
    ...usage,
    cost_cents: cost,
    latency_ms: latencyMs,
  });
  for (const aviso of decisao.avisos) {
    deps.log?.warn("llm: configuração do ponto tem incoerência", {
      organization_id: input.tenantId,
      purpose,
      aviso,
    });
  }

  return {
    result,
    callId: rows[0]?.id ?? null,
    provider: effectiveConfig.provider,
    model: effectiveModel,
    usage,
    costCents: cost,
    latencyMs,
    /** De onde veio a escolha — o painel lê isto para explicar cada ponto. */
    origem: effectiveOrigin,
    avisos: decisao.avisos,
  };
}

/**
 * Classifica o erro do provedor num vocabulário nosso.
 *
 * Existe porque provedores diferentes relatam o MESMO problema de formas
 * diferentes: a mesma chave inválida vira `AI_APICallError` num, `401
 * Unauthorized` noutro e `authentication_error` num terceiro. Sem normalizar, a
 * tela de execuções mostraria três textos distintos e o operador não saberia
 * que os três são a mesma conversa — "a chave está errada".
 *
 * Os baldes são escolhidos pela AÇÃO que cada um exige de quem instalou:
 * trocar a chave, escolher outro modelo, esperar/pagar, ou aguardar o provedor.
 */
/**
 * Exportada para o diagnóstico da instalação usar a MESMA régua. Sem isto,
 * "por que o funcionário não responde" teria uma classificação própria, e as
 * duas telas dariam nomes diferentes ao mesmo erro do provedor.
 */
export function normalizarErro(err: unknown): {
  error_code: string;
  error_message: string;
  http_status: number | null;
} {
  const bruto = err instanceof Error ? err.message : String(err);
  const status =
    (err as { statusCode?: number; status?: number })?.statusCode ??
    (err as { statusCode?: number; status?: number })?.status ??
    null;

  let codigo = "erro_desconhecido";
  if (
    status === 401 ||
    status === 403 ||
    /unauthor|invalid.*api.?key|authentication|incorrect api key/i.test(bruto)
  ) {
    codigo = "credencial_recusada";
  } else if (status === 404 || /model.*not.*found|does not exist/i.test(bruto)) {
    codigo = "modelo_inexistente";
  } else if (status === 429 || /rate.?limit|quota|insufficient.*credit/i.test(bruto)) {
    codigo = "limite_ou_saldo";
  } else if (
    (status !== null && status >= 500) ||
    /timeout|ECONNREFUSED|fetch failed|network/i.test(bruto)
  ) {
    codigo = "provedor_indisponivel";
  } else if (/tool|function.?call/i.test(bruto)) {
    codigo = "modelo_sem_ferramentas";
  }

  return {
    error_code: codigo,
    // Redigida E truncada. O comentário anterior dizia "sem
    // prompt/resposta/chave" e o único tratamento era o `slice` — a garantia
    // estava escrita e não existia, que é pior que não existir e ninguém
    // achar que existe.
    //
    // A mensagem crua do provedor vai para `llm_calls.error_message`, sai no
    // JSON de `GET /api/v1/ai/runs` e é renderizada na tela de Execuções para
    // qualquer `manager` da organização. Um endpoint OpenAI-compatível
    // apontado por `base_url` — caminho que o painel de provedores abre — pode
    // ecoar no corpo de erro o header de autorização ou o prompt recebido.
    error_message: redigirMensagemDoProvedor(bruto),
    http_status: typeof status === "number" ? status : null,
  };
}

/**
 * Tira da mensagem do provedor o que não pode aparecer numa tela: segredo e
 * dado do titular. Trunca DEPOIS de redigir — cortar antes deixaria meia chave
 * passar, e meia chave ainda identifica de quem ela é.
 *
 * Os padrões de chave (`sk-…`, `Bearer …`) vêm daqui e não do
 * `lib/sentry/scrub.ts` porque lá o alvo é PII de titular; os dois se somam.
 */
export function redigirMensagemDoProvedor(bruto: string): string {
  const semSegredo = bruto
    // Chaves de API dos provedores que este produto fala: `sk-ant-…`,
    // `sk-or-v1-…`, `sk-proj-…`, `sk-…`, e as do Google (`AIza…`).
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[CHAVE]")
    .replace(/AIza[A-Za-z0-9_-]{10,}/g, "[CHAVE]")
    // O header inteiro, em qualquer caixa, com ou sem `Authorization:` na
    // frente — é assim que ele costuma aparecer ecoado num corpo de erro.
    .replace(/[Bb]earer\s+[A-Za-z0-9._-]{8,}/g, "Bearer [CHAVE]")
    .replace(/(x-api-key|api[-_]?key|authorization)\s*[:=]\s*\S+/gi, "$1: [CHAVE]");
  return scrubMessage(semSegredo).slice(0, 500);
}

/**
 * Grava a chamada que FALHOU, na MESMA tabela do sucesso.
 *
 * Mesma tabela de propósito: a tela de execuções conta a história de um ponto em
 * ordem, e separar erros noutra tabela faria a leitura precisar de dois lugares
 * — que é exatamente como um dos dois para de ser olhado.
 *
 * Tokens ficam em zero e o custo em NULL: a chamada não consumiu nada, e `null`
 * é "não sei", nunca "de graça" — mesma doutrina da coluna `cost_cents`.
 */
async function registrarFalha(
  db: pg.Pool,
  d: {
    input: RunModelCallInput;
    purpose: string;
    provider: string;
    model: string;
    origem: string;
    latencyMs: number;
    erro: unknown;
  },
): Promise<void> {
  const { error_code, error_message, http_status } = normalizarErro(d.erro);
  await db.query(
    `insert into llm_calls
       (organization_id, contact_id, job_id, variant_id, purpose, provider, model,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cents, latency_ms,
        status, error_code, error_message, http_status, origem_da_escolha)
     values ($1, $2, $3, $4, $5, $6, $7, 0, 0, 0, 0, null, $8, 'erro', $9, $10, $11, $12)`,
    [
      d.input.tenantId,
      d.input.leadId ?? null,
      d.input.jobId ?? null,
      d.input.variantId ?? null,
      d.purpose,
      d.provider,
      d.model,
      d.latencyMs,
      error_code,
      error_message,
      http_status,
      d.origem,
    ],
  );
}

