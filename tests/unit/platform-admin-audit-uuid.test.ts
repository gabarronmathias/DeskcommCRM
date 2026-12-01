import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  "supabase/migrations/20261130140000_0188_platform_admin_audit_uuid_fix.sql",
  "utf8",
);

describe("Platform Admin role audit resource IDs", () => {
  it("keeps promotion and first-admin invitation atomic with UUID audit resource_id", () => {
    expect(migration).toContain("'user_organization', p_user_id, true, true");
    expect(migration).not.toContain("p_user_id::text");
    expect(migration.match(/fn_platform_promote_tenant_admin\(/g)).toHaveLength(3);
    expect(migration.match(/fn_platform_invite_first_tenant_admin\(/g)).toHaveLength(3);
    expect(migration).toContain("notify pgrst, 'reload schema'");
  });
});

