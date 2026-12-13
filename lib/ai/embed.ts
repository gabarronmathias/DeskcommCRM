/**
 * Embedding wrapper for the RAG pipeline.
 *
 * Routes through Vercel AI Gateway when `AI_GATEWAY_API_KEY` is set; otherwise
 * uses the OpenAI provider directly (still no `@anthropic-ai/sdk`-style imports
 * — embeddings are an OpenAI capability and the gateway proxies them).
 */

import { randomUUID } from "node:crypto";

import { createOpenAI } from "@ai-sdk/openai";
import { embed } from "ai";
import { encode } from "gpt-tokenizer";

import { env } from "@/lib/env";
import { createPool } from "@/lib/agent-engine/db/pool";
import { costCents, estimateWorstCaseCostCents } from "@/lib/agent-engine/edge/llm/pricing";
import { isBudgetEnforcementEnabled } from "@/lib/ai/budget/check";
import {
  DEFAULT_EMBEDDING_MODEL,
  gatewayConfig,
  gatewayHeaders,
  isEmbeddingProviderConfigured,
  type ModelId,
} from "@/lib/ai/gateway";

export interface EmbedOptions {
  organizationId: string;
  model?: ModelId;
}

export interface EmbedResult {
  embedding: number[];
  promptTokens: number;
  model: string;
}

let budgetPool: ReturnType<typeof createPool> | null = null;

function getBudgetPool(): ReturnType<typeof createPool> {
  if (!budgetPool) {
    const databaseUrl = process.env.SUPABASE_DB_URL;
    if (!databaseUrl) throw new Error("ai_budget_database_unavailable");
    budgetPool = createPool(databaseUrl);
  }
  return budgetPool;
}

export async function embedText(
  content: string,
  opts: EmbedOptions,
): Promise<EmbedResult> {
  if (!isEmbeddingProviderConfigured()) {
    throw new Error("embed_unavailable: no AI_GATEWAY_API_KEY or OPENAI_API_KEY configured");
  }
  const model = opts.model ?? DEFAULT_EMBEDDING_MODEL;
  const modelId = String(model);
  const enforcementEnabled = await isBudgetEnforcementEnabled(opts.organizationId);
  const pool = enforcementEnabled ? getBudgetPool() : null;
  const runId = enforcementEnabled ? randomUUID() : null;
  const estimatedInputTokens = enforcementEnabled ? encode(content).length : 0;
  let reservationCents: number | null = null;

  if (pool && runId) {
    const estimate = estimateWorstCaseCostCents(modelId, estimatedInputTokens, 0);
    if (estimate === null) throw new Error("ai_budget_unpriced_embedding_model");
    reservationCents = Math.max(0.0001, Math.ceil(estimate * 1.5 * 10_000) / 10_000);
    const reserved = await pool.query<{ reserve_ai_budget_step: string }>(
      `select public.reserve_ai_budget_step($1::uuid, $2::uuid, 1, $3::numeric,
              'embedding_generate', $4::text) as reserve_ai_budget_step`,
      [opts.organizationId, runId, reservationCents, modelId],
    );
    if (reserved.rows[0]?.reserve_ai_budget_step !== "reserved") {
      throw new Error("ai_budget_exceeded");
    }
  }
  const cfg = gatewayConfig();

  // COM gateway: a string `openai/text-embedding-3-small` é roteada por ele, que
  // lê `AI_GATEWAY_API_KEY` do process.env. Headers vão junto p/ observabilidade
  // por tenant + ZDR.
  //
  // SEM gateway: precisa ser o provider OpenAI EXPLÍCITO. Passar a string com
  // barra aqui não cai no OpenAI direto — no AI SDK, id com barra é resolvido
  // pelo gateway da Vercel mesmo sem chave, entrando no plano anônimo, cujo teto
  // devolve `GatewayRateLimitError` e derruba a busca na base de conhecimento.
  // Este arquivo prometia esse caminho no cabeçalho desde sempre e não o tinha.
  const resolvido = cfg
    ? model
    : createOpenAI({ apiKey: env.OPENAI_API_KEY }).textEmbeddingModel(
        String(model).replace(/^openai\//, ""),
      );

  const startedAt = Date.now();
  let result: Awaited<ReturnType<typeof embed>>;
  try {
    result = await embed({
      model: resolvido,
      value: content,
      headers: cfg ? gatewayHeaders({ organizationId: opts.organizationId }) : undefined,
    });
  } catch (error) {
    if (pool && runId) {
      await pool.query("select public.retain_ai_budget_call($1::uuid, $2::uuid)", [opts.organizationId, runId]).catch(() => undefined);
    }
    throw error;
  }

  // EmbedResult.embedding is `number[]` for single-value embed.
  const promptTokens =
    (result.usage as { tokens?: number; promptTokens?: number } | undefined)?.tokens ??
    (result.usage as { tokens?: number; promptTokens?: number } | undefined)?.promptTokens ??
    0;

  if (pool && runId && reservationCents !== null) {
    const actualCost = costCents(modelId, {
      inputTokens: promptTokens || estimatedInputTokens,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    const conservativeCost = Math.max(actualCost ?? 0, reservationCents / 1.5);
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into llm_calls
           (organization_id, purpose, provider, model, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, cost_cents, latency_ms, status)
         values ($1, 'embedding_generate', 'openai', $2, $3, 0, 0, 0, $4, $5, 'ok')`,
        [opts.organizationId, modelId, promptTokens || estimatedInputTokens, conservativeCost, Date.now() - startedAt],
      );
      await client.query("select public.finish_ai_budget_call($1::uuid, $2::uuid)", [opts.organizationId, runId]);
      await client.query("commit");
    } catch {
      await client.query("rollback").catch(() => undefined);
      // The provider has already been called. Convert the outstanding hold to
      // conservative consumption rather than release it after a ledger failure.
      await pool.query("select public.retain_ai_budget_call($1::uuid, $2::uuid)", [opts.organizationId, runId]).catch(() => undefined);
    } finally {
      client.release();
    }
  }

  return {
    embedding: result.embedding,
    promptTokens,
    model: modelId,
  };
}
