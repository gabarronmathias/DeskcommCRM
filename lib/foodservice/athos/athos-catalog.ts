/**
 * Wrapper read-only do catalogo CRM usado pelo bridge Athos (briefing recovery
 * Athos x Sarah E2E 2026-09-13).
 *
 * FONTE DE LEITURA: a RPC `public.fn_food_public_catalog(p_tenant_slug)`
 * (criada em 0158_food_commerce, estavel em 0175_food_read_functions_stable),
 * sobre as tabelas `food_*` do CRM. Este modulo nao prova sincronizacao com o
 * cardapio externo da Athos; essa equivalencia exige validacao operacional.
 *
 * O catalogo e cacheado em memoria por (org, slug) para evitar chamadas
 * repetidas a RPC dentro do mesmo turno (cada turno pode tocar
 * multiplos itens). TTL de 5 minutos.
 */

import type pg from 'pg';
import { createHash } from 'node:crypto';

export interface AthosCatalogProduct {
  id: string;
  categoryId: string;
  name: string;
  slug: string;
  priceCents: number;
  description: string | null;
  emoji: string | null;
  modifierGroups: ReadonlyArray<AthosCatalogModifierGroup>;
}

export interface AthosCatalogModifierGroup {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  isRequired: boolean;
  modifiers: ReadonlyArray<AthosCatalogModifier>;
}

export interface AthosCatalogModifier {
  id: string;
  name: string;
  priceDeltaCents: number;
}

export interface AthosCatalogCategory {
  id: string;
  name: string;
  slug: string;
  description: string | null;
}

export interface AthosCatalogRecommendationRule {
  id: string;
  kind: 'upsell' | 'cross_sell' | 'upgrade' | 'combo' | 'order_bump' | 'cart_goal';
  name: string;
  triggerProductId: string | null;
  recommendedProductId: string | null;
  thresholdCents: number | null;
  priority: number;
  benefit: string | null;
}

export interface AthosCatalog {
  tenantSlug: string;
  tenantDisplayName: string;
  tenantCurrency: string;
  freeShippingThresholdCents: number | null;
  whatsappNumber: string | null;
  menuUrl?: string | null;
  categories: ReadonlyArray<AthosCatalogCategory>;
  products: ReadonlyArray<AthosCatalogProduct>;
  recommendationRules: ReadonlyArray<AthosCatalogRecommendationRule>;
}

export async function fetchAthosCatalog(
  pool: pg.Pool,
  organizationId: string,
  tenantSlug: string,
): Promise<AthosCatalog> {
  const cacheKey = makeCacheKey(organizationId, tenantSlug);
  const cached = catalogCache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const supabase = await getSupabaseServiceClient();
  const menuUrl = await readConfiguredMenuUrl(supabase, organizationId);
  const { data, error } = await supabase.rpc('fn_food_public_catalog', {
    p_tenant_slug: tenantSlug,
  });
  if (error !== null || data === null) {
    // The public storefront RPC intentionally hides tenants without an
    // enabled food_commerce_settings row. Sarah still needs the tenant's
    // first-party catalog for conversational checkout, so resolve those
    // products by the trusted organization id from the agent job instead.
    if (error?.message.includes('food_tenant_not_found')) {
      const catalog = await fetchAgentCatalogByOrganization(supabase, organizationId, tenantSlug);
      const withMenuUrl = { ...catalog, menuUrl };
      catalogCache.set(cacheKey, { value: withMenuUrl, expiresAt: Date.now() + CACHE_TTL_MS });
      return withMenuUrl;
    }
    throw new Error(
      `athos_catalog_fetch_failed: ${error?.message ?? 'no data'}`,
    );
  }
  const raw = data as unknown as RawCatalogShape;
  const catalog = { ...normalizeCatalog(tenantSlug, raw), menuUrl };
  catalogCache.set(cacheKey, { value: catalog, expiresAt: Date.now() + CACHE_TTL_MS });
  return catalog;
}

async function readConfiguredMenuUrl(supabase: SupabaseRpcLike, organizationId: string): Promise<string | null> {
  try {
    const rows = await unwrapAllRows(
      supabase.from('organizations').select('id,settings').eq('id', organizationId),
      'food_agent_menu_link_lookup_failed',
    );
    const settings = objectValue(rows[0]?.settings);
    const foodservice = objectValue(settings.foodservice);
    const operation = objectValue(foodservice.operation);
    const value = typeof operation.menu_url === 'string' ? operation.menu_url.trim() : '';
    if (value === '') return null;
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.toString() : null;
  } catch {
    // A missing optional storefront setting must not make catalog lookup fail.
    return null;
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function clearAthosCatalogCache(): void {
  catalogCache.clear();
}

export function resolveAthosCatalogProductByName(
  catalog: AthosCatalog,
  nameQuery: string,
): AthosCatalogProduct | null {
  const normalized = normalize(nameQuery);
  let best: { score: number; product: AthosCatalogProduct } | null = null;
  for (const product of catalog.products) {
    const score = matchScore(normalize(product.name), normalized);
    if (score > 0 && (best === null || score > best.score)) {
      best = { score, product };
    }
  }
  return best === null ? null : best.product;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const CATALOG_SOURCE_PAGE_SIZE = 500;

const catalogCache = new Map<string, { value: AthosCatalog; expiresAt: number }>();

function makeCacheKey(orgId: string, slug: string): string {
  return createHash('sha256').update(`${orgId}|${slug}`).digest('hex').slice(0, 16);
}

async function getSupabaseServiceClient(): Promise<SupabaseRpcLike> {
  const { createAdminClient } = await import('../../supabase/admin');
  return createAdminClient() as unknown as SupabaseRpcLike;
}

interface SupabaseRpcLike {
  rpc(name: string, args: Record<string, unknown>): Promise<{
    data: unknown;
    error: { message: string } | null;
  }>;
  from(table: string): {
    select(columns: string): SupabaseQueryLike;
  };
}

interface SupabaseQueryLike extends PromiseLike<{
  data: unknown;
  error: { message: string } | null;
}> {
  eq(column: string, value: unknown): SupabaseQueryLike;
  in(column: string, values: readonly unknown[]): SupabaseQueryLike;
  order(column: string, options: { ascending: boolean }): SupabaseQueryLike;
  range(from: number, to: number): SupabaseQueryLike;
}

async function fetchAgentCatalogByOrganization(
  supabase: SupabaseRpcLike,
  organizationId: string,
  tenantSlug: string,
): Promise<AthosCatalog> {
  const [organizationRows, categories, products, recommendationRules] = await Promise.all([
    unwrapAllRows(supabase.from('organizations').select('slug,display_name')
      .eq('id', organizationId), 'food_agent_organization_lookup_failed'),
    unwrapAllRows(supabase.from('food_categories').select('id,name,slug,description,organization_id,sort_order')
      .eq('organization_id', organizationId).eq('is_active', true), 'food_agent_categories_lookup_failed'),
    unwrapAllRows(supabase.from('food_products').select('id,category_id,name,slug,description,emoji,price_cents,organization_id,sort_order')
      .eq('organization_id', organizationId).eq('is_available', true), 'food_agent_products_lookup_failed'),
    unwrapAllRows(supabase.from('food_recommendation_rules')
      .select('id,kind,name,trigger_product_id,recommended_product_id,threshold_cents,priority,config')
      .eq('organization_id', organizationId).eq('is_active', true), 'food_agent_recommendation_rules_lookup_failed'),
  ]);
  const organization = organizationRows[0];
  if (!organization) throw new Error('food_agent_organization_not_found');
  const productIds = new Set(products.map((product) => stringValue(product.id)));
  const allGroups = productIds.size === 0
    ? []
    : await unwrapAllRows(supabase.from('food_modifier_groups')
      .select('id,product_id,name,min_select,max_select,is_required,organization_id,sort_order')
      .eq('organization_id', organizationId).eq('is_active', true),
    'food_agent_modifier_groups_lookup_failed');
  const groups = allGroups.filter((group) => productIds.has(stringValue(group.product_id)));
  const groupIds = new Set(groups.map((group) => stringValue(group.id)));
  const modifiers = groupIds.size === 0
    ? []
    : (await unwrapAllRows(supabase.from('food_modifiers')
      .select('id,group_id,name,price_delta_cents,organization_id,sort_order')
      .eq('organization_id', organizationId).eq('is_available', true),
    'food_agent_modifiers_lookup_failed')).filter((modifier) => groupIds.has(stringValue(modifier.group_id)));

  return {
    tenantSlug: stringValue(organization.slug) || tenantSlug,
    tenantDisplayName: stringValue(organization.display_name) || tenantSlug,
    tenantCurrency: 'BRL',
    freeShippingThresholdCents: null,
    whatsappNumber: null,
    categories: categories.map((category) => ({
      id: stringValue(category.id),
      name: stringValue(category.name),
      slug: stringValue(category.slug),
      description: nullableString(category.description),
    })),
    products: products.map((product) => ({
      id: stringValue(product.id),
      categoryId: stringValue(product.category_id),
      name: stringValue(product.name),
      slug: stringValue(product.slug),
      description: nullableString(product.description),
      emoji: nullableString(product.emoji),
      priceCents: numberValue(product.price_cents),
      modifierGroups: groups.filter((group) => group.product_id === product.id).map((group) => ({
        id: stringValue(group.id),
        name: stringValue(group.name),
        minSelect: numberValue(group.min_select),
        maxSelect: numberValue(group.max_select),
        isRequired: group.is_required === true,
        modifiers: modifiers.filter((modifier) => modifier.group_id === group.id).map((modifier) => ({
          id: stringValue(modifier.id),
          name: stringValue(modifier.name),
          priceDeltaCents: numberValue(modifier.price_delta_cents),
        })),
      })),
    })),
    recommendationRules: recommendationRules.map((rule) => ({
      id: stringValue(rule.id),
      kind: recommendationKind(rule.kind),
      name: stringValue(rule.name),
      triggerProductId: nullableString(rule.trigger_product_id),
      recommendedProductId: nullableString(rule.recommended_product_id),
      thresholdCents: nullableNumber(rule.threshold_cents),
      priority: numberValue(rule.priority),
      benefit: nullableString((rule.config as Record<string, unknown> | null)?.benefit),
    })),
  };
}

async function unwrapAllRows(
  result: PromiseLike<{ data: unknown; error: { message: string } | null }> | {
    data: unknown;
    error: { message: string } | null;
  },
  errorCode: string,
): Promise<Array<Record<string, unknown>>> {
  const ordered = (result as SupabaseQueryLike).order('id', { ascending: true });
  const rows: Array<Record<string, unknown>> = [];
  for (let offset = 0; ; offset += CATALOG_SOURCE_PAGE_SIZE) {
    const { data, error } = await ordered.range(offset, offset + CATALOG_SOURCE_PAGE_SIZE - 1);
    if (error) throw new Error(`${errorCode}: ${error.message}`);
    const page = Array.isArray(data) ? data as Array<Record<string, unknown>> : [];
    rows.push(...page);
    if (page.length < CATALOG_SOURCE_PAGE_SIZE) return rows;
  }
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function recommendationKind(value: unknown): AthosCatalogRecommendationRule['kind'] {
  switch (value) {
    case 'upsell':
    case 'cross_sell':
    case 'upgrade':
    case 'combo':
    case 'order_bump':
    case 'cart_goal':
      return value;
    default:
      throw new Error('food_agent_recommendation_rule_kind_invalid');
  }
}

function numberValue(value: unknown): number {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : 0;
}

interface RawCatalogShape {
  tenant: {
    slug: string;
    display_name: string;
    currency: string;
    free_shipping_threshold_cents: number | null;
    whatsapp_number: string | null;
  };
  categories: Array<{
    id: string;
    name: string;
    slug: string;
    description: string | null;
  }>;
  products: Array<{
    id: string;
    category_id: string;
    name: string;
    slug: string;
    description: string | null;
    emoji: string | null;
    price_cents: number;
    modifier_groups: Array<{
      id: string;
      name: string;
      min_select: number;
      max_select: number;
      is_required: boolean;
      modifiers: Array<{
        id: string;
        name: string;
        price_delta_cents: number;
      }>;
    }>;
  }>;
  recommendation_rules?: Array<{
    id: string;
    kind: string;
    name: string;
    trigger_product_id: string | null;
    recommended_product_id: string | null;
    threshold_cents: number | null;
    priority: number;
    benefit?: string | null;
  }>;
}

function normalizeCatalog(tenantSlug: string, raw: RawCatalogShape): AthosCatalog {
  return {
    tenantSlug: raw.tenant.slug ?? tenantSlug,
    tenantDisplayName: raw.tenant.display_name,
    tenantCurrency: raw.tenant.currency,
    freeShippingThresholdCents: raw.tenant.free_shipping_threshold_cents,
    whatsappNumber: raw.tenant.whatsapp_number,
    categories: raw.categories.map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      description: c.description,
    })),
    products: raw.products.map((p) => ({
      id: p.id,
      categoryId: p.category_id,
      name: p.name,
      slug: p.slug,
      description: p.description,
      emoji: p.emoji,
      priceCents: p.price_cents,
      modifierGroups: (p.modifier_groups ?? []).map((g) => ({
        id: g.id,
        name: g.name,
        minSelect: g.min_select,
        maxSelect: g.max_select,
        isRequired: g.is_required,
        modifiers: (g.modifiers ?? []).map((m) => ({
          id: m.id,
          name: m.name,
          priceDeltaCents: m.price_delta_cents,
        })),
      })),
    })),
    recommendationRules: (raw.recommendation_rules ?? []).map((rule) => ({
      id: rule.id,
      kind: recommendationKind(rule.kind),
      name: rule.name,
      triggerProductId: rule.trigger_product_id,
      recommendedProductId: rule.recommended_product_id,
      thresholdCents: rule.threshold_cents,
      priority: rule.priority,
      benefit: rule.benefit ?? null,
    })),
  };
}

function normalize(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function matchScore(productName: string, query: string): number {
  if (productName === query) return 100;
  if (productName.includes(query)) return 60;
  if (query.includes(productName) && productName.length >= 4) return 40;
  const productTokens = productName.split(' ').filter((t) => t.length >= 3);
  const queryTokens = query.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3);
  const productTokenSet = new Set(productTokens.map((token) => token.replace(/[()]/g, '')));
  const overlap = queryTokens.filter((token) => productTokenSet.has(token));
  if (overlap.length === 0) return 0;
  // Give more weight to all requested words matching, so "Tropical Grande"
  // chooses "Pizza Tropical (Grande)" over another product with "Tropical".
  return 20 + overlap.length * 15 + (overlap.length === queryTokens.length ? 25 : 0);
}

