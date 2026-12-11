import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { audit } from "@/lib/audit";
import { fail, ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  orderCardCaption,
  orderCardFromOmsRecord,
  renderSarahOrderCardPng,
} from "@/lib/foodservice/athos/order-card";
import { isSarahOrderCardStoragePath } from "@/lib/foodservice/athos/order-card-retention";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

/** Rebuilds an expired Sarah card in CRM history from the tenant's OMS snapshot. It never sends externally. */
export async function POST(_request: NextRequest, context: RouteContext): Promise<Response> {
  const requestId = randomUUID();
  const { id: orderId } = await context.params;
  const authz = await requireRole("manager", { requestId, resource: "sarah_order_cards" });
  if (!authz.ok) return authz.response;
  const organizationId = authz.org.orgId;
  const admin = createAdminClient();

  const { data: order, error: orderError } = await admin
    .from("orders")
    .select("id, organization_id, external_provider, external_id, contact_id, status, food_status, total_cents, payment_method, payload")
    .eq("id", orderId)
    .eq("organization_id", organizationId)
    .eq("external_provider", "deskcomm_food")
    .maybeSingle();
  if (orderError) return fail("internal_error", "Não foi possível carregar o pedido.", 500, { requestId });
  if (!order || !order.contact_id) return fail("not_found", "Pedido não encontrado nesta organização.", 404, { requestId });
  if (order.organization_id !== organizationId || order.external_provider !== "deskcomm_food") {
    return fail("not_found", "Pedido não encontrado nesta organização.", 404, { requestId });
  }

  const card = orderCardFromOmsRecord(order as unknown as Record<string, unknown>, organizationId, authz.org.name);
  if (!card) return fail("validation_failed", "Os dados originais do pedido não permitem reconstruir um card íntegro.", 422, { requestId });

  const { data: candidates, error: messageError } = await admin
    .from("messages")
    .select("id, organization_id, conversation_id, contact_id, type, body, media_storage_path, metadata")
    .eq("organization_id", organizationId)
    .eq("contact_id", order.contact_id)
    .eq("direction", "outbound")
    .contains("metadata", { sarah_order_card: { version: 1, stage: "registered", order_id: orderId } })
    .order("created_at", { ascending: false })
    .limit(20);
  if (messageError) return fail("internal_error", "Não foi possível localizar o card original.", 500, { requestId });

  const expiredMessage = candidates?.find((candidate) => {
    const metadata = candidate.metadata as Record<string, unknown> | null;
    const cardMetadata = metadata?.sarah_order_card as Record<string, unknown> | undefined;
    return candidate.type === "text" && !candidate.media_storage_path &&
      typeof cardMetadata?.expired_at === "string" &&
      typeof cardMetadata.expired_storage_path === "string" &&
      isSarahOrderCardStoragePath(cardMetadata.expired_storage_path, organizationId, candidate.conversation_id, "registered");
  });
  if (!expiredMessage) {
    const existing = candidates?.find((candidate) => candidate.type === "image" &&
      typeof candidate.media_storage_path === "string" &&
      isSarahOrderCardStoragePath(candidate.media_storage_path, organizationId, candidate.conversation_id, "registered"));
    if (existing) return ok({ message_id: existing.id, order_id: orderId, regenerated: false, already_available: true, external_send: false }, { requestId });
    return fail("not_found", "Não há um card expirado deste pedido para regenerar.", 404, { requestId });
  }

  const message = expiredMessage;
  const metadata = message.metadata as Record<string, unknown>;
  const oldCardMetadata = metadata.sarah_order_card as Record<string, unknown>;
  const expiredStoragePath = oldCardMetadata.expired_storage_path as string;
  const storagePath = `${organizationId}/${message.conversation_id}/sarah-orders/${randomUUID()}-registered.png`;
  const now = new Date().toISOString();
  let png: Buffer;
  try {
    png = await renderSarahOrderCardPng(card);
    const { error } = await admin.storage.from("whatsapp-media").upload(storagePath, png, {
      contentType: "image/png",
      upsert: true,
    });
    if (error) throw new Error(error.message);
  } catch {
    const { error: cleanupError } = await admin.storage.from("whatsapp-media").remove([storagePath]);
    if (cleanupError) console.error("[sarah-card] cleanup após falha de geração/upload falhou", cleanupError.message);
    return fail("internal_error", "Não foi possível gerar o card do pedido.", 500, { requestId });
  }

  const nextCardMetadata: Record<string, unknown> = { ...oldCardMetadata, regenerated_at: now };
  delete nextCardMetadata.expired_at;
  delete nextCardMetadata.retention_reason;
  delete nextCardMetadata.expired_storage_path;
  const { data: updated, error: updateError } = await admin
    .from("messages")
    .update({
      type: "image",
      body: orderCardCaption(card),
      media_url: null,
      media_mime: "image/png",
      media_size_bytes: png.byteLength,
      media_storage_path: storagePath,
      metadata: { ...metadata, sarah_order_card: nextCardMetadata },
    })
    .eq("id", message.id)
    .eq("organization_id", organizationId)
    .eq("conversation_id", message.conversation_id)
    .eq("type", "text")
    .is("media_storage_path", null)
    .contains("metadata", { sarah_order_card: {
      version: 1,
      stage: "registered",
      order_id: orderId,
      expired_at: oldCardMetadata.expired_at,
      expired_storage_path: expiredStoragePath,
    } })
    .select("id")
    .maybeSingle();
  if (updateError || !updated) {
    const { error: cleanupError } = await admin.storage.from("whatsapp-media").remove([storagePath]);
    if (cleanupError) console.error("[sarah-card] cleanup de PNG não referenciado falhou", cleanupError.message);
    return fail("conflict", "O histórico mudou durante a regeneração. Recarregue o pedido e tente novamente.", 409, { requestId });
  }

  void audit({
    action: "message.card_regenerated",
    actorUserId: authz.user.id,
    organizationId,
    resourceType: "message",
    resourceId: message.id,
    requestId,
    metadata: { order_id: orderId, regenerated_from: "tenant_oms", external_send: false },
  });

  return ok({ message_id: message.id, order_id: orderId, regenerated: true, external_send: false }, { requestId });
}
