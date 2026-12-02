export type SarahModelDraftVersion = {
  id: string;
  version_number: number;
  status: string;
  provider: string;
  model: string;
  reasoning_effort: string | null;
};

/**
 * Versions arrive newest first. A draft older than the published pointer is
 * stale: loading it into the editor can silently restore an obsolete prompt
 * when the next model-only change is saved.
 */
export function selectSarahModelDraft<T extends SarahModelDraftVersion>(
  versions: readonly T[],
  publishedVersionNumber: number,
): T | null {
  return versions.find(
    (version) => version.status === "draft" && version.version_number > publishedVersionNumber,
  ) ?? null;
}
