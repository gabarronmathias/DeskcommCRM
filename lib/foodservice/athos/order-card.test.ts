import { describe, expect, it, vi } from "vitest";

import { decideSpinning, hashNormalized, normalizeCopy } from "@/lib/agent-engine/spinning/engine";
import { SPINNING_DEFAULTS } from "@/lib/agent-engine/spinning/defaults";
import { orderCardFingerprint, orderCardFromFoodserviceActionResult, orderCardFromOmsRecord, orderCardFromRuntimeData, orderCardTextFallback, prepareSarahOrderCardWithinLimit, renderSarahOrderCardPng, renderSarahOrderCardSvg, shouldSendSarahOrderCardAutomatically } from "./order-card";

const cart = [
  { productName: "Pizza Calabresa Grande", quantity: 1, unitPriceCents: 11490, modifiers: [], notes: [] },
  { productName: "Coca-Cola 2L", quantity: 1, unitPriceCents: 1800, modifiers: [], notes: [] },
];

describe("Sarah order cards", () => {
  it("keeps automatic card sends disabled so the normal textual reply path remains active", () => {
    expect(shouldSendSarahOrderCardAutomatically(true)).toBe(false);
    expect(shouldSendSarahOrderCardAutomatically(false)).toBe(false);
  });

  it("guards the Sarah-authored response rather than repeating the structured order snapshot", () => {
    const card = orderCardFromRuntimeData({
      cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup",
      payment_method: "pix", checkout_ready: true,
    }, "awaiting_confirmation", "Chopperia do Gordo")!;
    const normalizedSummary = normalizeCopy(orderCardTextFallback(card));
    const recentCopies = Array.from({ length: 2 }, () => ({
      normalizedText: normalizedSummary,
      normalizedHash: hashNormalized(normalizedSummary),
    }));

    expect(decideSpinning({ candidate: normalizedSummary, window: recentCopies, knobs: SPINNING_DEFAULTS }))
      .toMatchObject({ allow: false, code: "mass_identical" });
    expect(decideSpinning({
      candidate: "Perfeito, deixei retirada e Pix anotados. Confira o resumo e me confirme se estiver tudo certo.",
      window: recentCopies,
      knobs: SPINNING_DEFAULTS,
    })).toEqual({ allow: true });
  });

  it("returns a bounded timeout so card preparation can immediately use the text response", async () => {
    vi.useFakeTimers();
    try {
      const onTimeout = vi.fn();
      const pending = prepareSarahOrderCardWithinLimit(() => new Promise<never>(() => {}), onTimeout, 1500);
      await vi.advanceTimersByTimeAsync(1500);
      await expect(pending).resolves.toEqual({ status: "timed_out" });
      expect(onTimeout).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("converts render or storage errors into a text-fallback result", async () => {
    await expect(prepareSarahOrderCardWithinLimit(async () => {
      throw new Error("storage unavailable");
    }, () => {}, 1500)).resolves.toEqual({ status: "failed", errorName: "Error" });
  });

  it("renders the pre-confirmation card from the server cart snapshot and authoritative prices", async () => {
    const data = orderCardFromRuntimeData({
      cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup",
      payment_method: "pix", checkout_ready: true,
    }, "awaiting_confirmation", "Chopperia do Gordo");

    expect(data).not.toBeNull();
    expect(data?.totalCents).toBe(13290);
    expect(orderCardTextFallback(data!)).toMatch(/Total: R\$\s*132,90/);
    expect(orderCardTextFallback(data!)).not.toContain("Taxa de entrega");
    expect(orderCardFingerprint(data!)).toMatch(/^[a-f0-9]{64}$/);
    expect(renderSarahOrderCardSvg(data!)).toContain("Pizza Calabresa Grande");
    expect(renderSarahOrderCardSvg(data!)).toContain('font-family="DejaVu Sans, sans-serif"');
    const png = await renderSarahOrderCardPng(data!);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it("requires successful OMS persistence and real order/payment status for the registered card", async () => {
    const incomplete = orderCardFromRuntimeData({
      cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup",
      payment_method: "pix", order_created: true,
    }, "registered", "Chopperia do Gordo");
    expect(incomplete).toBeNull();

    const registered = orderCardFromRuntimeData({
      cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup",
      payment_method: "pix", order_created: true, order_id: "b3f38ca8-a4dc-4c21-9621-67f113dc22b1", oms_status: "pending", payment_status: "not_collected",
    }, "registered", "Chopperia do Gordo");
    expect(registered).toMatchObject({ stage: "registered", orderStatus: "pending", paymentStatus: "not_collected", totalCents: 13290 });
    expect(orderCardTextFallback(registered!)).toContain("Status do pagamento: Não coletado");
    const svg = renderSarahOrderCardSvg(registered!);
    expect(svg).toContain("Coca-Cola 2L");
    expect(svg).toContain('role="img" aria-label="Status do pedido registrado com confirmação verde"');
    expect(svg).toContain('font-size="48"');
    expect(svg).toContain('font-size="64"');
    expect(Number(svg.match(/<svg[^>]+height="(\d+)"/)?.[1])).toBeLessThan(1300);
    const subtotalY = Number(svg.match(/<text x="80" y="(\d+)"[^>]*>Subtotal/)?.[1]);
    const totalBandY = Number(svg.match(/<rect x="64" y="(\d+)" width="952" height="110"/)?.[1]);
    expect(totalBandY).toBeGreaterThan(subtotalY + 20);
    const png = await renderSarahOrderCardPng(registered!);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  it("does not render a pre-confirmation card until checkout is complete", () => {
    expect(orderCardFromRuntimeData({ cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup", payment_method: "pix", checkout_ready: false }, "awaiting_confirmation", "Chopperia do Gordo")).toBeNull();
  });

  it("uses the authoritative add-item snapshot for the visual summary when checkout is ready", () => {
    const result = orderCardFromFoodserviceActionResult("add_item", {
      ok: true,
      data: {
        cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup",
        payment_method: "pix", checkout_ready: true,
      },
    }, "Chopperia do Gordo");

    expect(result).toMatchObject({ stage: "awaiting_confirmation", totalCents: 13290 });
    expect(result?.items.map((item) => item.name)).toEqual(["Pizza Calabresa Grande", "Coca-Cola 2L"]);
  });

  it("regenerates a registered card only from the matching tenant's original OMS snapshot", async () => {
    const order = {
      id: "b3f38ca8-a4dc-4c21-9621-67f113dc22b1",
      organization_id: "d75edaf9-f8ed-4f9c-ad1d-e9cf3b7f8742",
      external_provider: "deskcomm_food",
      status: "pending",
      total_cents: 13290,
      payment_method: "pix",
      payload: {
        fulfillment: "retirada",
        payment_method: "pix",
        subtotal_cents: 13290,
        delivery_fee_cents: 0,
        items: [
          { name: "Pizza Calabresa Grande", quantity: 1, unit_price_cents: 11490, modifiers: [], notes: [], line_total_cents: 11490 },
          { name: "Coca-Cola 2L", quantity: 1, unit_price_cents: 1800, modifiers: [], notes: [], line_total_cents: 1800 },
        ],
      },
    };
    const card = orderCardFromOmsRecord(order, order.organization_id, "Chopperia do Gordo");
    expect(card).toMatchObject({ stage: "registered", orderId: order.id, totalCents: 13290, paymentMethod: "pix", fulfillment: "pickup" });
    expect(card?.items.map((item) => item.name)).toEqual(["Pizza Calabresa Grande", "Coca-Cola 2L"]);
    const png = await renderSarahOrderCardPng(card!);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(orderCardFromOmsRecord(order, "00000000-0000-4000-8000-000000000000", "Outro tenant")).toBeNull();
    expect(orderCardFromOmsRecord({ ...order, total_cents: 999 }, order.organization_id, "Chopperia do Gordo")).toBeNull();
  });

  it("keeps text as the path when cart changes are incomplete or fail", () => {
    const incomplete = { ok: true, data: {
      cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup",
      payment_method: "pix", checkout_ready: false,
    } };
    expect(orderCardFromFoodserviceActionResult("add_item", incomplete, "Chopperia do Gordo")).toBeNull();
    expect(orderCardFromFoodserviceActionResult("set_quantity", { ok: false }, "Chopperia do Gordo")).toBeNull();
    expect(orderCardFromFoodserviceActionResult("search_catalog", { ok: true, data: {} }, "Chopperia do Gordo")).toBeNull();
  });
});

