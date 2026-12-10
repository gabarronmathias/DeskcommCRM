import { beforeEach, describe, expect, it, vi } from "vitest";

const { requirePlatformAdmin, createAdminClient, audit } = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  createAdminClient: vi.fn(),
  audit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/auth/requirePlatformAdmin", () => ({ requirePlatformAdmin }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient }));
vi.mock("@/lib/audit", () => ({ audit }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { recordOperationalHomologationEvidence } from "./onboarding";

const tenantId = "20e9decd-4c08-4363-a080-e088e1357ffd";
const otherTenantId = "f7c4b267-b838-4b20-8668-18edbf185a88";
const user = { id: "platform-admin-user" };

function evidence(organizationId = tenantId) {
  return {
    organization_id: organizationId,
    test_type: "oms",
    result: "pass",
    environment: "isolated_harness",
    outbound_blocked: true,
    run_id: "isolated-run-20261209-01",
    source_commit: "a".repeat(40),
    artifact_sha256: "b".repeat(64),
    tests_passed: 8,
    tested_at: new Date().toISOString(),
  };
}

function makeAdminClient() {
  const saved: { payload?: unknown } = {};
  const updateBuilder = {
    eq: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({ data: { id: tenantId }, error: null }),
  };
  const organizationBuilder = {
    select: vi.fn().mockReturnThis(),
    eq: vi.fn().mockReturnThis(),
    maybeSingle: vi.fn().mockResolvedValue({
      data: {
        id: tenantId,
        settings: {},
        onboarding_state: { foodservice_setup: {} },
        updated_at: "2026-12-09T20:00:00.000Z",
      },
      error: null,
    }),
    update: vi.fn((payload: unknown) => {
      saved.payload = payload;
      return updateBuilder;
    }),
  };
  return {
    client: { from: vi.fn(() => organizationBuilder) },
    saved,
    organizationBuilder,
    updateBuilder,
  };
}

describe("registro administrativo das homologações operacionais", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requirePlatformAdmin.mockResolvedValue({ user });
  });

  it("registra evidência recente no tenant correto e audita o responsável", async () => {
    const db = makeAdminClient();
    createAdminClient.mockReturnValue(db.client);

    const result = await recordOperationalHomologationEvidence(tenantId, evidence());

    expect(result).toEqual({ ok: true, unchanged: false });
    expect(db.organizationBuilder.update).toHaveBeenCalledWith(expect.objectContaining({
      onboarding_state: expect.objectContaining({
        foodservice_setup: expect.objectContaining({
          operational_homologations: expect.objectContaining({ oms: expect.objectContaining({ organization_id: tenantId }) }),
        }),
      }),
    }));
    expect(db.updateBuilder.eq).toHaveBeenCalledWith("id", tenantId);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "platform_admin.onboarding_operational_homologation_recorded",
      actorUserId: user.id,
      organizationId: tenantId,
    }));
  });

  it("rejeita evidência de outro tenant antes de acessar o banco", async () => {
    const result = await recordOperationalHomologationEvidence(tenantId, evidence(otherTenantId));

    expect(result).toMatchObject({ ok: false });
    expect(createAdminClient).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("nega usuário sem Platform Admin no guard server-side", async () => {
    requirePlatformAdmin.mockRejectedValue(new Error("forbidden"));

    await expect(recordOperationalHomologationEvidence(tenantId, evidence())).rejects.toThrow("forbidden");
    expect(createAdminClient).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
