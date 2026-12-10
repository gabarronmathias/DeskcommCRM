import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNEL_PROVIDER_META } from "@/lib/channels/capabilities";

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  createAdminClient: vi.fn(),
  audit: vi.fn(),
  hasAcceptedTeamMembership: vi.fn(),
  listSelectableChannels: vi.fn(),
  buildOnboardingChecklist: vi.fn(),
  missingOnboardingRequirements: vi.fn(),
  isOperationalHomologationEvidenceValid: vi.fn(),
  isSarahMemoryPublished: vi.fn(),
  deliverySettingsFromSarahRules: vi.fn(),
}));

vi.mock("@/lib/auth/requirePlatformAdmin", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.createAdminClient }));
vi.mock("@/lib/audit", () => ({ audit: mocks.audit }));
vi.mock("@/lib/admin-onboarding/team-membership", () => ({ hasAcceptedTeamMembership: mocks.hasAcceptedTeamMembership }));
vi.mock("@/lib/channels/selectable", () => ({ listSelectableChannels: mocks.listSelectableChannels }));
vi.mock("@/lib/admin-onboarding/checklist", () => ({
  buildOnboardingChecklist: mocks.buildOnboardingChecklist,
  missingOnboardingRequirements: mocks.missingOnboardingRequirements,
}));
vi.mock("@/lib/admin-onboarding/operational-homologation", () => ({
  isOperationalHomologationEvidenceValid: mocks.isOperationalHomologationEvidenceValid,
}));
vi.mock("@/lib/admin-onboarding/sarah-memory", () => ({ isSarahMemoryPublished: mocks.isSarahMemoryPublished }));
vi.mock("@/lib/foodservice/delivery-policy", () => ({ deliverySettingsFromSarahRules: mocks.deliverySettingsFromSarahRules }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { activateFoodservice } from "./onboarding";

const tenantId = "20e9decd-4c08-4363-a080-e088e1357ffd";
const operatorEmail = "admin@example.com";

function makeAdminClient() {
  const calls: Record<string, unknown[][]> = {};
  const writes: Record<string, unknown> = {};
  const organization = {
    id: tenantId,
    display_name: "Tenant de teste",
    settings: {
      foodservice: {
        operator: { name: "Admin operador", email: operatorEmail, role: "agent", handoff_responsible: true },
        operation: {},
        sarah: { rules: "" },
      },
    },
    onboarding_state: { foodservice_setup: { operational_homologations: {} } },
    onboarded_at: null,
  };

  const from = vi.fn((table: string) => {
    const tableCalls = calls[table] ?? (calls[table] = []);
    const query: Record<string, unknown> = {};
    for (const method of ["select", "eq", "not", "is"]) {
      query[method] = vi.fn((...args: unknown[]) => {
        tableCalls.push([method, ...args]);
        return query;
      });
    }
    query.maybeSingle = vi.fn(async () => {
      if (table === "organizations") return { data: organization, error: null };
      if (table === "org_memory_pointers") return { data: { version_id: "memory-1" }, error: null };
      if (table === "org_memory_versions") return { data: { id: "memory-1", content: "memória publicada" }, error: null };
      if (table === "food_commerce_settings") return { data: { settings: { retained: true } }, error: null };
      return { data: null, error: null };
    });
    query.upsert = vi.fn(async (payload: unknown) => {
      writes[table] = payload;
      return { error: null };
    });
    query.update = vi.fn((payload: unknown) => {
      writes[table] = payload;
      return { eq: vi.fn(async (...args: unknown[]) => {
        tableCalls.push(["eq", ...args]);
        return { error: null };
      }) };
    });
    query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) => {
      const result = table === "food_products" || table === "ai_agents"
        ? { count: 1, error: null }
        : table === "user_organizations"
          ? { count: 1, error: null }
          : { data: null, error: null };
      return Promise.resolve(result).then(resolve, reject);
    };
    return query;
  });

  return { client: { from }, calls, writes };
}

describe("ativação com Admin responsável pelo handoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requirePlatformAdmin.mockResolvedValue({ user: { id: "platform-admin-user" } });
    mocks.hasAcceptedTeamMembership.mockResolvedValue("accepted");
    mocks.listSelectableChannels.mockResolvedValue([{ provider: CHANNEL_PROVIDER_META, status: "WORKING" }]);
    mocks.isOperationalHomologationEvidenceValid.mockReturnValue(true);
    mocks.isSarahMemoryPublished.mockReturnValue(true);
    mocks.deliverySettingsFromSarahRules.mockReturnValue(null);
    mocks.buildOnboardingChecklist.mockImplementation((facts: { operator: boolean }) => [{
      key: "operator", label: "Operador associado e convite aceito", status: facts.operator ? "pass" : "pending",
      pass: facts.operator, activationReady: facts.operator,
    }]);
    mocks.missingOnboardingRequirements.mockImplementation((items: Array<{ label: string; activationReady: boolean }>) =>
      items.filter((item) => !item.activationReady).map((item) => item.label));
  });

  it("usa a validação compartilhada do operador Admin e só ativa após ela passar", async () => {
    const db = makeAdminClient();
    mocks.createAdminClient.mockReturnValue(db.client);

    const result = await activateFoodservice(tenantId);

    expect(mocks.hasAcceptedTeamMembership).toHaveBeenCalledWith(db.client, tenantId, operatorEmail, "agent");
    expect(mocks.buildOnboardingChecklist).toHaveBeenCalledWith(expect.objectContaining({ operator: true }));
    expect(db.calls.user_organizations).toContainEqual(["eq", "organization_id", tenantId]);
    expect(db.calls.user_organizations).toContainEqual(["eq", "role", "admin"]);
    expect(result).toEqual({ ok: true });
    expect(db.writes.organizations).toMatchObject({
      onboarding_state: { foodservice_setup: expect.objectContaining({ status: "ACTIVE" }) },
    });
  });

  it("não ativa se a membership do operador não estiver aceita e ativa", async () => {
    const db = makeAdminClient();
    mocks.createAdminClient.mockReturnValue(db.client);
    mocks.hasAcceptedTeamMembership.mockResolvedValue("missing");

    const result = await activateFoodservice(tenantId);

    expect(mocks.buildOnboardingChecklist).toHaveBeenCalledWith(expect.objectContaining({ operator: false }));
    expect(result).toEqual({ ok: false, error: "Faltam: Operador associado e convite aceito." });
    expect(db.writes.organizations).toBeUndefined();
  });
});
