import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { versionCreateSchema } from "@/lib/ai/agents/validation";

const migration = readFileSync(
  "supabase/migrations/20261130133000_0187_openai_gpt6_terra_luna_catalog.sql",
  "utf8",
);

describe("catálogo OpenAI GPT-6", () => {
  it.each([
    ["gpt-6.1-terra", 100, 500],
    ["gpt-6-luna", 10, 50],
  ])("registra %s com Responses, tools e preço oficial", (model, inputCents, outputCents) => {
    expect(migration).toContain(`'${model}'`);
    expect(migration).toContain(`${inputCents}, ${outputCents}, true, false, true`);
    expect(migration).toContain("'function_calling_endpoint', 'responses'");
    expect(migration).toContain("'reasoning_effort'");
    expect(migration).toContain("'prompt_caching'");
  });

  it.each(["none", "low", "medium", "high", "xhigh", "max"] as const)(
    "aceita reasoning effort %s para os modelos que o suportam",
    (reasoning_effort) => {
      const result = versionCreateSchema.safeParse({
        system_prompt: "Atenda com cordialidade e nunca invente dados do catálogo.",
        provider: "openai",
        model: "gpt-6.1-terra",
        reasoning_effort,
        credential_id: null,
        tool_ids: [],
        channel_session_id: "00000000-0000-4000-8000-000000000001",
      });
      expect(result.success).toBe(true);
    },
  );
});

