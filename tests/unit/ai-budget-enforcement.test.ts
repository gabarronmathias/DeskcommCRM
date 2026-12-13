import { describe, expect, it } from "vitest";

import { estimateWorstCaseCostCents } from "@/lib/agent-engine/edge/llm/pricing";
import {
  isLlmBudgetExceededError,
  LlmBudgetExceededError,
  runModelCall,
} from "@/lib/agent-engine/edge/llm/run-model-call";

const ORG = "11111111-1111-4111-8111-111111111111";

function budgetCallFixture(reservationResult: "reserved" | "denied" = "reserved") {
  const timeline: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes("settings->'llm'")) {
      return { rows: [{ llm: { provider: "openai", default_model: "gpt-6-luna", params: {}, enabled_models: [] } }] };
    }
    if (sql.includes("from ai_purpose_bindings")) return { rows: [] };
    if (sql.includes("from ai_provider_credentials")) return { rows: [] };
    if (sql.includes("select enforcement_enabled from ai_budgets")) {
      return { rows: [{ enforcement_enabled: true }] };
    }
    if (sql.includes("reserve_ai_budget_step")) {
      timeline.push("reserve");
      expect(Number(params[3])).toBeGreaterThan(0);
      return { rows: [{ reserve_ai_budget_step: reservationResult }] };
    }
    if (sql.includes("retain_ai_budget_call")) {
      timeline.push("retain");
      return { rows: [] };
    }
    if (sql.includes("insert into llm_calls")) {
      timeline.push("failure-record");
      return { rows: [{ id: "failed-call" }] };
    }
    return { rows: [] };
  };
  const client = {
    query: async (sql: string, _params: unknown[] = []) => {
      if (sql.startsWith("insert into llm_calls")) {
        timeline.push("success-record");
        return { rows: [{ id: "successful-call" }] };
      }
      if (sql.includes("finish_ai_budget_call")) {
        timeline.push("settle");
        return { rows: [] };
      }
      return { rows: [] };
    },
    release: () => undefined,
  };
  const db = { query, connect: async () => client } as never;
  const model = {
    specificationVersion: "v3",
    provider: "openai",
    modelId: "gpt-6-luna",
    doGenerate: async (options: Record<string, unknown>) => {
      timeline.push("provider");
      expect(options.maxOutputTokens).toBe(4096);
      return {
        content: [{ type: "text", text: "resposta de teste" }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 20, text: 20, reasoning: 0 },
        },
        warnings: [],
      };
    },
  } as never;
  return {
    db,
    timeline,
    registry: { openai: () => model },
    input: {
      tenantId: ORG,
      agentVersionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      model: "gpt-6-luna",
      llmOverride: { provider: "openai" },
      system: "Sarah test instructions",
      messages: [{ role: "user" as const, content: "Oi" }],
    },
  };
}

describe("AI budget guard primitives", () => {
  it("reserves uncached input at the higher cache-write price and includes output", () => {
    expect(estimateWorstCaseCostCents("gpt-6-luna", 10_000, 1_000)).toBeCloseTo(0.175, 8);
    expect(estimateWorstCaseCostCents("gpt-6.1-terra", 10_000, 1_000)).toBeCloseTo(1.75, 8);
  });

  it("fails closed for models with no registered price", () => {
    expect(estimateWorstCaseCostCents("unpriced-model", 10, 10)).toBeNull();
  });

  it("reserves embeddings at their registered per-token price", () => {
    expect(estimateWorstCaseCostCents("openai/text-embedding-3-small", 100_000, 0)).toBeCloseTo(2, 8);
  });

  it("recognizes the typed budget stop through an SDK cause wrapper", () => {
    expect(isLlmBudgetExceededError(new LlmBudgetExceededError())).toBe(true);
    expect(isLlmBudgetExceededError(new Error("wrapped", { cause: new LlmBudgetExceededError() }))).toBe(true);
    expect(isLlmBudgetExceededError(new Error("provider timeout"))).toBe(false);
  });

  it("reserves before the provider and releases the hold only with usage persistence", async () => {
    const fixture = budgetCallFixture();
    await runModelCall(fixture.db, { openaiApiKey: "test-key" }, fixture.input, {
      registry: fixture.registry,
    });
    expect(fixture.timeline.indexOf("reserve")).toBeLessThan(fixture.timeline.indexOf("provider"));
    expect(fixture.timeline.indexOf("provider")).toBeLessThan(fixture.timeline.indexOf("success-record"));
    expect(fixture.timeline.indexOf("success-record")).toBeLessThan(fixture.timeline.indexOf("settle"));
  });

  it("blocks a denied reservation before any provider call", async () => {
    const fixture = budgetCallFixture("denied");
    await expect(
      runModelCall(fixture.db, { openaiApiKey: "test-key" }, fixture.input, {
        registry: fixture.registry,
      }),
    ).rejects.toMatchObject({ name: "llm_budget_exceeded" });
    expect(fixture.timeline).not.toContain("provider");
    expect(fixture.timeline).toContain("failure-record");
  });
});
