import { beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { AthosCatalog } from './athos-catalog';
import type { FoodserviceOperationSettings } from './runtime-repository';
import { emptyAthosOrderSnapshot } from './order-state';

const fixture = vi.hoisted(() => ({
  catalog: {
    tenantSlug: 'chopperia-do-gordo',
    tenantDisplayName: 'Chopperia do Gordo',
    tenantCurrency: 'BRL',
    freeShippingThresholdCents: null,
    whatsappNumber: null,
    menuUrl: 'https://chopperia-do-gordo.goomer.app/menu',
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
  resolveOrderProvider: vi.fn(),
  catalogRead: vi.fn(),
  operation: {} as FoodserviceOperationSettings,
}));

vi.mock('./runtime-repository', () => ({
  computeIdempotencyKeyFromConversation: vi.fn(),
  createInternalCrmOrder: fixture.createOrder,
  loadAthosSnapshotFromMetadata: vi.fn(async () => fixture.snapshot),
  makePgOrderMirrorClient: vi.fn(),
  persistAthosSnapshot: fixture.persist,
  persistPartySize: vi.fn(),
  resolveConfiguredOrderProvider: fixture.resolveOrderProvider,
  readAthosCatalogForTenant: vi.fn(async () => {
    fixture.catalogRead();
    return fixture.catalog;
  }),
  loadFoodserviceOperationSettings: vi.fn(async () => fixture.operation),
}));

import {
  captureExplicitCheckoutFactsFromInbound,
  handleFoodserviceOrderTurn,
  runFoodserviceAction,
} from './runtime-wiring';

const baseCatalog = fixture.catalog;
const deps = {
  pool: {} as pg.Pool,
  organizationId: 'tenant-chopperia',
  contactId: 'contact-1',
  conversationId: 'conversation-1',
  tenantSlug: 'chopperia-do-gordo',
};
// Sábado às 08:19 em São Paulo: a política da Chopperia cobra R$ 0,00 no fim
// de semana. Fixar o relógio evita que estes cenários dependam do dia da CI.
const weekendDeliveryNow = new Date('2026-12-12T11:19:00.000Z');

describe('Sarah foodservice structured actions', () => {
  beforeEach(() => {
    fixture.catalog = {
      ...baseCatalog,
      categories: [...baseCatalog.categories],
      products: [...baseCatalog.products],
      recommendationRules: [],
    };
    fixture.snapshot = emptyAthosOrderSnapshot();
    fixture.operation = {
      service_areas: [], delivery_enabled: true, pickup_enabled: true,
      payment_methods: ['pix', 'cash', 'credit_card', 'debit_card'],
    };
    fixture.persist.mockClear();
    fixture.createOrder.mockClear();
    fixture.resolveOrderProvider.mockReset();
    fixture.catalogRead.mockClear();
  });

  it('returns matching catalog data and records catalog price on cart mutation', async () => {
    const search = await runFoodserviceAction(deps, { action: 'search_catalog', query: 'Portuguesa' });
    expect(search).toMatchObject({ ok: true, data: {
      total: 1,
      menu_url: 'https://chopperia-do-gordo.goomer.app/menu',
    } });
    const recommendation = await runFoodserviceAction(deps, {
      action: 'recommend_products',
      query: 'Portuguesa',
      excludeProductIds: ['2e3e4760-467e-4b01-85d3-0b40ffb6cd2c'],
    });
    expect(recommendation).toMatchObject({ ok: true, data: { total: 0, products: [] } });

    const added = await runFoodserviceAction(deps, {
      action: 'add_item', productId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c', quantity: 1,
    }, 'Quero uma Portuguesa Grande para entrega');
    expect(added).toMatchObject({
      ok: true,
      data: { cart_items: [{ unitPriceCents: 11490 }], fulfillment: 'delivery' },
    });
  });

  it('searches food preferences across categories without assuming a product category', async () => {
    const template = fixture.catalog.products[0]!;
    fixture.catalog = {
      ...fixture.catalog,
      categories: [
        { id: 'pizza', name: 'Pizzas', slug: 'pizzas', description: null },
        { id: 'filé', name: 'Filé Mignon', slug: 'file-mignon', description: null },
      ],
      products: [
        { ...template, id: 'pizza-queijos', categoryId: 'pizza', name: 'Pizza Quatro Queijos', priceCents: 11490 },
        { ...template, id: 'file-queijos', categoryId: 'filé', name: 'Filé Mignon Quatro Queijos', priceCents: 22390 },
        { ...template, id: 'pizza-portuguesa', categoryId: 'pizza', name: 'Pizza Portuguesa', priceCents: 9490 },
      ],
    };

    const result = await runFoodserviceAction(deps, { action: 'recommend_products', query: 'queijo' });

    expect(result).toMatchObject({ ok: true, data: { total: 2 } });
    expect(result.ok && result.data.products).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'pizza-queijos', category: 'Pizzas' }),
      expect.objectContaining({ id: 'file-queijos', category: 'Filé Mignon' }),
    ]));
  });

  it('accumulates address parts, replaces a corrected neighborhood, and validates the real delivery policy', async () => {
    fixture.operation = {
      service_areas: ['jacaréi'], delivery_enabled: true, pickup_enabled: true,
      payment_methods: ['pix', 'cash', 'credit_card', 'debit_card'],
      delivery_policy: {
        timezone: 'America/Sao_Paulo', threshold_cents: 10_000,
        up_to_threshold_fee_cents: 1_000, weekday_before_cutoff_fee_cents: 500,
        weekday_from_cutoff_fee_cents: 0, weekend_fee_cents: 0,
        cutoff_local_time: '19:00', blocked_neighborhoods: ['Rio Cumprido'],
      },
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout',
      fulfillment: 'delivery',
      cartItems: [
        { externalProductId: 'pizza', productName: 'Pizza Mussarela Grande', quantity: 1, unitPriceCents: 9490, modifiers: [] },
        { externalProductId: 'drink', productName: 'Coca-Cola 2L', quantity: 1, unitPriceCents: 1800, modifiers: [] },
      ],
    };
    fixture.persist.mockImplementation(async (_deps, snapshot) => {
      fixture.snapshot = snapshot as ReturnType<typeof emptyAthosOrderSnapshot>;
      return fixture.snapshot;
    });

    const street = 'Rua Evangelina, 1134, apto 32, bloco A';
    const streetResult = await runFoodserviceAction(deps, { action: 'set_checkout', address: street }, street);
    expect(streetResult).toMatchObject({ ok: false, error: { code: 'delivery_location_incomplete', details: { missing_fields: ['delivery_neighborhood', 'delivery_city'] } } });
    expect(fixture.snapshot.deliveryAddressDraft).toMatchObject({ street: 'Rua Evangelina, 1134', additionalDetails: ['apto 32', 'bloco A'] });

    const firstNeighborhood = await runFoodserviceAction(deps, { action: 'set_checkout', address: 'Vila Carrão' }, 'Vila Carrão');
    expect(firstNeighborhood).toMatchObject({ ok: false, error: { code: 'delivery_location_incomplete', details: { missing_fields: ['delivery_city'] } } });
    expect(fixture.snapshot.deliveryAddressDraft).toMatchObject({
      street: 'Rua Evangelina, 1134', neighborhood: 'Vila Carrão', additionalDetails: ['apto 32', 'bloco A'],
    });

    await runFoodserviceAction(deps, { action: 'set_checkout', address: 'Desculpe, bairro Califórnia' }, 'Desculpe, bairro Califórnia');
    expect(fixture.snapshot.deliveryAddressDraft?.neighborhood).toBe('Califórnia');

    const validated = await runFoodserviceAction(
      { ...deps, now: weekendDeliveryNow },
      { action: 'set_checkout', address: 'Meu bairro é Califórnia, em Jacareí.' },
      'Meu bairro é Califórnia, em Jacareí.',
    );
    expect(validated).toMatchObject({ ok: true, data: { delivery_fee_cents: 0, delivery_city: 'Jacareí', delivery_neighborhood: 'Califórnia' } });
    expect(fixture.snapshot.deliveryAddress).toBe('Rua Evangelina, 1134, apto 32, bloco A, Bairro Califórnia, Jacareí');

    const blocked = await runFoodserviceAction(deps, {
      action: 'set_checkout',
      address: 'Rua Evangelina, 1134, apto 32, bloco A, bairro Rio Cumprido em Jacareí',
    }, 'Rua Evangelina, 1134, apto 32, bloco A, bairro Rio Cumprido em Jacareí');
    expect(blocked).toMatchObject({ ok: false, error: { code: 'delivery_area_blocked' } });
    expect(fixture.snapshot.deliveryCity).toBeNull();
    fixture.persist.mockImplementation(async (_deps, snapshot) => snapshot);
  });

  it('persists explicit checkout facts from each inbound even when the model omits tool fields', async () => {
    fixture.operation = {
      service_areas: ['Jacareí'], delivery_enabled: true, pickup_enabled: true,
      payment_methods: ['pix', 'cash', 'credit_card', 'debit_card'],
      delivery_policy: {
        timezone: 'America/Sao_Paulo', threshold_cents: 10_000,
        up_to_threshold_fee_cents: 1_000, weekday_before_cutoff_fee_cents: 500,
        weekday_from_cutoff_fee_cents: 0, weekend_fee_cents: 0,
        cutoff_local_time: '19:00', blocked_neighborhoods: ['Rio Cumprido'],
      },
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout',
      cartItems: [{
        externalProductId: 'pizza', productName: 'Pizza Portuguesa Grande', quantity: 1,
        unitPriceCents: 11490, modifiers: [],
      }],
    };
    fixture.persist.mockImplementation(async (_deps, snapshot) => {
      fixture.snapshot = snapshot as ReturnType<typeof emptyAthosOrderSnapshot>;
      return fixture.snapshot;
    });

    const delivery = await runFoodserviceAction(deps, { action: 'set_checkout' },
      'Quero entrega');
    expect(delivery).toMatchObject({ ok: true, data: { fulfillment: 'delivery', checkout_ready: false } });

    const street = await runFoodserviceAction(deps, { action: 'set_checkout', paymentMethod: 'pix' },
      'Rua Evangelina, 1134, apto 32, bloco A');
    expect(street).toMatchObject({
      ok: false,
      error: { code: 'delivery_location_incomplete', details: { missing_fields: ['delivery_neighborhood', 'delivery_city'] } },
    });
    expect(fixture.snapshot.deliveryAddressDraft).toMatchObject({
      street: 'Rua Evangelina, 1134', additionalDetails: ['apto 32', 'bloco A'],
    });

    await runFoodserviceAction(deps, { action: 'set_checkout' }, 'Vila Carrão');
    await runFoodserviceAction(deps, { action: 'set_checkout' }, 'Desculpe, bairro Califórnia');
    const validAddress = await runFoodserviceAction({ ...deps, now: weekendDeliveryNow }, { action: 'set_checkout' },
      'Meu bairro é Califórnia, em Jacareí');
    expect(validAddress).toMatchObject({
      ok: true,
      data: { fulfillment: 'delivery', delivery_city: 'Jacareí', delivery_neighborhood: 'Califórnia', delivery_fee_cents: 0 },
    });

    const cash = await runFoodserviceAction(deps, { action: 'set_checkout' }, 'Vou pagar em dinheiro');
    expect(cash).toMatchObject({ ok: true, data: { payment_method: 'cash', checkout_ready: false } });
    const change = await runFoodserviceAction(deps, {
      action: 'set_checkout', paymentMethod: 'cash', cashChangeNeeded: true, cashChangeForCents: 20000,
    },
      'Preciso de troco para R$ 200', 'Você precisa de troco? Se sim, para qual valor?');
    expect(change).toMatchObject({ ok: true, data: { cash_change_needed: true, cash_change_for_cents: 20000, checkout_ready: true } });

    const confirmationTurnReassertion = await runFoodserviceAction(deps, {
      action: 'set_checkout', fulfillment: 'delivery', paymentMethod: 'cash',
      cashChangeNeeded: true, cashChangeForCents: 20000,
    }, 'Confirmo o pedido', 'Confirma o pedido?');
    expect(confirmationTurnReassertion).toMatchObject({
      ok: true,
      data: {
        cash_change_needed: true, cash_change_for_cents: 20000,
        delivery_fee_cents: 0, delivery_city: 'Jacareí', checkout_ready: true,
      },
    });
  });

  it('captures successive address, payment and change facts before model tool selection', async () => {
    fixture.operation = {
      service_areas: ['Jacareí'], delivery_enabled: true, pickup_enabled: true,
      payment_methods: ['pix', 'cash', 'credit_card', 'debit_card'],
      delivery_policy: {
        timezone: 'America/Sao_Paulo', threshold_cents: 10_000,
        up_to_threshold_fee_cents: 1_000, weekday_before_cutoff_fee_cents: 500,
        weekday_from_cutoff_fee_cents: 0, weekend_fee_cents: 0,
        cutoff_local_time: '19:00', blocked_neighborhoods: ['Rio Cumprido'],
      },
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout',
      fulfillment: 'delivery',
      cartItems: [{
        externalProductId: 'pizza', productName: 'Pizza Portuguesa Grande', quantity: 1,
        unitPriceCents: 11490, modifiers: [],
      }],
    };
    fixture.persist.mockImplementation(async (_deps, snapshot) => {
      fixture.snapshot = snapshot as ReturnType<typeof emptyAthosOrderSnapshot>;
      return fixture.snapshot;
    });

    await captureExplicitCheckoutFactsFromInbound(deps, 'Rua Evangelina, 1134, apto 32, bloco A');
    expect(fixture.snapshot.deliveryAddressDraft).toMatchObject({
      street: 'Rua Evangelina, 1134', additionalDetails: ['apto 32', 'bloco A'],
    });
    await captureExplicitCheckoutFactsFromInbound(deps, 'Vila Carrão');
    await captureExplicitCheckoutFactsFromInbound(deps, 'Desculpe, bairro Califórnia');
    await captureExplicitCheckoutFactsFromInbound(
      { ...deps, now: weekendDeliveryNow },
      'Meu bairro é Califórnia, em Jacareí.',
    );
    expect(fixture.snapshot).toMatchObject({
      deliveryCity: 'Jacareí', deliveryNeighborhood: 'Califórnia', deliveryFeeCents: 0,
    });

    await captureExplicitCheckoutFactsFromInbound(deps, 'Vou pagar em dinheiro.');
    expect(fixture.snapshot.paymentMethod).toBe('cash');
    await captureExplicitCheckoutFactsFromInbound(
      deps,
      'R$ 200',
      'Você precisa de troco? Se sim, para qual valor?',
    );
    expect(fixture.snapshot).toMatchObject({
      cashChangeNeeded: true, cashChangeForCents: 20000,
      deliveryNeighborhood: 'Califórnia', deliveryCity: 'Jacareí',
    });
  });

  it('returns an unresolved product request to the Agent Engine without automatic handoff', async () => {
    const result = await handleFoodserviceOrderTurn(deps, 'Quero uma Pizza de Alcachofra Grande');
    expect(result).toMatchObject({ handled: false, responseText: '', errorCode: null });
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(fixture.createOrder).not.toHaveBeenCalled();
  });

  it('uses the injected test clock so delivery quotes are equivalent across harness runs', async () => {
    fixture.operation = {
      service_areas: ['Jacareí'], delivery_enabled: true, pickup_enabled: true,
      payment_methods: ['pix', 'cash', 'credit_card', 'debit_card'],
      delivery_policy: {
        timezone: 'America/Sao_Paulo', threshold_cents: 10_000,
        up_to_threshold_fee_cents: 1_000, weekday_before_cutoff_fee_cents: 500,
        weekday_from_cutoff_fee_cents: 0, weekend_fee_cents: 0,
        cutoff_local_time: '19:00', blocked_neighborhoods: [],
      },
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      fulfillment: 'delivery',
      cartItems: [{
        externalProductId: fixture.catalog.products[0]!.id,
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
    };

    const address = 'Rua das Flores, 10, Centro, Jacareí';
    const beforeCutoff = await runFoodserviceAction(
      { ...deps, now: new Date('2026-11-27T21:59:00Z') },
      { action: 'set_checkout', address },
      address,
    );
    expect(beforeCutoff).toMatchObject({ ok: true, data: { delivery_fee_cents: 500 } });

    const atCutoff = await runFoodserviceAction(
      { ...deps, now: new Date('2026-11-27T22:00:00Z') },
      { action: 'set_checkout', address },
      address,
    );
    expect(atCutoff).toMatchObject({ ok: true, data: { delivery_fee_cents: 0 } });
  });

  it('reuses one tenant-scoped catalog snapshot across read-only actions in a single turn', async () => {
    const catalogCache = {};
    const turnDeps = { ...deps, catalogCache };
    await runFoodserviceAction(turnDeps, { action: 'search_catalog', query: 'Portuguesa' });
    await runFoodserviceAction(turnDeps, { action: 'recommend_products', query: 'Portuguesa' });
    await runFoodserviceAction(turnDeps, {
      action: 'add_item', productId: fixture.catalog.products[0]!.id, quantity: 1,
    }, 'Quero uma Portuguesa Grande');

    expect(fixture.catalogRead).toHaveBeenCalledTimes(1);
  });

  it('prevents a repeated add from silently doubling an existing cart item', async () => {
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      cartItems: [{
        externalProductId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c',
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c', quantity: 1,
    }, 'Quero outra Portuguesa Grande');

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'product_already_in_cart', details: { existing_quantity: 1 } },
    });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it('does not add a recommendation after a rejection that does not identify the product', async () => {
    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c', quantity: 1,
    }, 'Não gosto dessa bebida. O que mais combina?');

    expect(result).toMatchObject({ ok: false, error: { code: 'product_selection_not_in_current_message' } });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it('adds the exact catalog item when the customer explicitly accepts the immediately preceding offer', async () => {
    fixture.catalog = {
      ...fixture.catalog,
      products: [{ ...fixture.catalog.products[0]!, name: 'COCA 2 LITROS', priceCents: 1800 }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: fixture.catalog.products[0]!.id, quantity: 1,
    }, 'Sim, por favor.', 'Coca-Cola 2 litros por R$18. Quer que eu inclua no pedido?');

    expect(result).toMatchObject({
      ok: true,
      data: { cart_items: [{ externalProductId: fixture.catalog.products[0]!.id, unitPriceCents: 1800 }] },
    });
    expect(fixture.persist).toHaveBeenCalledOnce();
  });

  it('accepts the short affirmative used after Sarah offers the exact 600 ml product', async () => {
    fixture.catalog = {
      ...fixture.catalog,
      products: [{ ...fixture.catalog.products[0]!, name: 'COCA-COLA 600 ML', priceCents: 800 }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: fixture.catalog.products[0]!.id, quantity: 1,
    }, 'Sim, pode incluir.', 'Para acompanhar, temos Coca-Cola 600 ml por R$8. Quer incluir?');

    expect(result).toMatchObject({ ok: true, data: { cart_items: [{ unitPriceCents: 800 }] } });
    expect(fixture.persist).toHaveBeenCalledOnce();
  });

  it('resolves a short affirmative to the newly offered item, excluding products already in the cart', async () => {
    const pizzaId = 'd65b4514-8b59-4fc1-bbef-a040e018a915';
    const drinkId = 'cc0ba591-a57f-4c6d-8322-32fa974d5f78';
    const template = fixture.catalog.products[0]!;
    fixture.catalog = {
      ...fixture.catalog,
      products: [
        { ...template, id: pizzaId, name: 'Pizza Margherita (Grande)', priceCents: 10790 },
        { ...template, id: drinkId, name: 'Coca-Cola 600 ml', priceCents: 800 },
      ],
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout',
      cartItems: [{
        externalProductId: pizzaId,
        productName: 'Pizza Margherita (Grande)',
        quantity: 1,
        unitPriceCents: 10790,
        modifiers: [],
      }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: pizzaId, quantity: 1,
    }, 'Sim, pode incluir.', 'Já coloquei a Pizza Margherita Grande. Para acompanhar, temos Coca-Cola 600 ml por R$ 8,00; combina bem com pizza. Quer incluir?');

    expect(result).toMatchObject({
      ok: true,
      data: {
        cart_items: [
          { externalProductId: pizzaId, productName: 'Pizza Margherita (Grande)', unitPriceCents: 10790 },
          { externalProductId: drinkId, productName: 'Coca-Cola 600 ml', unitPriceCents: 800 },
        ],
      },
    });
    expect(fixture.persist).toHaveBeenCalledWith(deps, expect.objectContaining({
      cartItems: expect.arrayContaining([
        expect.objectContaining({ externalProductId: drinkId, unitPriceCents: 800 }),
      ]),
    }));
  });

  it('does not accept an offer for a regular drink as consent for a distinct zero variant', async () => {
    fixture.catalog = {
      ...fixture.catalog,
      products: [{ ...fixture.catalog.products[0]!, name: 'COCA-COLA ZERO 600 ML', priceCents: 800 }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: fixture.catalog.products[0]!.id, quantity: 1,
    }, 'Sim, pode incluir.', 'Para acompanhar, temos Coca-Cola 600 ml por R$8. Quer incluir?');

    expect(result).toMatchObject({ ok: false, error: { code: 'product_selection_not_in_current_message' } });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it('adds the exact offered SKU when the model submits another variant ID after affirmative consent', async () => {
    const regularId = '5cfb70d5-ec2c-4e7e-9cb4-30b2da39fbca';
    const zeroId = 'e01ee1f8-10b9-4a0e-9c36-6dc13c633342';
    const productTemplate = fixture.catalog.products[0]!;
    fixture.catalog = {
      ...fixture.catalog,
      products: [
        { ...productTemplate, id: regularId, name: 'Coca-Cola 600 ml', priceCents: 800 },
        { ...productTemplate, id: zeroId, name: 'Coca-Cola Zero 600 ml', priceCents: 800 },
      ],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: zeroId, quantity: 1,
    }, 'Sim, pode incluir.', 'Para acompanhar, temos Coca-Cola 600 ml por R$8. Quer incluir?');

    expect(result).toMatchObject({
      ok: true,
      data: { cart_items: [{ externalProductId: regularId, productName: 'Coca-Cola 600 ml', unitPriceCents: 800 }] },
    });
    expect(fixture.persist).toHaveBeenCalledOnce();
  });

  it('does not choose between multiple offered SKUs from an ambiguous affirmative', async () => {
    const regularId = '5cfb70d5-ec2c-4e7e-9cb4-30b2da39fbca';
    const zeroId = 'e01ee1f8-10b9-4a0e-9c36-6dc13c633342';
    const productTemplate = fixture.catalog.products[0]!;
    fixture.catalog = {
      ...fixture.catalog,
      products: [
        { ...productTemplate, id: regularId, name: 'Coca-Cola 600 ml', priceCents: 800 },
        { ...productTemplate, id: zeroId, name: 'Coca-Cola Zero 600 ml', priceCents: 800 },
      ],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: regularId, quantity: 1,
    }, 'Sim, pode incluir.', 'Tenho Coca-Cola 600 ml e Coca-Cola Zero 600 ml. Quer que eu inclua?');

    expect(result).toMatchObject({ ok: false, error: { code: 'product_selection_not_in_current_message' } });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it('does not treat an affirmative response to another question as acceptance of a named product', async () => {
    fixture.catalog = {
      ...fixture.catalog,
      products: [{ ...fixture.catalog.products[0]!, name: 'COCA 2 LITROS', priceCents: 1800 }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: fixture.catalog.products[0]!.id, quantity: 1,
    }, 'Sim.', 'Coca-Cola 2 litros custa R$18. Você prefere retirada?');

    expect(result).toMatchObject({ ok: false, error: { code: 'product_selection_not_in_current_message' } });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it('does not add an offered product after the customer rejects it or chooses an alternative', async () => {
    fixture.catalog = {
      ...fixture.catalog,
      products: [{ ...fixture.catalog.products[0]!, name: 'COCA 2 LITROS', priceCents: 1800 }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'add_item', productId: fixture.catalog.products[0]!.id, quantity: 1,
    }, 'Não, prefiro Guaraná.', 'Coca-Cola 2 litros por R$18. Quer que eu inclua no pedido?');

    expect(result).toMatchObject({ ok: false, error: { code: 'product_selection_not_in_current_message' } });
    expect(fixture.persist).not.toHaveBeenCalled();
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

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toMatchObject({
      total: 1,
      catalog_active_total: 2,
      recommendation_rules_present: false,
      cart_context: { product_ids: [pizzaId], subtotal_cents: 11490 },
      recommendations: [],
    });
    expect(result.data.products).toContainEqual({
      id: '9d6e20a1-f611-4c9d-8d83-36a9889a9d72',
      name: 'Guaraná 2L',
      price_cents: 1200,
      available: true,
    });
  });

  it('provides tenant catalog candidates for broad semantic recommendations without business rules', async () => {
    fixture.catalog = { ...fixture.catalog, recommendationRules: [] };
    const result = await runFoodserviceAction(deps, {
      action: 'recommend_products', query: 'Somos duas pessoas e queremos algo gostoso para jantar',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.recommendation_rules_present).toBe(false);
    expect(result.data.products).toHaveLength(0);
    expect(result.data.catalog_active_total).toBe(fixture.catalog.products.length);
    expect(result.data.category_overview).toContainEqual(expect.objectContaining({
      name: 'Pizzas', available_products: 1, min_price_cents: 11490, max_price_cents: 11490,
      cheapest_product: { id: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c', name: 'Pizza Portuguesa Grande', price_cents: 11490 },
      recommendation_candidates: [{
        id: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c',
        name: 'Pizza Portuguesa Grande',
        price_cents: 11490,
        available: true,
        category: 'Pizzas',
      }],
    }));
  });

  it('does not send category-level partial matches as recommendation results', async () => {
    const drinkId = '9d6e20a1-f611-4c9d-8d83-0b40ffb6cd2c';
    fixture.catalog = {
      ...fixture.catalog,
      categories: [...fixture.catalog.categories, { id: 'drinks', name: 'Bebidas', slug: 'bebidas', description: null }],
      products: [...fixture.catalog.products, {
        id: drinkId,
        categoryId: 'drinks',
        name: 'Coca-Cola 600 ml',
        slug: 'coca-cola-600-ml',
        priceCents: 800,
        description: null,
        emoji: null,
        modifierGroups: [],
      }],
      recommendationRules: [],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'recommend_products',
      query: 'complemento para acompanhar Pizza Portuguesa',
      excludeProductIds: ['2e3e4760-467e-4b01-85d3-0b40ffb6cd2c'],
    });

    expect(result).toMatchObject({
      ok: true,
      data: {
        products: [],
        recommendation_rules_present: false,
        category_overview: expect.arrayContaining([
          expect.objectContaining({
            name: 'Bebidas',
            recommendation_candidates: [expect.objectContaining({
              id: drinkId,
              name: 'Coca-Cola 600 ml',
              price_cents: 800,
              available: true,
            })],
          }),
        ]),
      },
    });
  });

  it('keeps the largest catalog package visible alongside low-price recommendation candidates', async () => {
    const drinks = [
      { id: '9d6e20a1-f611-4c9d-8d83-0b40ffb6cd31', name: 'Refrigerante 600 ml', slug: 'refri-600', priceCents: 800 },
      { id: '9d6e20a1-f611-4c9d-8d83-0b40ffb6cd32', name: 'Refrigerante 1 litro', slug: 'refri-1l', priceCents: 900 },
      { id: '9d6e20a1-f611-4c9d-8d83-0b40ffb6cd33', name: 'Refrigerante 1,5 L', slug: 'refri-15l', priceCents: 1200 },
      { id: '9d6e20a1-f611-4c9d-8d83-0b40ffb6cd34', name: 'Refrigerante 2L', slug: 'refri-2l', priceCents: 1800 },
    ].map(({ id, name, slug, priceCents }) => ({
      id,
      categoryId: 'drinks',
      name,
      slug,
      priceCents,
      description: null,
      emoji: null,
      modifierGroups: [],
    }));
    fixture.catalog = {
      ...fixture.catalog,
      categories: [...fixture.catalog.categories, { id: 'drinks', name: 'Bebidas', slug: 'bebidas', description: null }],
      products: [...fixture.catalog.products, ...drinks],
      recommendationRules: [],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'recommend_products', query: 'complemento para acompanhar Pizza Portuguesa',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const beverageCategory = (result.data.category_overview as Array<{
      name: string;
      recommendation_candidates: Array<{ id: string; name: string; price_cents: number }>;
    }>).find(({ name }) => name === 'Bebidas');
    expect(beverageCategory?.recommendation_candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: drinks[0]!.id, name: 'Refrigerante 600 ml', price_cents: 800 }),
      expect.objectContaining({ id: drinks[3]!.id, name: 'Refrigerante 2L', price_cents: 1800 }),
    ]));
    expect(beverageCategory?.recommendation_candidates).toHaveLength(3);
  });

  it('keeps an exact named product search from returning partial category matches', async () => {
    fixture.catalog = {
      ...fixture.catalog,
      products: [...fixture.catalog.products, {
        id: '9d6e20a1-f611-4c9d-8d83-0b40ffb6cd2c',
        categoryId: 'pizza',
        name: 'Pizza Calabresa Grande',
        slug: 'pizza-calabresa-grande',
        priceCents: 11490,
        description: null,
        emoji: null,
        modifierGroups: [],
      }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'search_catalog',
      query: 'Pizza Portuguesa Grande',
    });

    expect(result).toMatchObject({
      ok: true,
      data: {
        total: 1,
        products: [{
          id: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c',
          name: 'Pizza Portuguesa Grande',
          price_cents: 11490,
        }],
      },
    });
  });

  it('returns only catalog alternatives below the last concrete price ceiling', async () => {
    const drinkId = '9d6e20a1-f611-4c9d-8d83-0b40ffb6cd2c';
    fixture.catalog = {
      ...fixture.catalog,
      categories: [...fixture.catalog.categories, { id: 'drinks', name: 'Bebidas', slug: 'bebidas', description: null }],
      products: [...fixture.catalog.products, {
        id: drinkId,
        categoryId: 'drinks',
        name: 'Guaraná 2L',
        slug: 'guarana-2l',
        priceCents: 1200,
        description: null,
        emoji: null,
        modifierGroups: [],
      }, {
        id: 'c2c2c2c2-1111-4111-8111-111111111111',
        categoryId: 'drinks',
        name: 'Refrigerante 2L',
        slug: 'refrigerante-2l',
        priceCents: 8900,
        description: null,
        emoji: null,
        modifierGroups: [],
      }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'recommend_products',
      query: 'alternativa mais em conta',
      priceCeilingCents: 5000,
    });

    expect(result).toMatchObject({
      ok: true,
      data: {
        price_ceiling_cents: 5000,
        price_alternatives: [{
          category: 'Bebidas',
          product: { id: drinkId, name: 'Guaraná 2L', price_cents: 1200, available: true },
        }],
      },
    });
    const serializedResult = JSON.stringify(result);
    expect(serializedResult).not.toContain('Refrigerante 2L');
    expect(serializedResult).not.toContain('Pizza Portuguesa Grande');
  });

  it('quotes multiple units with server catalog prices without mutating the cart', async () => {
    const result = await runFoodserviceAction(deps, {
      action: 'quote_items',
      items: [{ productId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c', quantity: 2 }],
      budgetCents: 23000,
    });

    expect(result).toMatchObject({
      ok: true,
      data: {
        items: [{
          product_id: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c',
          unit_price_cents: 11490,
          quantity: 2,
          line_total_cents: 22980,
        }],
        subtotal_cents: 22980,
        budget_cents: 23000,
        within_item_budget: true,
        delivery_fee_included: false,
      },
    });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it('refuses to quote products outside the active tenant catalog', async () => {
    const result = await runFoodserviceAction(deps, {
      action: 'quote_items',
      items: [{ productId: '9d6e20a1-f611-4c9d-8d83-36e825badf44', quantity: 1 }],
    });

    expect(result).toEqual({ ok: false, error: { code: 'quote_product_unavailable' } });
    expect(fixture.persist).not.toHaveBeenCalled();
  });

  it('refuses a payment method selected by the model without an explicit inbound choice', async () => {
    const result = await runFoodserviceAction(deps, {
      action: 'set_checkout', paymentMethod: 'pix',
    }, 'Quero entrega');
    expect(result).toMatchObject({ ok: false, error: { code: 'payment_method_requires_explicit_user_choice' } });
    expect(fixture.snapshot.paymentMethod).toBeNull();
    expect(fixture.snapshot.fulfillment).toBe('delivery');
    expect(fixture.persist).toHaveBeenCalled();
  });

  it('persists a payment choice only when the current customer message names it', async () => {
    const result = await runFoodserviceAction(deps, {
      action: 'set_checkout', paymentMethod: 'pix',
    }, 'Prefiro pagar no Pix');
    expect(result).toMatchObject({ ok: true, data: { payment_method: 'pix' } });
  });

  it('requires and persists an explicit cash change answer before checkout is ready', async () => {
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout',
      fulfillment: 'pickup',
      deliveryFeeCents: 0,
      cartItems: [{
        externalProductId: fixture.catalog.products[0]!.id,
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
    };

    const paymentChoice = await runFoodserviceAction(deps, {
      action: 'set_checkout', paymentMethod: 'cash',
    }, 'Vou pagar em dinheiro');
    expect(paymentChoice).toMatchObject({
      ok: true,
      data: {
        payment_method: 'cash',
        cash_change_needed: null,
        checkout_ready: false,
        missing_fields: ['cash_change_choice'],
      },
    });

    fixture.snapshot = { ...fixture.snapshot, paymentMethod: 'cash' };
    const changeAnswer = await runFoodserviceAction(deps, {
      action: 'set_checkout', cashChangeNeeded: true, cashChangeForCents: 20000,
    }, 'Para R$ 200', 'Você precisa de troco? Se sim, para qual valor?');

    expect(changeAnswer).toMatchObject({
      ok: true,
      data: {
        cash_change_needed: true,
        cash_change_for_cents: 20000,
        checkout_ready: true,
      },
    });
    expect(fixture.persist).toHaveBeenLastCalledWith(deps, expect.objectContaining({
      cashChangeNeeded: true,
      cashChangeForCents: 20000,
    }));
  });

  it('records an explicit no-change answer for cash without inventing an amount', async () => {
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout',
      fulfillment: 'pickup',
      deliveryFeeCents: 0,
      cartItems: [{
        externalProductId: fixture.catalog.products[0]!.id,
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'set_checkout', paymentMethod: 'cash', cashChangeNeeded: false,
    }, 'Dinheiro, não preciso de troco');

    expect(result).toMatchObject({
      ok: true,
      data: {
        cash_change_needed: false,
        cash_change_for_cents: null,
        checkout_ready: true,
      },
    });
  });

  it('does not allow a cash order confirmation before the change choice is recorded', async () => {
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'awaiting_confirmation',
      fulfillment: 'pickup',
      deliveryFeeCents: 0,
      paymentMethod: 'cash',
      cartItems: [{
        externalProductId: fixture.catalog.products[0]!.id,
        productName: 'Pizza Portuguesa Grande',
        quantity: 1,
        unitPriceCents: 11490,
        modifiers: [],
      }],
    };

    const result = await runFoodserviceAction(deps, { action: 'confirm_order' }, 'Confirmo o pedido');

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'checkout_incomplete',
        details: { missing_fields: ['cash_change_choice'] },
      },
    });
    expect(fixture.createOrder).not.toHaveBeenCalled();
  });

  it('completes pickup checkout when the model includes an irrelevant delivery address', async () => {
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      cartItems: [{
        externalProductId: fixture.catalog.products[0]!.id,
        productName: 'Pizza Margherita Grande',
        quantity: 1,
        unitPriceCents: 10790,
        modifiers: [],
      }, {
        externalProductId: 'coca-2l-test',
        productName: 'Coca-Cola 2L',
        quantity: 1,
        unitPriceCents: 1800,
        modifiers: [],
      }],
    };

    const result = await runFoodserviceAction(deps, {
      action: 'set_checkout',
      fulfillment: 'pickup',
      address: 'Rua das Flores, 10, Centro, Jacareí',
      paymentMethod: 'pix',
    }, 'Pix');

    expect(result).toMatchObject({
      ok: true,
      data: {
        state: 'awaiting_confirmation',
        fulfillment: 'pickup',
        delivery_address: null,
        payment_method: 'pix',
        checkout_ready: true,
        subtotal_cents: 12590,
      },
    });
    expect(fixture.persist).toHaveBeenCalledWith(deps, expect.objectContaining({
      fulfillment: 'pickup',
      deliveryAddress: null,
      paymentMethod: 'pix',
      state: 'awaiting_confirmation',
    }));
    expect(fixture.createOrder).not.toHaveBeenCalled();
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

  it('reports a selected payment preference without claiming money was collected', async () => {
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
      confirmationToken: 'confirmation-token-test',
    };
    fixture.createOrder.mockResolvedValue({ orderId: 'order-test-1' });
    fixture.resolveOrderProvider.mockResolvedValue('internal');
    fixture.persist.mockImplementation(async (_deps, snapshot) => {
      fixture.snapshot = snapshot as ReturnType<typeof emptyAthosOrderSnapshot>;
      return snapshot;
    });

    const result = await runFoodserviceAction(
      deps,
      { action: 'confirm_order' },
      'confirmo o pedido',
      'Pizza Portuguesa Grande, retirada, Pix, total R$ 114,90. Posso confirmar o pedido?',
    );

    expect(result).toMatchObject({
      ok: true,
      data: {
        order_created: true,
        oms_status: 'pending',
        payment_method_selected: true,
        payment_recorded: false,
        payment_status: 'not_collected',
      },
    });
    fixture.persist.mockImplementation(async (_deps, snapshot) => snapshot);
  });

  it('accepts "pode" only after the exact current order and total were presented for confirmation', async () => {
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
      confirmationToken: 'contextual-confirmation-token',
    };
    fixture.createOrder.mockResolvedValue({ orderId: 'order-contextual-test' });
    fixture.resolveOrderProvider.mockResolvedValue('internal');
    fixture.persist.mockImplementation(async (_deps, snapshot) => {
      fixture.snapshot = snapshot as ReturnType<typeof emptyAthosOrderSnapshot>;
      return fixture.snapshot;
    });

    const staleSummary = await runFoodserviceAction(
      deps,
      { action: 'confirm_order' },
      'Confirmo',
      'Filé à Parmegiana Família + Coca-Cola 2L; retirada; Pix; total R$ 125,90. Posso confirmar o pedido?',
    );
    expect(staleSummary).toMatchObject({ ok: false, error: { code: 'confirmation_context_mismatch' } });
    expect(fixture.createOrder).not.toHaveBeenCalled();

    const result = await runFoodserviceAction(
      deps,
      { action: 'confirm_order' },
      'pode.',
      'Pizza Portuguesa Grande, retirada, Pix, total R$ 114,90. Posso confirmar o pedido?',
    );

    expect(result).toMatchObject({ ok: true, data: { order_created: true, subtotal_cents: 11490 } });
    expect(fixture.createOrder).toHaveBeenCalledOnce();
    fixture.persist.mockImplementation(async (_deps, snapshot) => snapshot);
  });

  it('registers the confirmed Chopperia production order once despite catalog display-name differences', async () => {
    const pizzaId = '42fc26bf-36a2-4355-a539-5f47adba40de';
    const drinkId = '5daea4ce-686e-4c1c-98ca-43385c750cf9';
    fixture.catalog = {
      ...baseCatalog,
      categories: [
        ...baseCatalog.categories,
        { id: 'bebidas', name: 'Bebidas', slug: 'bebidas', description: null },
      ],
      products: [
        {
          ...baseCatalog.products[0]!,
          id: pizzaId,
          name: 'Pizza Calabresa (Grande)',
          slug: 'pizza-calabresa-grande',
          priceCents: 11490,
        },
        {
          ...baseCatalog.products[0]!,
          id: drinkId,
          categoryId: 'bebidas',
          name: 'COCA 2 LITROS',
          slug: 'coca-2-litros',
          priceCents: 1800,
        },
      ],
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'awaiting_confirmation',
      cartItems: [
        { externalProductId: pizzaId, productName: 'Pizza Calabresa (Grande)', quantity: 1, unitPriceCents: 11490, modifiers: [] },
        { externalProductId: drinkId, productName: 'COCA 2 LITROS', quantity: 1, unitPriceCents: 1800, modifiers: [] },
      ],
      fulfillment: 'pickup',
      deliveryFeeCents: 0,
      paymentMethod: 'pix',
      confirmationToken: 'production-confirmation-token',
    };
    fixture.createOrder.mockResolvedValue({ orderId: 'chopperia-order-13290' });
    fixture.resolveOrderProvider.mockResolvedValue('internal');
    fixture.persist.mockImplementation(async (_deps, snapshot) => {
      fixture.snapshot = snapshot as ReturnType<typeof emptyAthosOrderSnapshot>;
      return fixture.snapshot;
    });

    const latestSummary = [
      'Pedido:',
      '',
      'Pizza Calabresa grande — R$ 114,90',
      'Coca-Cola de 2 litros — R$ 18,00',
      '',
      'Retirada | Pix',
      'Total: R$ 132,90',
      '',
      'Posso registrar o pedido com esses dados?',
    ].join('\n');
    const confirmed = await runFoodserviceAction(
      deps,
      { action: 'confirm_order' },
      'sIM',
      latestSummary,
    );

    expect(confirmed).toMatchObject({
      ok: true,
      data: {
        state: 'completed',
        order_created: true,
        subtotal_cents: 13290,
        fulfillment: 'pickup',
        payment_method: 'pix',
        order_id: 'chopperia-order-13290',
      },
    });
    expect(fixture.createOrder).toHaveBeenCalledOnce();

    const duplicateConfirmation = await handleFoodserviceOrderTurn(deps, 'pode registrar');
    expect(duplicateConfirmation).toMatchObject({ handled: true, state: 'completed' });
    expect(duplicateConfirmation.responseText).toContain('já foi registrado');
    expect(fixture.createOrder).toHaveBeenCalledOnce();
  });

  it('recovers a ready cart reset to collecting_checkout after an edit, but only from the exact latest summary', async () => {
    fixture.catalog = {
      ...fixture.catalog,
      products: [...fixture.catalog.products, {
        id: 'b6e5d570-c373-4ea0-b881-d243c50c7f18',
        categoryId: 'bebidas',
        name: 'Coca-Cola 2L',
        slug: 'coca-cola-2l',
        priceCents: 1800,
        description: null,
        emoji: null,
        modifierGroups: [],
      }],
    };
    fixture.snapshot = {
      ...emptyAthosOrderSnapshot(),
      state: 'collecting_checkout',
      cartItems: [{
        externalProductId: 'file-parmegiana-family',
        productName: 'Filé à Parmegiana Família',
        quantity: 1,
        unitPriceCents: 22390,
        modifiers: [],
      }, {
        externalProductId: 'b6e5d570-c373-4ea0-b881-d243c50c7f18',
        productName: 'Coca-Cola 2L',
        quantity: 1,
        unitPriceCents: 1800,
        modifiers: [],
      }],
      fulfillment: 'pickup',
      deliveryFeeCents: 0,
      paymentMethod: 'pix',
      confirmationToken: '',
    };
    fixture.createOrder.mockResolvedValue({ orderId: 'order-recovered-confirmation' });
    fixture.resolveOrderProvider.mockResolvedValue('internal');
    fixture.persist.mockImplementation(async (_deps, snapshot) => {
      fixture.snapshot = snapshot as ReturnType<typeof emptyAthosOrderSnapshot>;
      return fixture.snapshot;
    });

    const staleSummary = await runFoodserviceAction(
      deps,
      { action: 'confirm_order' },
      'Confirmo',
      'Filé à Parmegiana Família + Coca-Cola 2L; retirada; Pix; total R$ 125,90. Posso confirmar o pedido?',
    );
    expect(staleSummary).toMatchObject({ ok: false, error: { code: 'confirmation_context_mismatch' } });
    expect(fixture.createOrder).not.toHaveBeenCalled();

    const result = await runFoodserviceAction(
      deps,
      { action: 'confirm_order' },
      'Confirmo',
      'Filé à Parmegiana Família + Coca-Cola 2L; retirada; Pix; total R$ 241,90. Posso confirmar o pedido?',
    );

    expect(result).toMatchObject({ ok: true, data: { order_created: true, subtotal_cents: 24190 } });
    expect(fixture.persist).toHaveBeenCalledWith(deps, expect.objectContaining({ state: 'awaiting_confirmation' }));
    expect(fixture.createOrder).toHaveBeenCalledOnce();
    fixture.persist.mockImplementation(async (_deps, snapshot) => snapshot);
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
    }, 'Quero uma Portuguesa Grande');
    expect(missing).toEqual({ ok: false, error: { code: 'modifier_selection_required' } });

    const selected = await runFoodserviceAction(deps, {
      action: 'add_item', productId: product.id, quantity: 1, modifierIds: [modifierId],
    }, 'Quero uma Portuguesa Grande');
    expect(selected).toMatchObject({
      ok: true,
      data: {
        subtotal_cents: 12490,
        cart_items: [{ modifiers: [{ name: 'Catupiry', priceDeltaCents: 1000 }] }],
      },
    });
  });
});

