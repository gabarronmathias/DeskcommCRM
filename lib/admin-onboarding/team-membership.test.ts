import { describe, expect, it, vi } from "vitest";
import { hasAcceptedTeamMembership } from "./team-membership";

type Membership = {
  user_id: string;
  organization_id: string;
  role: string;
  accepted_at: string | null;
  revoked_at: string | null;
};

function activeMembership(overrides: Partial<Membership> = {}): Membership {
  return {
    user_id: "user-1",
    organization_id: "org-1",
    role: "agent",
    accepted_at: "2026-12-10T00:00:00.000Z",
    revoked_at: null,
    ...overrides,
  };
}

function fakeAdmin(rows: Membership[], emails: Record<string, string>, queryError = false) {
  const calls: unknown[][] = [];
  const query = {
    select: vi.fn((...args: unknown[]) => { calls.push(["select", ...args]); return query; }),
    eq: vi.fn((...args: unknown[]) => { calls.push(["eq", ...args]); return query; }),
    in: vi.fn((...args: unknown[]) => { calls.push(["in", ...args]); return query; }),
    not: vi.fn((...args: unknown[]) => { calls.push(["not", ...args]); return query; }),
    is: vi.fn((...args: unknown[]) => { calls.push(["is", ...args]); return query; }),
    then: (resolve: (value: { data: Membership[] | null; error: Error | null }) => unknown,
      reject?: (reason: unknown) => unknown) => {
      const matches = rows.filter((row) => calls.every((call) => {
        if (call[0] === "eq") return row[String(call[1]) as keyof Membership] === call[2];
        if (call[0] === "in") return (call[2] as unknown[]).includes(row[String(call[1]) as keyof Membership]);
        if (call[0] === "not" && call[2] === "is" && call[3] === null) {
          return row[String(call[1]) as keyof Membership] !== null;
        }
        if (call[0] === "is" && call[2] === null) return row[String(call[1]) as keyof Membership] === null;
        return true;
      }));
      const result = { data: queryError ? null : matches, error: queryError ? new Error("db") : null };
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return {
    calls,
    admin: {
      from: vi.fn(() => query),
      auth: { admin: { getUserById: vi.fn(async (id: string) => ({ data: { user: { email: emails[id] } }, error: null })) } },
    },
  };
}

describe("membership aceita do operador no tenant", () => {
  it("correlaciona a identidade e filtra tenant, role operacional, aceite e revogação", async () => {
    const { admin, calls } = fakeAdmin([activeMembership()], { "user-1": " OP@EXAMPLE.COM " });

    await expect(hasAcceptedTeamMembership(admin as never, "org-1", "op@example.com", "agent")).resolves.toBe("accepted");
    expect(calls).toContainEqual(["eq", "organization_id", "org-1"]);
    expect(calls).toContainEqual(["in", "role", ["agent", "admin"]]);
    expect(calls).toContainEqual(["not", "accepted_at", "is", null]);
    expect(calls).toContainEqual(["is", "revoked_at", null]);
  });

  it("aceita Admin ativo como operador quando o convite original era para agent", async () => {
    const { admin, calls } = fakeAdmin([activeMembership({ user_id: "admin-user", role: "admin" })], { "admin-user": "op@example.com" });

    await expect(hasAcceptedTeamMembership(admin as never, "org-1", "op@example.com", "agent")).resolves.toBe("accepted");
    expect(calls).toContainEqual(["eq", "organization_id", "org-1"]);
    expect(calls).toContainEqual(["in", "role", ["agent", "admin"]]);
    expect(admin.auth.admin.getUserById).toHaveBeenCalledWith("admin-user");
  });

  it.each([
    ["membership pendente", { accepted_at: null }],
    ["membership revogada", { revoked_at: "2026-12-09T00:00:00.000Z" }],
    ["outro tenant", { organization_id: "org-2" }],
  ] as const)("não aceita Admin com %s", async (_label, overrides) => {
    const { admin } = fakeAdmin([activeMembership({ role: "admin", ...overrides })], { "user-1": "op@example.com" });

    await expect(hasAcceptedTeamMembership(admin as never, "org-1", "op@example.com", "agent")).resolves.toBe("missing");
  });

  it("não substitui a verificação da identidade pelo papel Admin", async () => {
    const { admin } = fakeAdmin([activeMembership({ role: "admin" })], { "user-1": "other@example.com" });

    await expect(hasAcceptedTeamMembership(admin as never, "org-1", "op@example.com", "agent")).resolves.toBe("missing");
  });

  it("falha fechada se a consulta de membership falhar", async () => {
    const { admin } = fakeAdmin([], {}, true);
    await expect(hasAcceptedTeamMembership(admin as never, "org-1", "op@example.com", "agent")).resolves.toBe("error");
  });
});
