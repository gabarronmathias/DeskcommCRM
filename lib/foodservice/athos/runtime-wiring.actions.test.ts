import { beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { AthosCatalog } from './athos-catalog';
import { emptyAthosOrderSnapshot } from './order-state';

const fixture = vi.hoisted(() => ({
  catalog: {
    tenantSlug: 'chopperia-do-gordo',
    tenantDisplayName: 'Chopperia do Gordo',
    tenantCurrency: 'BRL',
    freeShippingThresholdCents: null,
    whatsappNumber: null,
    categories: [{ id: 'pizza', name: 'Pizzas', slug: 'pizzas', description: null }],
    products: [{
      id: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c',
      categoryId: 'pizza',
      name: 'Pizza Portuguesa Grande',
      slug: 'pizza-portuguesa-grande',
      priceCents: 11490,
      description: null,
      emoji: null,
      modifierGroups: [],
    }],
  } as AthosCatalog,
  snapshot: {} as ReturnType<typeof emptyAthosOrderSnapshot>,
  persist: vi.fn(async (_deps: unknown, snapshot: unknown) => snapshot),
  createOrder: vi.fn(),
}));

vi.mock('./runtime-repository', () => ({
  computeIdempotencyKeyFromConversation: vi.fn(),
  createInternalCrmOrder: fixture.createOrder,
  loadAthosSnapshotFromMetadata: vi.fn(async () => fixture.snapshot),
  makePgOrderMirrorClient: vi.fn(),
  persistAthosSnapshot: fixture.persist,
  persistPartySize: vi.fn(),
  resolveConfiguredOrderProvider: vi.fn(),
  readAthosCatalogForTenant: vi.fn(async () => fixture.catalog),
  loadFoodserviceOperationSettings: vi.fn(async () => ({
    service_areas: [], delivery_enabled: true, pickup_enabled: true,
    payment_methods: ['pix', 'cash', 'credit_card', 'debit_card'],
  })),
}));

import { runFoodserviceAction } from './runtime-wiring';

const deps = {
  pool: {} as pg.Pool,
  organizationId: 'tenant-chopperia',
  contactId: 'contact-1',
  conversationId: 'conversation-1',
  tenantSlug: 'chopperia-do-gordo',
};

describe('Sarah foodservice structured actions', () => {
  beforeEach(() => {
    fixture.snapshot = emptyAthosOrderSnapshot();
    fixture.persist.mockClear();
    fixture.createOrder.mockClear();
  });

  it('returns matching catalog data and records catalog price on cart mutation', async () => {
    const search = await runFoodserviceAction(deps, { action: 'search_catalog', query: 'Portuguesa' });
    expect(search).toMatchObject({ ok: true, data: { total: 1 } });

    const added = await runFoodserviceAction(deps, {
      action: 'add_item', productId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c', quantity: 1,
    });
    expect(added).toMatchObject({ ok: true, data: { cart_items: [{ unitPriceCents: 11490 }] } });
  });

  it('does not accept model supplied confirmation without explicit customer confirmation', async () => {
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'awaiting_confirmation',
      cartItems: [{
        externalProductId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c',
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
      fulfillment: 'pickup',
      paymentMethod: 'pix',
    };

    const result = await runFoodserviceAction(deps, { action: 'confirm_order' }, 'quero entrega');

    expect(result).toEqual({ ok: false, error: { code: 'explicit_confirmation_required' } });
    expect(fixture.createOrder).not.toHaveBeenCalled();
  });
});

