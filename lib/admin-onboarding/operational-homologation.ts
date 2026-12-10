import { z } from "zod";

export const operationalHomologationEvidenceSchema = z.object({
  organization_id: z.string().uuid(),
  test_type: z.enum(["oms", "handoff"]),
  result: z.literal("pass"),
  environment: z.literal("isolated_harness"),
  outbound_blocked: z.literal(true),
  run_id: z.string().trim().min(8).max(128).regex(/^[a-zA-Z0-9._:-]+$/),
  source_commit: z.string().regex(/^[a-f0-9]{40}$/i),
  artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  tests_passed: z.number().int().min(1).max(1000),
  tested_at: z.string().datetime({ offset: true }),
});

export type OperationalHomologationEvidence = z.infer<typeof operationalHomologationEvidenceSchema>;

const MAX_EVIDENCE_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Evidence is accepted only for this tenant, an isolated run with outbound blocked, and a fresh passing artifact. */
export function isOperationalHomologationEvidenceValid(
  value: unknown,
  organizationId: string,
  now = Date.now(),
): value is OperationalHomologationEvidence {
  const parsed = operationalHomologationEvidenceSchema.safeParse(value);
  if (!parsed.success || parsed.data.organization_id !== organizationId) return false;
  const testedAt = Date.parse(parsed.data.tested_at);
  return Number.isFinite(testedAt)
    && testedAt <= now + MAX_FUTURE_SKEW_MS
    && now - testedAt <= MAX_EVIDENCE_AGE_MS;
}
