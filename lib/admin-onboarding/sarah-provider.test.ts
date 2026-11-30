import { describe, expect, it } from "vitest";
import { resolveSarahProvider, type SarahProviderModel } from "./sarah-provider";

const models: SarahProviderModel[] = [
  { provider: "anthropic", model_id: "claude-test", is_default_for_provider: true, supports_tools: true },
  { provider: "openai", model_id: "gpt-test", is_default_for_provider: true, supports_tools: true },
];

describe("resolveSarahProvider", () => {
  it("uses the configured installation provider when the tenant has no provider preference", () => {
    const result = resolveSarahProvider({
      settings: {},
      models,
      credentialsByProvider: {},
      hasPlatformKey: (provider) => provider === "openai",
    });

    expect(result).toEqual({ ok: true, provider: "openai", modelId: "gpt-test", credentialId: null });
  });

  it("keeps the saved provider when its validated tenant credential is available", () => {
    const result = resolveSarahProvider({
      settings: { llm: { provider: "anthropic" } },
      models,
      credentialsByProvider: { anthropic: "credential-id" },
      hasPlatformKey: (provider) => provider === "openai",
    });

    expect(result).toEqual({ ok: true, provider: "anthropic", modelId: "claude-test", credentialId: "credential-id" });
  });

  it("falls back from an unavailable saved provider to another configured CRM provider", () => {
    const result = resolveSarahProvider({
      settings: { llm: { provider: "anthropic" } },
      models,
      credentialsByProvider: {},
      hasPlatformKey: (provider) => provider === "openai",
    });

    expect(result).toEqual({ ok: true, provider: "openai", modelId: "gpt-test", credentialId: null });
  });

  it("does not select a provider without a key or a tools-capable model", () => {
    const noCredential = resolveSarahProvider({ settings: {}, models, credentialsByProvider: {}, hasPlatformKey: () => false });
    expect(noCredential).toMatchObject({ ok: false, reason: "credential" });

    const noModel = resolveSarahProvider({
      settings: {},
      models: [{ provider: "openai", model_id: "text-only", supports_tools: false }],
      credentialsByProvider: {},
      hasPlatformKey: (provider) => provider === "openai",
    });
    expect(noModel).toMatchObject({ ok: false, reason: "model" });
  });
});

