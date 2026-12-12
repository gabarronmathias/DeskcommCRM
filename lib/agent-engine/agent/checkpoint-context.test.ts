import { describe, expect, it } from "vitest";

import {
  buildSelectiveCheckpointMessages,
  SELECTIVE_CHECKPOINT_SYSTEM,
} from "./checkpoint-context";
import type { ModelMessage } from "../edge/llm/run-model-call";

describe("checkpoint seletivo de continuidade", () => {
  it("preserva compromissos, objeções, preferência e próxima ação sem prompt de negócio nem tool payload", () => {
    const messages = buildSelectiveCheckpointMessages({
      previous: {
        commitments: ["confirmar o prazo"],
        objections: ["preço acima do orçamento"],
        next_action: "aguardar a escolha do cliente",
        rolling_summary: "Prefere sabores tradicionais e já recusou uma bebida.",
      },
      recentMessages: [
        { direction: "inbound", body: "Gosto de sabores tradicionais." },
        { direction: "outbound", body: "Posso recomendar uma pizza mais clássica." },
        { direction: "inbound", body: "Quero a Portuguesa Grande." },
      ],
      currentInbound: "Quero a Portuguesa Grande.",
      agentMessages: [
        { role: "assistant", content: [{ type: "text", text: "Incluí a Portuguesa Grande." }] },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "send-1",
              toolName: "send_message",
              input: { body: "Expliquei a recomendação e aguardo confirmação." },
            },
          ],
        },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "t1",
              toolName: "search_catalog",
              input: { query: "pizzas" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "t1",
              toolName: "search_catalog",
              output: { type: "json", value: { products: ["large catalog payload"] } },
            },
          ],
        },
      ] as unknown as ModelMessage[],
    });
    const context = JSON.stringify(messages);

    expect(context).toContain("confirmar o prazo");
    expect(context).toContain("preço acima do orçamento");
    expect(context).toContain("sabores tradicionais");
    expect(context).toContain("aguardar a escolha do cliente");
    expect(context).toContain("Incluí a Portuguesa Grande.");
    expect(context).toContain("Expliquei a recomendação e aguardo confirmação.");
    expect(context).not.toContain("large catalog payload");
    expect(context).not.toContain("pizzas");
    expect(context.match(/Quero a Portuguesa Grande\./g)).toHaveLength(1);
    expect(SELECTIVE_CHECKPOINT_SYSTEM).not.toContain("catalog");
  });

  it("limita o histórico a mensagens recentes e trunca conteúdo longo", () => {
    const messages = buildSelectiveCheckpointMessages({
      previous: null,
      recentMessages: Array.from({ length: 12 }, (_, index) => ({
        direction: index % 2 === 0 ? ("inbound" as const) : ("outbound" as const),
        body: `turno-${index} ${"a".repeat(1200)}`,
      })),
      currentInbound: "nova intenção",
      agentMessages: [],
    });
    const context = JSON.parse(String(messages[0]?.content));

    expect(context.recent_dialogue).toHaveLength(8);
    expect(JSON.stringify(context)).not.toContain("turno-0");
    expect(JSON.stringify(context).length).toBeLessThan(10_000);
  });
});
