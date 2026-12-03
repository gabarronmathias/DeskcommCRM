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
      total_cents: 11990,
      items: [{ name: 'Pizza Portuguesa Grande', quantity: 1, unit_price_cents: 11490 }],
    });
  });
});
