import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  authz: null as unknown,
  order: {
    id: "68f258a0-ccf7-4cb8-a155-c6a622af7a9a",
    organization_id: "d75edaf9-f8ed-4f9c-ad1d-e9cf3b7f8742",
    external_provider: "deskcomm_food",
    contact_id: "contact-1",
    status: "pending",
    food_status: "new",
    total_cents: 13290,
    payment_method: "pix",
    payload: { fulfillment: "retirada", payment_method: "pix", subtotal_cents: 13290, delivery_fee_cents: 0, items: [{ name: "Pizza Calabresa Grande", quantity: 1, unit_price_cents: 11490 }, { name: "Coca-Cola 2L", quantity: 1, unit_price_cents: 1800 }] },
  } as Record<string, unknown> | null,
  messages: [] as Array<Record<string, unknown>>,
  upload: vi.fn(),
  remove: vi.fn(),
  adminFrom: vi.fn(),
  storageFrom: vi.fn(() => ({ upload: vi.fn(), remove: vi.fn() })),
  audit: vi.fn(),
  requireRole: vi.fn(),
}));

vi.mock("@/lib/auth/require-role", () => ({ requireRole: state.requireRole }));
vi.mock("@/lib/audit", () => ({ audit: state.audit }));
vi.mock("@/lib/foodservice/athos/order-card", () => ({
  orderCardCaption: () => "Pedido registrado · Total R$ 132,90",
  orderCardFromOmsRecord: (order: Record<string, unknown>, organizationId: string) =>
    order.organization_id === organizationId ? { stage: "registered", orderId: order.id } : null,
  renderSarahOrderCardPng: async () => Buffer.from("png"),
}));
vi.mock("@/lib/foodservice/athos/order-card-retention", () => ({
  isSarahOrderCardStoragePath: (path: string, organizationId: string, conversationId: string, stage: string) =>
    path === `${organizationId}/${conversationId}/sarah-orders/68f258a0-ccf7-4cb8-a155-c6a622af7a9a-registered.png` && stage === "registered",
}));

function makeQuery(table: string) {
  let mode: "read" | "update" = "read";
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    contains: vi.fn(() => query),
    order: vi.fn(() => query),
    limit: vi.fn(() => query),
    update: vi.fn(() => { mode = "update"; return query; }),
    is: vi.fn(() => query),
    maybeSingle: vi.fn(async () => ({ data: table === "orders" ? state.order : mode === "update" ? { id: "message-1" } : null, error: null })),
    then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve({ data: state.messages, error: null }).then(resolve, reject),
  };
  return query;
}

state.adminFrom.mockImplementation((table: string) => makeQuery(table));
state.storageFrom.mockImplementation(() => ({ upload: state.upload, remove: state.remove }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: state.adminFrom, storage: { from: state.storageFrom } }) }));

import { POST } from "./route";

const organizationId = "d75edaf9-f8ed-4f9c-ad1d-e9cf3b7f8742";
const conversationId = "e0ebed0c-f2f6-4c30-8fd7-18df2e516819";
const orderId = "68f258a0-ccf7-4cb8-a155-c6a622af7a9a";
const storagePath = `${organizationId}/${conversationId}/sarah-orders/${orderId}-registered.png`;

function expiredMessage() {
  return {
    id: "message-1",
    organization_id: organizationId,
    conversation_id: conversationId,
    contact_id: "contact-1",
    type: "text",
    body: "Pedido registrado\nTotal R$ 132,90",
    media_storage_path: null,
    metadata: { sarah_order_card: { version: 1, stage: "registered", order_id: orderId, expired_at: "2026-12-10T00:00:00Z", expired_storage_path: storagePath } },
  };
}

describe("POST /api/v1/orders/[id]/card/regenerate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.authz = { ok: true, user: { id: "user-1" }, org: { orgId: organizationId, name: "Chopperia" } };
    state.order = {
      id: orderId, organization_id: organizationId, external_provider: "deskcomm_food", contact_id: "contact-1",
      status: "pending", food_status: "new", total_cents: 13290, payment_method: "pix", payload: {},
    };
    state.messages = [expiredMessage()];
    state.upload.mockResolvedValue({ error: null });
    state.remove.mockResolvedValue({ error: null });
    state.requireRole.mockResolvedValue(state.authz);
  });

  it("regenerates only the expired card from the active tenant OMS order and does not send externally", async () => {
    const response = await POST(new Request("https://crm.test") as never, { params: Promise.resolve({ id: orderId }) });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ data: { regenerated: true, external_send: false, order_id: orderId } });
    expect(state.adminFrom).toHaveBeenCalledWith("orders");
    expect(state.adminFrom).toHaveBeenCalledWith("messages");
    expect(state.storageFrom).toHaveBeenCalledWith("whatsapp-media");
    expect(state.upload.mock.calls[0]?.[0]).toMatch(new RegExp(`^${organizationId}/${conversationId}/sarah-orders/[0-9a-f-]{36}-registered\\.png$`));
    expect(state.upload.mock.calls[0]?.[1]).toEqual(Buffer.from("png"));
    expect(state.upload.mock.calls[0]?.[2]).toEqual({ contentType: "image/png", upsert: true });
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "message.card_regenerated", organizationId }));
  });

  it("does not access OMS or Storage when authorization fails", async () => {
    state.authz = { ok: false, response: new Response("forbidden", { status: 403 }) };
    state.requireRole.mockResolvedValue(state.authz);
    const response = await POST(new Request("https://crm.test") as never, { params: Promise.resolve({ id: orderId }) });
    expect(response.status).toBe(403);
    expect(state.adminFrom).not.toHaveBeenCalled();
    expect(state.storageFrom).not.toHaveBeenCalled();
  });

  it("fails closed if the order belongs to another tenant", async () => {
    state.order = { ...state.order!, organization_id: "00000000-0000-4000-8000-000000000000" };
    const response = await POST(new Request("https://crm.test") as never, { params: Promise.resolve({ id: orderId }) });
    expect(response.status).toBe(404);
    expect(state.storageFrom).not.toHaveBeenCalled();
  });

  it("is idempotent when another request already restored the renderer image", async () => {
    state.messages = [{
      ...expiredMessage(),
      type: "image",
      media_storage_path: storagePath,
      metadata: { sarah_order_card: { version: 1, stage: "registered", order_id: orderId } },
    }];
    const response = await POST(new Request("https://crm.test") as never, { params: Promise.resolve({ id: orderId }) });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ data: { regenerated: false, already_available: true } });
    expect(state.upload).not.toHaveBeenCalled();
    expect(state.audit).not.toHaveBeenCalled();
  });
});
