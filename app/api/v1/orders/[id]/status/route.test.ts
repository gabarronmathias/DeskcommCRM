import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { requireRole } from "@/lib/auth/require-role";
import { createClient } from "@/lib/supabase/server";
import { sendMessageHandler } from "@/app/api/v1/messages/_handler";

vi.mock("@/lib/auth/require-role", () => ({ requireRole: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/app/api/v1/messages/_handler", () => ({ sendMessageHandler: vi.fn() }));

function makeSupabase(overrides: Record<string, unknown> = {}) {
  const updates: Array<Record<string, unknown>> = [];
  const current = {
    id: "internal-order-1",
    organization_id: "org-tortas",
    external_provider: "deskcomm_food",
    external_id: "sarah-test-key",
    contact_id: "contact-1",
    status: "pending",
    food_status: "accepted",
    payload: { source: "whatsapp", created_by: "sarah", conversation_id: "conv-1" },
    ...overrides,
  };
  let patch: Record<string, unknown> | null = null;
  const from = vi.fn((table: string) => {
    const builder: Record<string, unknown> = {};
    builder.select = vi.fn(() => builder);
    builder.eq = vi.fn(() => builder);
    builder.is = vi.fn(() => builder);
    builder.order = vi.fn(() => builder);
    builder.limit = vi.fn(() => builder);
    builder.insert = vi.fn(() => builder);
    builder.update = vi.fn((values: Record<string, unknown>) => {
      patch = values;
      updates.push(values);
      return builder;
    });
    builder.maybeSingle = vi.fn(async () => ({
      data:
        table === "orders"
          ? current
          : table === "channel_sessions"
            ? { id: "session-1" }
            : table === "conversations"
              ? { id: "conversation-1" }
              : null,
      error: null,
    }));
    builder.single = vi.fn(async () => ({
      data: { ...current, ...(patch ?? {}) },
      error: null,
    }));
    return builder;
  });
  return {
    client: { from },
    updates,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PATCH /api/v1/orders/[id]/status", () => {
  it("allows the CRM operator to move an internal order to preparation", async () => {
    const stub = makeSupabase();
    vi.mocked(requireRole).mockResolvedValue({
      ok: true,
      org: { orgId: "org-tortas", name: "Tortas Sandbox", role: "agent" },
    } as never);
    vi.mocked(createClient).mockResolvedValue(stub.client as never);

    const { PATCH } = await import("./route");
    const response = await PATCH(
      new NextRequest("http://localhost/api/v1/orders/internal-order-1/status", {
        method: "PATCH",
        body: JSON.stringify({ status: "preparing" }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: "internal-order-1" }) },
    );
    const body = (await response.json()) as { data: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(stub.updates).toMatchObject([{
      food_status: "preparing",
      food_status_updated_at: expect.any(String),
      status: "pending",
    }]);
    expect(body.data).toMatchObject({
      id: "internal-order-1",
      food_status: "preparing",
      payload: { source: "whatsapp", created_by: "sarah" },
    });
  });

  it("notifies the linked customer when a new order is accepted", async () => {
    const stub = makeSupabase({
      food_status: "new",
      payload: { fulfillment: "entrega" },
    });
    vi.mocked(requireRole).mockResolvedValue({
      ok: true,
      org: { orgId: "org-tortas", name: "Tortas Sandbox", role: "agent" },
    } as never);
    vi.mocked(createClient).mockResolvedValue(stub.client as never);
    vi.mocked(sendMessageHandler).mockResolvedValue({
      id: "status-message-1",
      status: "sent",
    } as never);

    const { PATCH } = await import("./route");
    const response = await PATCH(
      new NextRequest("http://localhost/api/v1/orders/internal-order-1/status", {
        method: "PATCH",
        body: JSON.stringify({ status: "accepted" }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: "internal-order-1" }) },
    );
    const body = (await response.json()) as { data: Record<string, unknown> };

    expect(response.status).toBe(200);
    expect(sendMessageHandler).toHaveBeenCalledTimes(1);
    expect(sendMessageHandler).toHaveBeenCalledWith(
      stub.client,
      expect.objectContaining({ organization_id: "org-tortas" }),
      expect.objectContaining({
        conversation_id: "conversation-1",
        type: "text",
        body: expect.stringContaining("Pedido confirmado"),
        metadata: expect.objectContaining({
          source: "food_order_status",
          order_id: "internal-order-1",
          food_status: "accepted",
        }),
      }),
    );
    expect(body.data.whatsapp_notification).toMatchObject({
      attempted: true,
      message_id: "status-message-1",
      message_status: "sent",
    });
  });
});
