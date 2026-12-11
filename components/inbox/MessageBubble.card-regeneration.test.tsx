import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/lib/api/client", () => ({ apiClient: { post: mocks.post } }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));

import type { Message } from "@/lib/types/messaging";
import { MessageBubble } from "./MessageBubble";

const message = {
  id: "528b94cc-d8c7-4aef-a728-8f2d32958809",
  organization_id: "d75edaf9-f8ed-4f9c-ad1d-e9cf3b7f8742",
  conversation_id: "e0ebed0c-f2f6-4c30-8fd7-18df2e516819",
  contact_id: "contact-1",
  channel_session_id: "session-1",
  external_id: "meta-1",
  type: "text",
  direction: "outbound",
  status: "sent",
  ack: 2,
  error_code: null,
  error_message: null,
  body: "Pedido registrado\nTotal R$ 132,90",
  media_url: null,
  media_mime: null,
  media_size_bytes: null,
  media_storage_path: null,
  sent_via: "ai",
  sent_by_user_id: null,
  sent_at: "2026-12-10T12:00:00.000Z",
  delivered_at: null,
  read_at: null,
  metadata: {
    sarah_order_card: {
      version: 1,
      stage: "registered",
      order_id: "68f258a0-ccf7-4cb8-a155-c6a622af7a9a",
      expired_at: "2026-12-11T12:00:00.000Z",
      expired_storage_path: "d75edaf9-f8ed-4f9c-ad1d-e9cf3b7f8742/e0ebed0c-f2f6-4c30-8fd7-18df2e516819/sarah-orders/68f258a0-ccf7-4cb8-a155-c6a622af7a9a-registered.png",
    },
  },
  edited_at: null,
  revoked_at: null,
  created_at: "2026-12-10T12:00:00.000Z",
} as Message;

describe("MessageBubble card regeneration action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.post.mockResolvedValue({ data: { regenerated: true, external_send: false } });
  });

  it("offers regeneration for an expired renderer card and refreshes local history", async () => {
    const onCardRegenerated = vi.fn();
    render(<MessageBubble message={message} canRegenerateCards onCardRegenerated={onCardRegenerated} />);
    fireEvent.click(screen.getByRole("button", { name: "Regenerar imagem do pedido" }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(
      "/api/v1/orders/68f258a0-ccf7-4cb8-a155-c6a622af7a9a/card/regenerate",
      {},
      { retry: false },
    ));
    await waitFor(() => expect(onCardRegenerated).toHaveBeenCalledOnce());
    expect(mocks.success).toHaveBeenCalledWith("Card restaurado no histórico. Nenhuma mensagem foi enviada ao cliente.");
  });

  it("does not expose regeneration to a user without the manager permission", () => {
    render(<MessageBubble message={message} canRegenerateCards={false} />);
    expect(screen.queryByRole("button", { name: "Regenerar imagem do pedido" })).toBeNull();
  });
});
