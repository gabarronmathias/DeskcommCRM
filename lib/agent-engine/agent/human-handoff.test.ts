import { describe, expect, it } from 'vitest';
import { emptyAthosOrderSnapshot } from '../../foodservice/athos/order-state';
import { shouldDeferHandoffForIncompleteDeliveryAddress } from './human-handoff';

describe('handoff during delivery checkout', () => {
  it('keeps an incomplete or corrected delivery address in the automated flow', () => {
    const snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout' as const,
      fulfillment: 'delivery' as const,
      cartItems: [{
        externalProductId: 'product-1',
        productName: 'Produto do catálogo',
        quantity: 1,
        unitPriceCents: 1000,
        modifiers: [],
      }],
      deliveryAddress: 'Rua Exemplo, 10, Bairro Califórnia',
      deliveryAddressDraft: {
        street: 'Rua Exemplo, 10',
        neighborhood: 'Califórnia',
        city: null,
        additionalDetails: [],
      },
    };

    expect(shouldDeferHandoffForIncompleteDeliveryAddress(snapshot, undefined)).toBe(true);
  });

  it('allows an explicit exceptional policy basis and does not defer a validated address', () => {
    const snapshot = {
      ...emptyAthosOrderSnapshot(),
      fulfillment: 'delivery' as const,
      cartItems: [{
        externalProductId: 'product-1',
        productName: 'Produto do catálogo',
        quantity: 1,
        unitPriceCents: 1000,
        modifiers: [],
      }],
      deliveryAddress: 'Rua Exemplo, 10, Bairro Centro, Jacareí',
      deliveryCity: 'Jacareí',
      deliveryNeighborhood: 'Centro',
      deliveryFeeCents: 0,
    };

    expect(shouldDeferHandoffForIncompleteDeliveryAddress(snapshot, 'serious_complaint')).toBe(false);
    expect(shouldDeferHandoffForIncompleteDeliveryAddress(snapshot, undefined)).toBe(false);
  });
});
