"use client";

import { useState } from "react";

type Version = {
  id: string;
  version_number: number;
  status: string;
  provider: string;
  model: string;
  published_at: string | null;
};

type PromptVersion = {
  id: string;
  version_number: number;
  provider: string;
  model: string;
  reasoning_effort: string | null;
  system_prompt: string;
};

type DraftVersion = {
  id: string;
  provider: string;
  model: string;
  reasoning_effort: string | null;
  system_prompt?: string;
};

export function SarahModelManager({
  tenantId,
  tenantName,
  agentId,
  current,
  initialDraft,
  versions,
}: {
  tenantId: string;
  tenantName: string;
  agentId: string | null;
  current: PromptVersion | null;
  initialDraft: DraftVersion | null;
  versions: Version[];
}) {
  const [provider, setProvider] = useState(initialDraft?.provider ?? current?.provider ?? "openai");
  const [model, setModel] = useState(initialDraft?.model ?? current?.model ?? "");
  const [effort, setEffort] = useState(initialDraft?.reasoning_effort ?? current?.reasoning_effort ?? "");
  const [systemPrompt, setSystemPrompt] = useState(initialDraft?.system_prompt ?? current?.system_prompt ?? "");
  const [draft, setDraft] = useState<string | null>(initialDraft?.id ?? null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  async function act(action: "save_draft" | "test" | "publish" | "rollback", extra: Record<string, string> = {}) {
    setBusy(true);
    setStatus("");
    try {
      const res = await fetch(`/api/v1/admin/tenants/${tenantId}/sarah`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          provider,
          model,
          reasoning_effort: effort || null,
          ...(action === "save_draft" ? { system_prompt: systemPrompt } : {}),
          confirm: true,
          ...extra,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message ?? body.error?.message ?? "Operação falhou");
      if (action === "save_draft") setDraft(body.data?.draft_version_id ?? body.draft_version_id);
      if (action === "rollback") setDraft(null);
      setStatus(
        action === "test"
          ? `Conexão aprovada · ${body.data?.provider ?? provider}/${body.data?.model ?? model}`
          : action === "publish"
            ? "Versão publicada."
            : action === "rollback"
              ? "Rollback versionado publicado."
              : body.data?.prompt_changed
                ? "Rascunho versionado salvo com alteração de prompt."
                : "Rascunho versionado salvo; prompt e ferramentas preservados.",
      );
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Falha");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="space-y-6">
      <header>
        <h2 className="text-xl font-semibold">Sarah · {tenantName}</h2>
        <p className="text-sm text-muted-foreground">
          Edite a versão de rascunho, teste o modelo e publique pelo fluxo versionado do tenant.
          Cada publicação mantém as versões anteriores para rollback.
        </p>
      </header>
      {!agentId ? (
        <p>Sarah ainda não está provisionada.</p>
      ) : (
        <>
          <section className="rounded border p-4">
            <h3 className="font-medium">Modelo publicado</h3>
            <p>{current ? `v${current.version_number} · ${current.provider} · ${current.model}` : "Nenhuma versão publicada"}</p>
          </section>
          <section className="grid max-w-4xl gap-3">
            <label>
              Provider
              <select className="block w-full rounded border p-2" value={provider} onChange={(event) => setProvider(event.target.value)}>
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic</option>
                <option value="google">Google</option>
              </select>
            </label>
            <label>
              model_id
              <input className="block w-full rounded border p-2" value={model} onChange={(event) => setModel(event.target.value)} />
            </label>
            <label>
              Reasoning effort
              <select className="block w-full rounded border p-2" value={effort} onChange={(event) => setEffort(event.target.value)}>
                <option value="">Não configurado</option>
                {(["none", "low", "minimal", "medium", "high", "xhigh", "max"] as const).map((value) => (
                  <option key={value} value={value}>{value}</option>
                ))}
              </select>
            </label>
            <label>
              Prompt de Sarah
              <textarea
                aria-label="Prompt de Sarah"
                className="block min-h-[28rem] w-full rounded border p-3 font-mono text-sm"
                maxLength={20000}
                value={systemPrompt}
                onChange={(event) => setSystemPrompt(event.target.value)}
              />
            </label>
            <p className="text-sm text-muted-foreground">
              A publicação altera somente os campos editados. Ferramentas, memória e regras operacionais são clonadas da versão publicada.
            </p>
            <div className="flex flex-wrap gap-2">
              <button disabled={busy || !systemPrompt.trim()} className="rounded border px-3 py-2" onClick={() => void act("save_draft")}>
                Salvar rascunho versionado
              </button>
              <button disabled={busy || !draft} className="rounded border px-3 py-2" onClick={() => void act("test")}>
                Testar conexão
              </button>
              <button disabled={busy || !draft} className="rounded bg-primary px-3 py-2 text-primary-foreground" onClick={() => void act("publish")}>
                Publicar versão
              </button>
            </div>
            {status && <p role="status" className="text-sm">{status}</p>}
          </section>
          <section className="space-y-2">
            <h3 className="font-medium">Histórico / rollback</h3>
            {versions.map((version) => (
              <div key={version.id} className="flex items-center justify-between rounded border p-3">
                <span>v{version.version_number} · {version.status === "draft" ? "rascunho" : version.status === "published" ? "publicada" : "histórica"} · {version.provider}/{version.model}</span>
                {version.status !== "published" && (
                  <button disabled={busy} className="rounded border px-2 py-1" onClick={() => void act("rollback", { source_version_id: version.id })}>
                    Restaurar como nova versão
                  </button>
                )}
              </div>
            ))}
          </section>
        </>
      )}
    </main>
  );
}
