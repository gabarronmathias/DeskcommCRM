import { describe, expect, it } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const migrationPath = "supabase/migrations/20261130120000_0186_platform_admin_tenant_governance_sarah.sql";
const root = existsSync(resolve(process.cwd(), migrationPath))
  ? process.cwd()
  : resolve(process.cwd(), "DeskcommCRM-admin-governance");
const migration = readFileSync(resolve(root, migrationPath), "utf8");
const firstAdminRoute = readFileSync(resolve(root, "app/api/v1/admin/tenants/[id]/members/first-admin/route.ts"), "utf8");
const sarahRoute = readFileSync(resolve(root, "app/api/v1/admin/tenants/[id]/sarah/route.ts"), "utf8");
const promoteRoute = readFileSync(resolve(root, "app/api/v1/admin/tenants/[id]/members/[user_id]/role/route.ts"), "utf8");

describe("Platform Admin tenant recovery controls", () => {
  it("requires Platform Admin, explicit confirmation, and active accepted tenant membership in the atomic RPC", () => {
    expect(migration).toContain("fn_is_platform_admin()");
    expect(migration).toContain("p_confirm is distinct from true");
    expect(migration).toContain("accepted_at is not null and uo.revoked_at is null");
    expect(migration).toContain("role_before");
    expect(migration).toContain("platform_admin.tenant_member_role_changed");
    expect(migration).toContain("tenant_already_has_active_admin");
    expect(firstAdminRoute).toContain("inviteUserByEmail");
    expect(firstAdminRoute).toContain("fn_platform_invite_first_tenant_admin");
  });

  it("clones the published Sarah configuration and changes only version-level model controls", () => {
    expect(sarahRoute).toContain("system_prompt: row.system_prompt");
    expect(sarahRoute).toContain("tool_ids: row.tool_ids");
    expect(sarahRoute).toContain("followup: row.followup");
    expect(sarahRoute).toContain("createAgentVersionDraft");
    expect(sarahRoute).toContain("testModelConnection");
    expect(sarahRoute).toContain("eq(\"organization_id\", id)");
  });

  it("keeps the Platform Admin role mutation endpoint session authenticated and tenant scoped", () => {
    expect(promoteRoute).toContain("requirePlatformAdmin");
    expect(promoteRoute).toContain("eq(\"id\", id)");
    expect(promoteRoute).toContain("p_confirm: parsed.data.confirm");
    expect(promoteRoute).toContain("createClient()");
  });
});

