import { describe, expect, it } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { createAgentWithDraft } from "./create-with-draft";

const orgId = "20e9decd-4c08-4363-a080-e088e1357ffd";

function fakeAdmin() {
  const inserts: Array<{ table: string; values: Record<string, unknown> }> = [];
  const filters: Array<{ table: string; column: string; value: unknown }> = [];
  let nextId = 0;
  const client = {
    from(table: string) {
      let operation: "select" | "insert" | "update" = "select";
      let values: Record<string, unknown> = {};
      const query = {
        select: () => query,
        insert(input: Record<string, unknown>) { operation = "insert"; values = input; inserts.push({ table, values }); return query; },
        update: () => { operation = "update"; return query; },
        eq(column: string, value: unknown) { filters.push({ table, column, value }); return query; },
        order: () => query,
        limit: () => query,
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => ({ data: { id: `${table}-${++nextId}`, version_number: values.version_number ?? 1 }, error: null }),
        then(resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) {
          return Promise.resolve({ data: null, error: operation === "update" ? null : undefined }).then(resolve, reject);
        },
      };
      return query;
    },
  };
  return { client: client as unknown as SupabaseClient<Database>, inserts, filters };
}

describe("createAgentWithDraft", () => {
  it("cria agente e versão draft no tenant alvo", async () => {
    const { client, inserts } = fakeAdmin();
    const result = await createAgentWithDraft(client, {
      orgId,
      actorUserId: "platform-admin-user",
      name: "Sarah",
      description: "Atendimento Foodservice",
      priority: 0,
      version: {
        system_prompt: "Você é Sarah, atendente de pedidos Foodservice.",
        provider: "anthropic",
        model: "claude-sonnet",
        reasoning_effort: null,
        multimodal_input: true,
        credential_id: null,
        tool_ids: ["crm_search_food_products", "crm_request_human_handoff"],
        channel_session_id: "channel-1",
        max_steps: 10,
        token_budget: 50000,
        cost_budget_cents: 50,
        history_message_window: 20,
        history_token_window: 8000,
        handoff_keywords: ["atendente"],
        handoff_tool_enabled: true,
        cases_enabled: false,
        split_messages: false,
        split_max_chars: 600,
        followup: { enabled: false, flow_pointer_ids: [] },
        operator_enabled: false,
        operator_model: null,
        operator_tool_ids: [],
        pipeline_ids: ["00000000-0000-0000-0000-000000000321"],
      },
    });

    expect(result).toMatchObject({ ok: true, versionNumber: 1 });
    expect(inserts).toHaveLength(2);
    expect(inserts.map((item) => item.values.organization_id)).toEqual([orgId, orgId]);
    expect(inserts[1]?.values).toMatchObject({ status: "draft", multimodal_input: true, pipeline_ids: ["00000000-0000-0000-0000-000000000321"], agent_id: result.ok ? result.agentId : null });
  });
});

