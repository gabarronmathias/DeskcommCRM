import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";

import { expireSarahOrderCards, isSarahOrderCardStoragePath } from "./order-card-retention";

const organizationId = "d75edaf9-f8ed-4f9c-ad1d-e9cf3b7f8742";
const conversationId = "e0ebed0c-f2f6-4c30-8fd7-18df2e516819";
const messageId = "528b94cc-d8c7-4aef-a728-8f2d32958809";
const path = `${organizationId}/${conversationId}/sarah-orders/68f258a0-ccf7-4cb8-a155-c6a622af7a9a-registered.png`;
const fallback = "Pedido registrado\n\nPizza R$ 120,00\nTotal: R$ 120,00";

const candidate = (storagePath = path) => ({
  message_id: messageId,
  organization_id: organizationId,
  conversation_id: conversationId,
  media_storage_path: storagePath,
  metadata: {
    sarah_order_card: {
      version: 1,
      stage: "registered",
      order_id: "68f258a0-ccf7-4cb8-a155-c6a622af7a9a",
      text_fallback_body: fallback,
    },
  },
  retention_reason: "accepted" as const,
});

function harness(options: { missingObject?: boolean; row?: ReturnType<typeof candidate> } = {}) {
  let converted = false;
  const updateCalls: Array<{ sql: string; values?: unknown[] }> = [];
  const query = vi.fn(async (sql: string, values?: unknown[]) => {
    if (sql.includes("from public.messages m")) {
      return { rows: converted ? [] : [options.row ?? candidate()], rowCount: converted ? 0 : 1 };
    }
    if (sql.includes("update public.messages")) {
      converted = true;
      updateCalls.push({ sql, values });
      return { rows: [{ id: messageId }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  const client = { query, release: vi.fn() };
  const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool;
  const remove = vi.fn(async () => ({ error: options.missingObject ? { message: "not found" } : null }));
  const list = vi.fn(async () => ({ data: [], error: null }));
  const storage = { from: vi.fn(() => ({ remove, list })) };
  const admin = { storage } as unknown as SupabaseClient;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { pool, client, query, updateCalls, remove, list, storage, admin, log };
}

const policy = {
  acceptedTtlMs: 86_400_000,
  abandonedTtlMs: 172_800_000,
  cancelledTtlMs: 86_400_000,
  batchSize: 10,
};

describe("Sarah order-card retention", () => {
  it("allows only renderer PNGs under the matching tenant and conversation", () => {
    expect(isSarahOrderCardStoragePath(path, organizationId, conversationId, "registered")).toBe(true);
    expect(isSarahOrderCardStoragePath(path, "00000000-0000-4000-8000-000000000000", conversationId, "registered")).toBe(false);
    expect(isSarahOrderCardStoragePath(`${organizationId}/${conversationId}/consumer-upload.png`, organizationId, conversationId, "registered")).toBe(false);
    expect(isSarahOrderCardStoragePath(`${organizationId}/${conversationId}/sarah-orders/nested/card.png`, organizationId, conversationId, "registered")).toBe(false);
    expect(isSarahOrderCardStoragePath(path.replace("registered.png", "awaiting_confirmation.png"), organizationId, conversationId, "registered")).toBe(false);
  });

  it("removes only the renderer object and preserves the CRM row as its text fallback", async () => {
    const h = harness();
    const now = new Date("2026-12-11T12:00:00.000Z");
    const result = await expireSarahOrderCards(h.pool, h.admin, policy, h.log, now);

    expect(result).toEqual({ deleted: 1, accepted: 1, abandoned: 0, cancelled: 0 });
    expect(h.storage.from).toHaveBeenCalledWith("whatsapp-media");
    expect(h.remove).toHaveBeenCalledWith([path]);
    expect(h.updateCalls).toHaveLength(1);
    expect(h.updateCalls[0]?.sql).toContain("set type = 'text'");
    expect(h.updateCalls[0]?.sql).toContain("media_storage_path = null");
    expect(h.updateCalls[0]?.sql).toContain("where organization_id = $1");
    expect(h.updateCalls[0]?.sql).toContain("and conversation_id = $2");
    const select = h.query.mock.calls.find(([sql]) => sql.includes("from public.messages m"))?.[0] ?? "";
    expect(select).toContain("'accepted', 'preparing', 'ready', 'out_for_delivery', 'completed'");
    expect(select).toContain("food_status_updated_at");
    expect(h.updateCalls[0]?.values).toEqual([organizationId, conversationId, messageId, path, fallback, now, "accepted"]);
    expect(h.updateCalls[0]?.sql).not.toContain("delete from public.orders");
  });

  it("retries idempotently when Storage confirms the object is already absent", async () => {
    const h = harness({ missingObject: true });
    const result = await expireSarahOrderCards(h.pool, h.admin, policy, h.log, new Date("2026-12-11T12:00:00.000Z"));
    expect(result.deleted).toBe(1);
    expect(h.list).toHaveBeenCalledWith(`${organizationId}/${conversationId}/sarah-orders`, {
      limit: 100,
      search: path.split("/").at(-1),
    });
    expect(h.updateCalls).toHaveLength(1);
  });

  it("fails closed for a path that is not under this message's renderer namespace", async () => {
    const h = harness({ row: candidate(`${organizationId}/${conversationId}/customer-photo.png`) });
    const result = await expireSarahOrderCards(h.pool, h.admin, policy, h.log, new Date("2026-12-11T12:00:00.000Z"));
    expect(result.deleted).toBe(0);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.updateCalls).toHaveLength(0);
    expect(h.log.warn).toHaveBeenCalled();
  });

  it("uses the configured 24h, 48h and 24h cutoffs in order", async () => {
    const h = harness();
    const now = new Date("2026-12-11T12:00:00.000Z");
    await expireSarahOrderCards(h.pool, h.admin, policy, h.log, now);
    const select = h.query.mock.calls.find(([sql]) => sql.includes("from public.messages m"));
    expect(select?.[1]).toEqual([
      new Date(now.getTime() - 86_400_000),
      new Date(now.getTime() - 86_400_000),
      new Date(now.getTime() - 172_800_000),
    ]);
  });

  it("does not expire a registered card while the order is not accepted by the team", async () => {
    const h = harness();
    const now = new Date("2026-12-11T12:00:00.000Z");
    await expireSarahOrderCards(h.pool, h.admin, policy, h.log, now);
    const select = h.query.mock.calls.find(([sql]) => sql.includes("from public.messages m"))?.[0] ?? "";
    expect(select).toContain("else false");
    expect(select).toContain("'accepted', 'preparing', 'ready', 'out_for_delivery', 'completed'");
  });
});
