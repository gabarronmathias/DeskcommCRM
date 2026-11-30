import { describe, expect, it } from "vitest";

import { decidirBinding } from "./resolver";

describe("provider/model herdados do agente em chamadas auxiliares", () => {
  it.each(["stage_classifier", "intent_router", "checkpoint"]) (
    "%s mantém o override publicado quando a org não tem modelo default",
    (pontoId) => {
      expect(
        decidirBinding({
          pontoId,
          binding: null,
          agentePublicado: { provider: "openai", credentialId: null, model: "gpt-5-mini" },
          modeloDeAmbiente: undefined,
          padraoDaOrganizacao: { provider: "anthropic", defaultModel: null },
        }),
      ).toMatchObject({
        provider: "openai",
        modelId: "gpt-5-mini",
        origem: "agente_publicado",
      });
    },
  );

  it("binding explícito do ponto continua vencendo o fallback do agente", () => {
    expect(
      decidirBinding({
        pontoId: "stage_classifier",
        binding: {
          purpose: "stage_classifier",
          provider: "openai",
          credential_id: null,
          model_id: "gpt-4.1-mini",
          base_url: null,
          is_enabled: true,
        },
        agentePublicado: { provider: "anthropic", credentialId: null, model: "claude-haiku-4-5" },
        modeloDeAmbiente: undefined,
        padraoDaOrganizacao: { provider: "anthropic", defaultModel: null },
      }),
    ).toMatchObject({ provider: "openai", modelId: "gpt-4.1-mini", origem: "binding" });
  });
});

