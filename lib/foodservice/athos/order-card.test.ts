import { describe, expect, it } from "vitest";

import { orderCardFromFoodserviceActionResult, orderCardFromRuntimeData, orderCardTextFallback, renderSarahOrderCardPng, renderSarahOrderCardSvg } from "./order-card";

const cart = [
  { productName: "Pizza Calabresa Grande", quantity: 1, unitPriceCents: 11490, modifiers: [], notes: [] },
  { productName: "Coca-Cola 2L", quantity: 1, unitPriceCents: 1800, modifiers: [], notes: [] },
];

describe("Sarah order cards", () => {
  it("renders the pre-confirmation card from the server cart snapshot and authoritative prices", async () => {
    const data = orderCardFromRuntimeData({
      cart_items: cart, subtotal_cents: 13290, delivery_fee_cents: 0, fulfillment: "pickup",
      payment_method: "pix", checkout_ready: true,
    }, "awaiting_confirmation", "Chopperia do Gordo");

    expect(data).not.toBeNull();
    expect(data?.totalCents).toBe(13290);
    expect(orderCardTextFallback(data!)).toMatch(/Total: R\$\s*132,90/);
    expect(orderCardTextFallback(data!)).not.toContain("Taxa de entrega");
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
      payment_method: "pix", order_created: true, oms_status: "pending", payment_status: "not_collected",
    }, "registered", "Chopperia do Gordo");
    expect(registered).toMatchObject({ stage: "registered", orderStatus: "pending", paymentStatus: "not_collected", totalCents: 13290 });
    expect(orderCardTextFallback(registered!)).toContain("Status do pagamento: Não coletado");
    const svg = renderSarahOrderCardSvg(registered!);
    expect(svg).toContain("Coca-Cola 2L");
    expect(svg).toContain('role="img" aria-label="Status do pedido registrado com confirmação verde"');
    expect(svg).toContain('font-size="34"');
    expect(Number(svg.match(/<svg[^>]+height="(\d+)"/)?.[1])).toBeLessThan(1000);
    const subtotalY = Number(svg.match(/<text x="80" y="(\d+)"[^>]*>Subtotal/)?.[1]);
    const totalBandY = Number(svg.match(/<rect x="64" y="(\d+)" width="952" height="92"/)?.[1]);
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

