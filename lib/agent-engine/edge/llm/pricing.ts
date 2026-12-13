/**
 * Tabela de preços versionada (usage × pricing.ts → llm_calls.cost_cents).
 * ÚNICO lugar com preço de modelo no repo.
 *
 * Fontes oficiais: OpenAI model/pricing docs e Anthropic pricing docs (2026-12).
 * OpenAI prompt-cache writes usam a tarifa de 30m configurada no seam; a coluna
 * Anthropic conserva a tarifa de escrita de 1h. Cache reads usam o preço publicado.
 *
 * Modelo fora da tabela → custo NULL (desconhecido): mais honesto que inventar 0 —
 * o budget soma coalesce(cost_cents, 0), então modelo sem preço não consome teto;
 * quem habilitar um modelo novo para uma org adiciona a linha de preço aqui.
 */

/** USD por MILHÃO de tokens; match por prefixo do id (cobre sufixo de data do vendor). */
const USD_PER_MTOK: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  // Source: ai_pricing seed (20 US cents / million embedding tokens).
  'openai/text-embedding-3-small': { input: 0.2, output: 0, cacheRead: 0, cacheWrite: 0 },
  'gpt-6-luna': { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 },
  'gpt-6.1-terra': { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 6 },
  'claude-haiku-4': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 },
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 30 },
};

/**
 * Conservative per-request reservation in fractional US cents. Budgeted calls
 * reserve uncached input at the more expensive of the normal/cache-write rates
 * plus their configured output cap; the caller applies an explicit safety
 * margin before asking the database to reserve it. Unknown models return null
 * so an enabled budget fails closed instead of treating an unpriced call as free.
 */
export function estimateWorstCaseCostCents(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const priceKey = Object.keys(USD_PER_MTOK).find((prefix) => model.startsWith(prefix));
  if (priceKey === undefined) return null;
  const price = USD_PER_MTOK[priceKey];
  if (price === undefined) return null;
  const inputRate = Math.max(price.input, price.cacheWrite);
  return ((Math.max(0, inputTokens) * inputRate + Math.max(0, outputTokens) * price.output) / 1_000_000) * 100;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * Custo em CENTS (fracionário; coluna numeric) ou null se o modelo não tem preço
 * conhecido. `inputTokens` aqui é o TOTAL do usage do SDK — a parcela cacheada é
 * descontada e cobrada pela tarifa de cache.
 */
export function costCents(model: string, usage: TokenUsage): number | null {
  const priceKey = Object.keys(USD_PER_MTOK).find((prefix) => model.startsWith(prefix));
  if (priceKey === undefined) {
    return null;
  }
  const p = USD_PER_MTOK[priceKey];
  if (p === undefined) {
    return null; // inalcançável (key veio de Object.keys); satisfaz noUncheckedIndexedAccess
  }
  const noCacheInput = Math.max(0, usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens);
  const usd =
    (noCacheInput * p.input +
      usage.cacheReadTokens * p.cacheRead +
      usage.cacheWriteTokens * p.cacheWrite +
      usage.outputTokens * p.output) /
    1_000_000;
  return usd * 100;
}
