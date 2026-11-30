import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { publishAgentVersion } from "./publish";

function adminClient() {
  const rpc = vi.fn(function (this: { rest?: object }) {
    if (!this.rest) throw new TypeError("SupabaseClient.rpc requires its client context");
    return Promise.resolve({
      data: [{ agent_id: "agent-1", version_id: "version-1", previous_version_id: null, published_at: "now" }],
      error: null,
    });
  });
  const client = { rpc, rest: {} } as unknown as SupabaseClient;
  return { client, rpc };
}

describe("publishAgentVersion", () => {
  it("usa o RPC normal para publicação com BYOK", async () => {
    const { client, rpc } = adminClient();
    const result = await publishAgentVersion(client, { orgId: "org-1", agentId: "agent-1", versionId: "version-1" });

    expect(result.ok).toBe(true);
    expect(rpc).toHaveBeenCalledWith("fn_publish_ai_agent_version", {
      p_org_id: "org-1", p_agent_id: "agent-1", p_version_id: "version-1",
    });
  });

  it("usa o RPC de instalação somente quando o servidor permite essa origem", async () => {
    const { client, rpc } = adminClient();
    const result = await publishAgentVersion(client, {
      orgId: "org-1", agentId: "agent-1", versionId: "version-1", useInstallationKey: true,
    });

    expect(result.ok).toBe(true);
    expect(rpc).toHaveBeenCalledWith("fn_publish_ai_agent_version_installation_key", {
      p_org_id: "org-1", p_agent_id: "agent-1", p_version_id: "version-1",
    });
  });
});

