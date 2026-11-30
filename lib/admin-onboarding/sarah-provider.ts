import { escolherModeloDoProvedor, type ModeloDoCatalogo } from "@/lib/ai/agents/escolher-modelo";

export interface SarahProviderModel extends ModeloDoCatalogo {
  provider: string;
}

export type SarahProviderResolution =
  | { ok: true; provider: string; modelId: string; credentialId: string | null }
  | { ok: false; reason: "credential" | "model"; provider: string };

const INSTALLATION_PROVIDER_ORDER = ["anthropic", "openai", "openrouter"];

/** Resolve o provider da Sarah respeitando a preferência salva e as chaves/BYOK utilizáveis. */
export function resolveSarahProvider(input: {
  settings: unknown;
  models: ReadonlyArray<SarahProviderModel>;
  credentialsByProvider: Readonly<Record<string, string>>;
  hasPlatformKey: (provider: string) => boolean;
}): SarahProviderResolution {
  const settings = input.settings !== null && typeof input.settings === "object"
    ? input.settings as Record<string, unknown>
    : {};
  const llm = settings.llm !== null && typeof settings.llm === "object"
    ? settings.llm as Record<string, unknown>
    : {};
  const configured = typeof llm.provider === "string" ? llm.provider.trim() : "";
  const providers = [...new Set([
    ...(configured ? [configured] : []),
    ...INSTALLATION_PROVIDER_ORDER,
    ...input.models.map((model) => model.provider),
    ...Object.keys(input.credentialsByProvider),
  ])];

  let hasCredentialedProvider = false;
  for (const provider of providers) {
    const credentialId = input.credentialsByProvider[provider] ?? null;
    if (!credentialId && !input.hasPlatformKey(provider)) continue;
    hasCredentialedProvider = true;

    const choice = escolherModeloDoProvedor(input.models.filter((model) => model.provider === provider));
    if (choice.escolhido) {
      return { ok: true, provider, modelId: choice.modelId, credentialId };
    }
  }

  return {
    ok: false,
    reason: hasCredentialedProvider ? "model" : "credential",
    provider: configured || providers[0] || "provider compatível",
  };
}

