import { beforeEach, describe, expect, it, vi } from "vitest";

const { requirePlatformAdmin, provisionSarahDraft, publishSarahDraft, createAdminClient, audit } = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  provisionSarahDraft: vi.fn(),
  publishSarahDraft: vi.fn(),
  createAdminClient: vi.fn(),
  audit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/auth/requirePlatformAdmin", () => ({ requirePlatformAdmin }));
vi.mock("@/lib/admin-onboarding/sarah-agent", () => ({ provisionSarahDraft, publishSarahDraft }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient }));
vi.mock("@/lib/audit", () => ({ audit }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { provisionSarahAgent, publishSarahAgent } from "./onboarding";

const targetId = "20e9decd-4c08-4363-a080-e088e1357ffd";
const forgedId = "f7c4b267-b838-4b20-8668-18edbf185a88";
const user = { id: "platform-admin-user" };
const sarah = {
  name: "Sarah", greeting: "Olá", rules: "", commercial_guidance: "",
  priority_products: "", upsell_guidance: "", handoff_guidance: "",
};

function adminClient() {
  return {
    from: (table: string) => ({
      select() { return this; },
      eq() { return this; },
      maybeSingle: async () => table === "organizations"
        ? { data: { id: targetId, display_name: "Chopperia", settings: {}, onboarding_state: {} }, error: null }
        : { data: null, error: null },
      update() { return { eq: async () => ({ error: null }) }; },
      insert: () => Promise.resolve({ error: null }),
    }),
  };
}

describe("ações administrativas da Sarah", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    createAdminClient.mockReturnValue(adminClient());
    requirePlatformAdmin.mockResolvedValue({ user });
    provisionSarahDraft.mockResolvedValue({
      ok: true,
      state: { status: "draft", agentId: "agent-1", versionId: "version-1", versionNumber: 1 },
    });
    publishSarahDraft.mockResolvedValue({
      ok: true,
      state: { status: "published", agentId: "agent-1", versionId: "version-1", versionNumber: 1 },
    });
  });

  it("permite provisionar ao Platform Admin autenticado", async () => {
    const result = await provisionSarahAgent(targetId, sarah);
    expect(result).toMatchObject({ ok: true, status: "draft", versionNumber: 1 });
    expect(provisionSarahDraft).toHaveBeenCalledWith(expect.anything(), {
      organizationId: targetId, actorUserId: user.id, sarahInput: sarah,
    });
  });

  it.each(["usuário comum", "agent do tenant"]) ("nega %s no guard server-side", async () => {
    requirePlatformAdmin.mockRejectedValue(new Error("forbidden"));
    await expect(provisionSarahAgent(targetId, sarah)).rejects.toThrow("forbidden");
    await expect(publishSarahAgent(targetId)).rejects.toThrow("forbidden");
    expect(provisionSarahDraft).not.toHaveBeenCalled();
    expect(publishSarahDraft).not.toHaveBeenCalled();
  });

  it("ignora tenant_id adulterado no payload e usa somente o tenant alvo explícito", async () => {
    const result = await provisionSarahAgent(targetId, { ...sarah, organization_id: forgedId });
    expect(result.ok).toBe(true);
    expect(provisionSarahDraft).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      organizationId: targetId,
      sarahInput: sarah,
    }));
    expect(provisionSarahDraft).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ organizationId: forgedId }));
  });
});
