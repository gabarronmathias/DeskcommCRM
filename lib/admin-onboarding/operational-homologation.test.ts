import { describe, expect, it } from "vitest";
import { isOperationalHomologationEvidenceValid, operationalHomologationEvidenceSchema } from "./operational-homologation";

const tenantId = "20e9decd-4c08-4363-a080-e088e1357ffd";
const evidence = {
  organization_id: tenantId,
  test_type: "oms",
  result: "pass",
  environment: "isolated_harness",
  outbound_blocked: true,
  run_id: "isolated-run-20261209-01",
  source_commit: "a".repeat(40),
  artifact_sha256: "b".repeat(64),
  tests_passed: 8,
  tested_at: "2026-12-09T20:00:00.000Z",
} as const;

describe("onboarding operational homologation evidence", () => {
  it("accepts only complete isolated-pass manifests with outbound blocked", () => {
    expect(operationalHomologationEvidenceSchema.safeParse(evidence).success).toBe(true);
    expect(operationalHomologationEvidenceSchema.safeParse({ ...evidence, outbound_blocked: false }).success).toBe(false);
    expect(operationalHomologationEvidenceSchema.safeParse({ ...evidence, environment: "production" }).success).toBe(false);
    expect(operationalHomologationEvidenceSchema.safeParse({ ...evidence, result: "failed" }).success).toBe(false);
  });

  it("rejects cross-tenant evidence, stale evidence and future timestamps", () => {
    const now = Date.parse("2026-12-09T20:30:00.000Z");
    expect(isOperationalHomologationEvidenceValid(evidence, tenantId, now)).toBe(true);
    expect(isOperationalHomologationEvidenceValid(evidence, "11111111-1111-4111-8111-111111111111", now)).toBe(false);
    expect(isOperationalHomologationEvidenceValid({ ...evidence, tested_at: "2026-12-08T19:00:00.000Z" }, tenantId, now)).toBe(false);
    expect(isOperationalHomologationEvidenceValid({ ...evidence, tested_at: "2026-12-10T00:00:00.000Z" }, tenantId, now)).toBe(false);
  });
});
