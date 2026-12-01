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
    recommendationRules: [],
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
    fixture.catalog = {
      ...fixture.catalog,
      recommendationRules: [],
    };
    fixture.snapshot = emptyAthosOrderSnapshot();
    fixture.persist.mockClear();
    fixture.createOrder.mockClear();
  });

  it('returns matching catalog data and records catalog price on cart mutation', async () => {
    const search = await runFoodserviceAction(deps, { action: 'search_catalog', query: 'Portuguesa' });
    expect(search).toMatchObject({ ok: true, data: { total: 1 } });
    const recommendation = await runFoodserviceAction(deps, {
      action: 'recommend_products',
      query: 'Portuguesa',
      excludeProductIds: ['2e3e4760-467e-4b01-85d3-0b40ffb6cd2c'],
    });
    expect(recommendation).toMatchObject({ ok: true, data: { total: 0, products: [] } });

    const added = await runFoodserviceAction(deps, {
      action: 'add_item', productId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c', quantity: 1,
    });
    expect(added).toMatchObject({ ok: true, data: { cart_items: [{ unitPriceCents: 11490 }] } });
  });

  it('returns specific recommendations only from active tenant rules and current cart products', async () => {
    const pizzaId = fixture.catalog.products[0]!.id;
    const sodaId = '9d6e20a1-f611-4c9d-8d83-36a9889a9d72';
    fixture.catalog = {
      ...fixture.catalog,
      products: [...fixture.catalog.products.filter((product) => product.id !== '9d6e20a1-f611-4c9d-8d83-36a9889a9d72'), {
        id: sodaId,
        categoryId: 'drinks',
        name: 'Guaraná 2L',
        slug: 'guarana-2l',
        priceCents: 1200,
        description: null,
        emoji: null,
        modifierGroups: [],
      }],
      recommendationRules: [{
        id: 'rule-pizza-soda',
        kind: 'cross_sell',
        name: 'Pizza com bebida',
        triggerProductId: pizzaId,
        recommendedProductId: sodaId,
        thresholdCents: null,
        priority: 10,
        benefit: null,
      }],
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      cartItems: [{
        externalProductId: pizzaId,
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
    };

    const result = await runFoodserviceAction(deps, { action: 'recommend_products', query: 'acompanhar' });

    expect(result).toMatchObject({
      ok: true,
      data: {
        recommendation_rules_present: true,
        cart_context: { product_ids: [pizzaId], subtotal_cents: 11490 },
        recommendations: [{
          rule_id: 'rule-pizza-soda',
          kind: 'cross_sell',
          trigger_product_id: pizzaId,
          product: { id: sodaId, name: 'Guaraná 2L', price_cents: 1200, available: true },
        }],
      },
    });
  });

  it('returns real catalog candidates even when the tenant has no recommendation rules', async () => {
    const pizzaId = fixture.catalog.products[0]!.id;
    fixture.catalog = {
      ...fixture.catalog,
      products: [...fixture.catalog.products.filter((product) => product.id !== '9d6e20a1-f611-4c9d-8d83-36a9889a9d72'), {
        id: '9d6e20a1-f611-4c9d-8d83-36a9889a9d72',
        categoryId: 'drinks',
        name: 'Guaraná 2L',
        slug: 'guarana-2l',
        priceCents: 1200,
        description: null,
        emoji: null,
        modifierGroups: [],
      }],
      recommendationRules: [],
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      cartItems: [{
        externalProductId: pizzaId,
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
    };

    const result = await runFoodserviceAction(deps, { action: 'recommend_products', query: 'Guaraná' });

    expect(result).toMatchObject({
      ok: true,
      data: {
        total: 1,
        recommendation_rules_present: false,
        cart_context: { product_ids: [pizzaId], subtotal_cents: 11490 },
        products: [{ id: '9d6e20a1-f611-4c9d-8d83-36a9889a9d72', name: 'Guaraná 2L', price_cents: 1200, available: true }],
        recommendations: [],
      },
    });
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

  it('validates required catalog modifiers and derives their price server-side', async () => {
    const product = fixture.catalog.products[0]!;
    const modifierId = '9d6e20a1-f611-4c9d-8d83-36a9889a9d72';
    fixture.catalog = {
      ...fixture.catalog,
      products: [{
        ...product,
        modifierGroups: [{
          id: 'e8dce928-9ac7-4a98-b06f-50e825e20a3f',
          name: 'Borda',
          minSelect: 1,
          maxSelect: 1,
          isRequired: true,
          modifiers: [{ id: modifierId, name: 'Catupiry', priceDeltaCents: 1000 }],
        }],
      }],
    };

    const missing = await runFoodserviceAction(deps, {
      action: 'add_item', productId: product.id, quantity: 1,
    });
    expect(missing).toEqual({ ok: false, error: { code: 'modifier_selection_required' } });

    const selected = await runFoodserviceAction(deps, {
      action: 'add_item', productId: product.id, quantity: 1, modifierIds: [modifierId],
    });
    expect(selected).toMatchObject({
      ok: true,
      data: {
        subtotal_cents: 12490,
        cart_items: [{ modifiers: [{ name: 'Catupiry', priceDeltaCents: 1000 }] }],
      },
    });
  });
});

