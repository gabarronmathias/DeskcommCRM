import { describe, expect, it } from 'vitest';

import { buildInternalOrderPayload } from './runtime-repository';

describe('OMS payload produced by the Sarah order path', () => {
  it('persists the fulfillment value consumed by the OMS and the selected payment', () => {
    const payload = buildInternalOrderPayload({
      organizationId: 'tenant-test',
      contactId: 'contact-test',
      conversationId: 'conversation-test',
      idempotencyKey: 'idem-test',
      totalCents: 11990,
      partySize: 2,
      cartItems: [{
        externalProductId: 'product-test',
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
      fulfillment: 'delivery',
      deliveryAddress: 'Rua de Teste, 123, Centro, Jacareí',
      deliveryFeeCents: 500,
      paymentMethod: 'pix',
    });

    expect(payload).toMatchObject({
      fulfillment: 'entrega',
      address_notes: 'Rua de Teste, 123, Centro, Jacareí',
      delivery_fee_cents: 500,
      payment_method: 'pix',
      cash_change_needed: null,
      cash_change_for_cents: null,
      payment_status: 'not_collected',
      payment_recorded: false,
      total_cents: 11990,
      items: [{ name: 'Pizza Portuguesa Grande', quantity: 1, unit_price_cents: 11490 }],
    });
  });

  it('persists the customer\'s explicit cash change choice and amount for the OMS', () => {
    const payload = buildInternalOrderPayload({
      organizationId: 'tenant-test',
      contactId: 'contact-test',
      conversationId: 'conversation-test',
      idempotencyKey: 'idem-cash-test',
      totalCents: 13_790,
      partySize: 2,
      cartItems: [{
        externalProductId: 'product-test',
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11_490,
        modifiers: [],
      }],
      fulfillment: 'delivery',
      deliveryAddress: 'Rua de Teste, 123, Centro, Jacareí',
      deliveryFeeCents: 500,
      paymentMethod: 'cash',
      cashChangeNeeded: true,
      cashChangeForCents: 20_000,
    });

    expect(payload).toMatchObject({
      payment_method: 'cash',
      cash_change_needed: true,
      cash_change_for_cents: 20_000,
    });
  });
});
