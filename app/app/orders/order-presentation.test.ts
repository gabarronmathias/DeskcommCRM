import { describe, expect, it } from "vitest";

import {
  elapsedSince,
  modifierLabel,
  orderPresentation,
  sortOrdersByAge,
} from "./order-presentation";

const baseOrder = {
  id: "order-1",
  external_id: "food-order-00001234",
  ordered_at: "2026-12-11T18:00:00.000Z",
  total_cents: 23_990,
  payment_method: "cash",
  payload: {
    fulfillment: "entrega",
    delivery_city: "Jacareí",
    delivery_neighborhood: "Centro",
    address_notes: "Rua das Flores, 42, ap. 12; referência: portão azul",
    subtotal_cents: 21_990,
    delivery_fee_cents: 2_000,
    discount_cents: 0,
    payment_status: "not_collected",
    payment_recorded: false,
    cash_change_needed: true,
    cash_change_for_cents: 30_000,
    notes: "Tocar a campainha do lado esquerdo.",
    items: [{ product_id: "pizza-1", name: "Portuguesa Grande", notes: ["Sem cebola"] }],
  },
  food_order_items: [
    {
      id: "item-1",
      product_id: "pizza-1",
      product_name_snapshot: "Portuguesa Grande",
      unit_price_cents: 21_990,
      quantity: 1,
      line_total_cents: 21_990,
      selected_modifiers: [],
      added_via_recommendation: false,
      recommendation_rule_id: null,
    },
  ],
};

describe("apresentação operacional do OMS", () => {
  it("expõe número, endereço, observações, pagamento, troco e valores sem recalcular o total autoritativo", () => {
    expect(orderPresentation(baseOrder)).toMatchObject({
      orderNumber: "#00001234",
      fulfillment: "delivery",
      addressLines: ["Rua das Flores, 42, ap. 12; referência: portão azul", "Centro", "Jacareí"],
      orderNotes: ["Tocar a campainha do lado esquerdo."],
      itemNotes: { "item-1": ["Sem cebola"] },
      subtotalCents: 21_990,
      deliveryFeeCents: 2_000,
      discountCents: null,
      paymentMethodLabel: "Dinheiro",
      paymentStatusLabel: "Aguardando recebimento",
      cashChangeNeeded: true,
      cashChangeCents: 30_000,
    });
    expect(orderPresentation(baseOrder).totalCents).toBe(23_990);
  });

  it("marca informações ausentes sem inferir endereço, pagamento ou troco", () => {
    const result = orderPresentation({
      ...baseOrder,
      payment_method: "pix",
      payload: { fulfillment: "delivery" },
      food_order_items: [],
    });

    expect(result.addressLines).toEqual([]);
    expect(result.deliveryFeeCents).toBeNull();
    expect(result.discountCents).toBeNull();
    expect(result.paymentStatusLabel).toBe("Não informado");
    expect(result.cashChangeCents).toBeNull();
    expect(result.subtotalCents).toBe(0);
  });

  it("não ocupa espaço no card quando o desconto registrado é zero", () => {
    expect(
      orderPresentation({
        ...baseOrder,
        payload: { fulfillment: "pickup", discount_cents: 0 },
      }).discountCents,
    ).toBeNull();
  });

  it("apresenta quando o consumidor informou que não precisa de troco", () => {
    const result = orderPresentation({
      ...baseOrder,
      payload: { ...baseOrder.payload, cash_change_needed: false, cash_change_for_cents: null },
    });

    expect(result.cashChangeNeeded).toBe(false);
    expect(result.cashChangeCents).toBeNull();
    expect(result.cashChangeNeedsClarification).toBe(false);
  });

  it("separa endereço estruturado e sinaliza troco não informado apenas para dinheiro", () => {
    const result = orderPresentation({
      ...baseOrder,
      payload: {
        fulfillment: "entrega",
        address_notes:
          'FOOD_DELIVERY_V1:{"city":"Jacareí","neighborhood":"Centro","notes":"Rua Central, 10, casa 2; referência: portão azul"}',
      },
    });

    expect(result.addressLines).toEqual([
      "Rua Central, 10, casa 2; referência: portão azul",
      "Centro",
      "Jacareí",
    ]);
    expect(result.cashChangeNeedsClarification).toBe(true);
  });

  it("ordena a fila ativa do pedido mais antigo para o mais novo", () => {
    const sorted = sortOrdersByAge([
      { id: "newer", ordered_at: "2026-12-11T18:10:00.000Z" },
      { id: "older", ordered_at: "2026-12-11T17:40:00.000Z" },
      { id: "middle", ordered_at: "2026-12-11T18:00:00.000Z" },
    ]);

    expect(sorted.map((order) => order.id)).toEqual(["older", "middle", "newer"]);
  });

  it("mostra o tempo decorrido em vez de deixar pedidos antigos sem sinalização", () => {
    expect(elapsedSince("2026-12-11T18:00:00.000Z", Date.parse("2026-12-11T18:12:00.000Z"))).toBe(
      "há 12 min",
    );
    expect(elapsedSince("2026-12-11T18:11:50.000Z", Date.parse("2026-12-11T18:12:10.000Z"))).toBe(
      "há menos de 1 min",
    );
  });

  it("apresenta preço de modificadores nos formatos persistidos camelCase e snake_case", () => {
    expect(modifierLabel({ name: "Borda recheada", priceDeltaCents: 1_500 })).toBe(
      "Borda recheada (+R$ 15,00)",
    );
    expect(modifierLabel({ name: "Sem cebola", price_delta_cents: 0 })).toBe("Sem cebola");
    expect(modifierLabel({ name: "Remover adicional", price_delta_cents: -250 })).toBe(
      "Remover adicional (−R$ 2,50)",
    );
  });
});
