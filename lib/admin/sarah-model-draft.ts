export type SarahModelDraftVersion = {
  id: string;
  status: string;
  provider: string;
  model: string;
  reasoning_effort: string | null;
};

/** Versions are supplied newest first by the admin page query. */
export function selectSarahModelDraft<T extends SarahModelDraftVersion>(versions: readonly T[]): T | null {
  return versions.find((version) => version.status === "draft") ?? null;
}
