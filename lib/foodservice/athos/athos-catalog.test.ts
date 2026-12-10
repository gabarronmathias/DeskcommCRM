import { beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';

const source = vi.hoisted(() => ({ productCount: 1203, storefrontEnabled: false, menuUrl: 'https://chopperia-do-gordo.goomer.app/menu' }));

vi.mock('../../supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async () => source.storefrontEnabled
      ? { data: rpcCatalog(), error: null }
      : { data: null, error: { message: 'food_tenant_not_found' } },
    from: (table: string) => {
      const filters: Record<string, unknown> = {};
      let range: [number, number] = [0, Number.POSITIVE_INFINITY];
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => { filters[column] = value; return query; },
        in: (column: string, values: readonly unknown[]) => { filters[column] = values; return query; },
        order: () => query,
        range: (from: number, to: number) => { range = [from, to]; return query; },
        then: (resolve: (value: { data: unknown[]; error: null }) => unknown) => {
          const rows = rowsFor(table).filter((row) => Object.entries(filters).every(([column, value]) =>
            Array.isArray(value) ? value.includes(row[column]) : row[column] === value,
          )).slice(range[0], range[1] + 1);
          return Promise.resolve({ data: rows, error: null as null }).then(resolve);
        },
      };
      return query;
    },
  }),
}));

import { clearAthosCatalogCache, fetchAthosCatalog } from './athos-catalog';

const organizationId = '20e9decd-4c08-4363-a080-e088e1357ffd';

describe('catálogo operacional completo da Sarah', () => {
  beforeEach(() => {
    source.productCount = 1203;
    source.storefrontEnabled = false;
    clearAthosCatalogCache();
  });

  it('percorre todas as páginas do fallback Foodservice acima do limite padrão do Supabase', async () => {
    const catalog = await fetchAthosCatalog({} as pg.Pool, organizationId, 'chopperia-do-gordo');
    expect(catalog.products).toHaveLength(1203);
    expect(catalog.products[1202]).toMatchObject({
      id: 'product-1202',
      priceCents: 11202,
      name: 'Pizza Sabor 1202',
    });
    expect(catalog.products.every((product) => product.categoryId === 'category-pizza')).toBe(true);
    expect(catalog.menuUrl).toBe(source.menuUrl);
    expect(catalog.recommendationRules).toMatchObject([{
      id: 'rule-1', kind: 'cross_sell', recommendedProductId: 'product-0', priority: 10,
    }]);
  });

  it('normaliza o catálogo completo retornado pela RPC sem truncar produtos ou variantes', async () => {
    source.storefrontEnabled = true;
    const catalog = await fetchAthosCatalog({} as pg.Pool, organizationId, 'chopperia-do-gordo');
    expect(catalog.products).toHaveLength(1203);
    expect(catalog.products.at(-1)).toMatchObject({
      id: 'product-1202',
      priceCents: 11202,
      name: 'Pizza Sabor 1202',
    });
    expect(catalog.menuUrl).toBe(source.menuUrl);
    expect(catalog.recommendationRules).toMatchObject([{
      id: 'rule-1', kind: 'cross_sell', recommendedProductId: 'product-0', benefit: 'Complemento cadastrado',
    }]);
  });
});

function rowsFor(table: string): Array<Record<string, unknown>> {
  if (table === 'organizations') return [{
    id: organizationId, slug: 'chopperia-do-gordo', display_name: 'Chopperia do Gordo',
    settings: { foodservice: { operation: { menu_url: source.menuUrl } } },
  }];
  if (table === 'food_categories') return [{
    id: 'category-pizza', name: 'Pizzas', slug: 'pizzas', description: null,
    organization_id: organizationId, sort_order: 0, is_active: true,
  }];
  if (table === 'food_products') return Array.from({ length: source.productCount }, (_, index) => ({
    id: `product-${index}`,
    category_id: 'category-pizza',
    name: `Pizza Sabor ${index}`,
    slug: `pizza-sabor-${index}`,
    description: null,
    emoji: null,
    price_cents: 10000 + index,
    organization_id: organizationId,
    sort_order: index,
    is_available: true,
  }));
  if (table === 'food_recommendation_rules') return [{
    id: 'rule-1',
    kind: 'cross_sell',
    name: 'Complemento cadastrado',
    trigger_product_id: 'product-1',
    recommended_product_id: 'product-0',
    threshold_cents: null,
    priority: 10,
    config: { benefit: 'Complemento cadastrado' },
    organization_id: organizationId,
    is_active: true,
  }];
  return [];
}

function rpcCatalog() {
  return {
    tenant: {
      slug: 'chopperia-do-gordo',
      display_name: 'Chopperia do Gordo',
      currency: 'BRL',
      free_shipping_threshold_cents: null,
      whatsapp_number: null,
    },
    categories: [{ id: 'category-pizza', name: 'Pizzas', slug: 'pizzas', description: null }],
    products: Array.from({ length: source.productCount }, (_, index) => ({
      id: `product-${index}`,
      category_id: 'category-pizza',
      name: `Pizza Sabor ${index}`,
      slug: `pizza-sabor-${index}`,
      description: null,
      emoji: null,
      price_cents: 10000 + index,
      modifier_groups: [],
    })),
    recommendation_rules: [{
      id: 'rule-1',
      kind: 'cross_sell',
      name: 'Complemento cadastrado',
      trigger_product_id: 'product-1',
      recommended_product_id: 'product-0',
      threshold_cents: null,
      priority: 10,
      benefit: 'Complemento cadastrado',
    }],
  };
}
