import { describe, expect, it } from "vitest";

import { estimatePromptTokenComponents } from "./prompt-token-estimates";

describe("estimativa de componentes do prompt", () => {
  it("separa system, schemas de ferramentas e mensagens sem devolver conteúdo", () => {
    const result = estimatePromptTokenComponents({
      system: "instrução estável",
      tools: { lookup: { description: "schema de ferramenta" } } as never,
      messages: [{ role: "user", content: "texto transitório" }],
    });

    expect(result.system_tokens_estimated).toBeGreaterThan(0);
    expect(result.tool_schema_tokens_estimated).toBeGreaterThan(0);
    expect(result.message_tokens_estimated).toBeGreaterThan(0);
    expect(result.total_tokens_estimated).toBe(
      result.system_tokens_estimated +
        result.tool_schema_tokens_estimated +
        result.message_tokens_estimated,
    );
    expect(JSON.stringify(result)).not.toContain("texto transitório");
    expect(JSON.stringify(result)).not.toContain("schema de ferramenta");
  });

  it("reporta zero para a lista de tools ausente sem lançar", () => {
    const result = estimatePromptTokenComponents({
      system: "mínimo",
      tools: undefined,
      messages: [{ role: "user", content: "oi" }],
    });

    expect(result.tool_schema_tokens_estimated).toBe(0);
  });
});
