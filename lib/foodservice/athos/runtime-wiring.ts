/**
 * Orquestrador runtime do bridge de pedidos Sarah, com compatibilidade
 * para a integração histórica Athos.
 *
 * Conecta os modulos puros (order-state, order-adapter, order-mirror,
 * confirmation, cart-store, recovery) ao caminho REAL do runtime:
 *   - le catalogs do Supabase
 *   - escreve em contacts.source_metadata + conversations.metadata
 *   - usa provedor externo somente quando configurado para a organização
 *   - sem provedor, grava diretamente em orders + food_order_items
 *   - recupera apos crash antes do espelho
 *
 * O caminho interno é idempotente e transacional; o adapter Athos permanece
 * disponível apenas como compatibilidade explícita.
 */

import type pg from 'pg';
import { randomUUID } from 'node:crypto';

import type {
  AthosCatalog,
} from './athos-catalog';
import {
  createAthosOrder,
  type AthosOrderWriteInput,
} from './order-adapter';
import {
  transitionAthosOrder,
  type AthosOrderState,
  type AthosDeliveryAddressDraft,
  type AthosCartItem,
  type AthosOrderSnapshot,
  emptyAthosOrderSnapshot,
} from './order-state';
import {
  confirmAthosOrder,
  createConfirmationToken,
} from './confirmation';
import { customerAcceptsOfferedProduct, customerMessageIdentifiesProduct, detectAndResolveCartSelection } from './cart-selection';
import {
  assistantAskedToConfirmOrder,
  detectContextualOrderConfirmation,
  detectExplicitConfirmation,
} from './confirmation-detector';
import {
  computeIdempotencyKeyFromConversation,
  createInternalCrmOrder,
  loadAthosSnapshotFromMetadata,
  makePgOrderMirrorClient,
  persistAthosSnapshot,
  persistPartySize,
  resolveConfiguredOrderProvider,
  readAthosCatalogForTenant,
  loadFoodserviceOperationSettings,
} from './runtime-repository';
import {
  mirrorAthosOrderToCrm,
  type OrderMirrorResult,
} from './order-mirror';
import { buildRecoveryOutcome } from './recovery';
import { quoteDelivery } from '../delivery-policy';
import { searchFoodCatalogProducts } from '../../mcp/tools/foodservice-catalog-search';

export interface RuntimeWiringDeps {
  pool: pg.Pool;
  organizationId: string;
  contactId: string;
  conversationId: string;
  tenantSlug: string;
  contactName?: string | null;
  /** Snapshot imutável do catálogo reutilizado apenas durante este turno. */
  catalogCache?: RuntimeCatalogReadCache;
  /** Relógio injetável para harnesses; produção usa o horário corrente. */
  now?: Date;
}

export interface RuntimeCatalogReadCache {
  current?: Promise<AthosCatalog>;
}

function readCatalogForTurn(deps: RuntimeWiringDeps): Promise<AthosCatalog> {
  if (deps.catalogCache === undefined) return readAthosCatalogForTenant(deps);
  deps.catalogCache.current ??= readAthosCatalogForTenant(deps);
  return deps.catalogCache.current;
}

function readPackageVolumeMl(product: AthosCatalog['products'][number]): number | null {
  const searchableText = `${product.name} ${product.description ?? ''}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR');
  const match = searchableText.match(/(?:^|[^\d])(\d+(?:[.,]\d+)?)\s*(litros?|ml|l)\b/);
  if (match === null) return null;

  const amount = Number(match[1]?.replace(',', '.'));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return match[2] === 'ml' ? amount : amount * 1000;
}

function selectCategoryRecommendationCandidates(
  products: ReadonlyArray<AthosCatalog['products'][number]>,
): AthosCatalog['products'][number][] {
  const byPrice = [...products].sort(
    (left, right) => left.priceCents - right.priceCents || left.name.localeCompare(right.name),
  );
  const candidates = byPrice.slice(0, 3);
  const largestPackage = products
    .map((product) => ({ product, volumeMl: readPackageVolumeMl(product) }))
    .filter((entry): entry is { product: AthosCatalog['products'][number]; volumeMl: number } => entry.volumeMl !== null)
    .sort((left, right) => right.volumeMl - left.volumeMl
      || left.product.priceCents - right.product.priceCents
      || left.product.name.localeCompare(right.product.name))[0]?.product;

  if (largestPackage !== undefined && !candidates.some(({ id }) => id === largestPackage.id)) {
    if (candidates.length === 3) candidates[2] = largestPackage;
    else candidates.push(largestPackage);
  }

  return candidates;
}

export interface RuntimeWiringOutcome {
  handled: boolean;
  responseText: string;
  partySize: number | null;
  cartItems: ReadonlyArray<AthosCartItem>;
  state: AthosOrderState | 'no_change';
  errorCode: string | null;
  fulfillment: 'delivery' | 'pickup' | null;
}

export type FoodserviceAction =
  | { action: 'search_catalog'; query: string }
  | { action: 'recommend_products'; query: string; excludeProductIds?: ReadonlyArray<string>; priceCeilingCents?: number }
  | { action: 'quote_items'; items: ReadonlyArray<{ productId: string; quantity: number }>; budgetCents?: number }
  | { action: 'get_cart' }
  | { action: 'add_item'; productId: string; quantity: number; notes?: ReadonlyArray<string>; modifierIds?: ReadonlyArray<string> }
  | { action: 'remove_item'; productId: string }
  | { action: 'set_quantity'; productId: string; quantity: number }
  | {
      action: 'set_checkout';
      fulfillment?: 'delivery' | 'pickup';
      address?: string;
      paymentMethod?: 'pix' | 'cash' | 'credit_card' | 'debit_card';
      cashChangeNeeded?: boolean;
      cashChangeForCents?: number;
    }
  | { action: 'confirm_order' };

export type FoodserviceActionResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: { code: string; details?: Record<string, unknown> } };

/** Structured data/actions for the Sarah runtime. No customer-facing copy is generated here. */
export async function runFoodserviceAction(
  deps: RuntimeWiringDeps,
  action: FoodserviceAction,
  trustedInboundText = '',
  trustedPreviousAssistantText = '',
): Promise<FoodserviceActionResult> {
  let snapshot = await loadAthosSnapshotFromMetadata(deps);
  if (action.action === 'quote_items') {
    if (action.items.length === 0 || action.items.length > 10) {
      return { ok: false, error: { code: 'quote_items_invalid' } };
    }
    if (action.items.some(({ quantity }) => !Number.isInteger(quantity) || quantity < 1 || quantity > 99)) {
      return { ok: false, error: { code: 'quote_quantity_invalid' } };
    }
    const catalog = await readCatalogForTurn(deps);
    const productById = new Map(catalog.products.map((product) => [product.id, product]));
    const quotedItems = action.items.map(({ productId, quantity }) => {
      const product = productById.get(productId);
      if (!product) return null;
      return {
        product_id: product.id,
        name: product.name,
        unit_price_cents: product.priceCents,
        quantity,
        line_total_cents: product.priceCents * quantity,
      };
    });
    if (quotedItems.some((item) => item === null)) {
      return { ok: false, error: { code: 'quote_product_unavailable' } };
    }
    const validItems = quotedItems.filter((item): item is NonNullable<typeof item> => item !== null);
    const totalCents = validItems.reduce((total, item) => total + item.line_total_cents, 0);
    return {
      ok: true,
      data: {
        items: validItems,
        subtotal_cents: totalCents,
        ...(action.budgetCents !== undefined ? {
          budget_cents: action.budgetCents,
          within_item_budget: totalCents <= action.budgetCents,
        } : {}),
        delivery_fee_included: false,
      },
    };
  }
  if (action.action === 'search_catalog' || action.action === 'recommend_products') {
    const catalog = await readCatalogForTurn(deps);
    const ranked = searchFoodCatalogProducts({
      products: catalog.products.map((product, sort_order) => ({
        id: product.id,
        category_id: product.categoryId,
        name: product.name,
        description: product.description,
        price_cents: product.priceCents,
        is_available: true,
        sort_order,
      })),
      categories: catalog.categories.map((category) => ({
        id: category.id,
        name: category.name,
        description: category.description,
      })),
      term: action.query,
      availableOnly: true,
    });
    const excluded = new Set(action.action === 'recommend_products' ? action.excludeProductIds ?? [] : []);
    const strongestScore = ranked[0]?.score ?? 0;
    const relevantMatches = action.action === 'recommend_products'
      ? (strongestScore >= 400 ? ranked.filter(({ score }) => score === strongestScore) : [])
      : (strongestScore >= 800 ? ranked.filter(({ score }) => score === strongestScore) : ranked);
    const matches = relevantMatches.filter(({ product }) => !excluded.has(product.id)
      && (action.action !== 'recommend_products' || action.priceCeilingCents === undefined
        || product.price_cents < action.priceCeilingCents));
    // Keep retrieval exhaustive for explicit category queries. Product-like
    // searches keep only their strongest lexical matches; broad recommendation
    // language uses the category candidates below instead of repeating every
    // partial match from the chosen product's category.
    const categoryOverview = action.action === 'recommend_products'
      ? catalog.categories.map((category) => {
          const categoryProducts = catalog.products.filter((product) => product.categoryId === category.id
            && (action.priceCeilingCents === undefined || product.priceCents < action.priceCeilingCents));
          const prices = categoryProducts.map((product) => product.priceCents);
          const cheapest = [...categoryProducts].sort(
            (left, right) => left.priceCents - right.priceCents || left.name.localeCompare(right.name),
          )[0];
          const candidateProducts = selectCategoryRecommendationCandidates(categoryProducts)
            .map((product) => ({
              id: product.id,
              name: product.name,
              price_cents: product.priceCents,
              available: true,
              category: category.name,
            }));
          return {
            category_id: category.id,
            name: category.name,
            available_products: categoryProducts.length,
            recommendation_candidates: candidateProducts,
            ...(cheapest ? {
              cheapest_product: {
                id: cheapest.id,
                name: cheapest.name,
                price_cents: cheapest.priceCents,
              },
            } : {}),
            ...(prices.length > 0 ? {
              min_price_cents: Math.min(...prices),
              max_price_cents: Math.max(...prices),
            } : {}),
          };
        })
      : [];
    const productById = new Map(catalog.products.map((product) => [product.id, product]));
    const cartProductIds = new Set(snapshot.cartItems.map((item) => item.externalProductId));
    const subtotalCents = computeTotalCents(snapshot.cartItems);
    const relevantRules = action.action === 'recommend_products'
      ? catalog.recommendationRules
        .filter((rule) => rule.kind !== 'cart_goal')
        .filter((rule) => rule.triggerProductId === null || cartProductIds.has(rule.triggerProductId))
        .filter((rule) => rule.recommendedProductId !== null && !excluded.has(rule.recommendedProductId))
        .filter((rule) => !cartProductIds.has(rule.recommendedProductId!))
        .sort((left, right) => left.priority - right.priority || left.name.localeCompare(right.name))
      : [];
    const toProductData = (productId: string) => {
      const product = productById.get(productId);
      if (!product) return null;
      const category = catalog.categories.find((item) => item.id === product.categoryId)?.name;
      return {
        id: product.id,
        name: product.name,
        price_cents: product.priceCents,
        available: true,
        ...(category ? { category } : {}),
        ...(product.description ? { description: product.description } : {}),
        ...(product.modifierGroups.length > 0 ? { modifier_groups: product.modifierGroups } : {}),
      };
    };
    const priceAlternatives = action.action === 'recommend_products' && action.priceCeilingCents !== undefined
      ? catalog.categories.flatMap((category) => {
          const cheapest = catalog.products
            .filter((product) => product.categoryId === category.id
              && product.priceCents < action.priceCeilingCents!
              && !excluded.has(product.id))
            .sort((left, right) => left.priceCents - right.priceCents || left.name.localeCompare(right.name))[0];
          return cheapest === undefined ? [] : [{
            category_id: category.id,
            category: category.name,
            product: toProductData(cheapest.id),
          }];
        })
      : [];
    return {
      ok: true,
      data: {
        total: matches.length,
        ...(catalog.menuUrl ? { menu_url: catalog.menuUrl } : {}),
        ...(action.action === 'recommend_products' ? { catalog_active_total: catalog.products.length } : {}),
        products: action.action === 'recommend_products'
          ? matches.map(({ product }) => toProductData(product.id))
          : matches.map(({ product }) => toProductData(product.id)),
        ...(action.action === 'recommend_products' ? {
          category_overview: categoryOverview,
          ...(action.priceCeilingCents !== undefined ? {
            price_ceiling_cents: action.priceCeilingCents,
            price_alternatives: priceAlternatives,
          } : {}),
          recommendation_rules_present: relevantRules.length > 0,
          cart_context: {
            product_ids: [...cartProductIds],
            subtotal_cents: subtotalCents,
          },
          recommendations: relevantRules.flatMap((rule) => {
            const product = rule.recommendedProductId ? toProductData(rule.recommendedProductId) : null;
            return product === null ? [] : [{
              rule_id: rule.id,
              kind: rule.kind,
              name: rule.name,
              trigger_product_id: rule.triggerProductId,
              threshold_cents: rule.thresholdCents,
              threshold_met: rule.thresholdCents === null || subtotalCents >= rule.thresholdCents,
              priority: rule.priority,
              benefit: rule.benefit,
              product,
            }];
          }),
        } : {}),
      },
    };
  }
  if (action.action === 'get_cart') {
    return { ok: true, data: snapshotData(snapshot) };
  }
  if (action.action === 'add_item') {
    const catalog = await readCatalogForTurn(deps);
    const requestedProduct = catalog.products.find((candidate) => candidate.id === action.productId);
    if (!requestedProduct) return { ok: false, error: { code: 'product_not_found' } };
    const nextBase = snapshot.state === 'completed' || snapshot.state === 'crm_recorded'
      ? emptyAthosOrderSnapshot()
      : snapshot;
    let product = requestedProduct;
    if (!customerMessageIdentifiesProduct(trustedInboundText, requestedProduct.name)) {
      const productsAlreadyInCart = new Set(nextBase.cartItems.map((item) => item.externalProductId));
      const acceptedOfferProducts = catalog.products.filter((candidate) =>
        !productsAlreadyInCart.has(candidate.id) &&
        customerAcceptsOfferedProduct(trustedInboundText, trustedPreviousAssistantText, candidate.name),
      );
      if (acceptedOfferProducts.length === 1) {
        // O aceite refere-se ao SKU que o próprio agente ofereceu, mesmo que
        // a LLM tenha enviado outro ID da mesma família no argumento da tool.
        product = acceptedOfferProducts[0]!;
      } else {
        return {
          ok: false,
          error: {
            code: 'product_selection_not_in_current_message',
            details: { product_id: requestedProduct.id, product_name: requestedProduct.name },
          },
        };
      }
    }
    if (!Number.isInteger(action.quantity) || action.quantity < 1 || action.quantity > 99) {
      return { ok: false, error: { code: 'invalid_quantity' } };
    }
    const existingItem = nextBase.cartItems.find((item) => item.externalProductId === product.id);
    if (existingItem) {
      return {
        ok: false,
        error: {
          code: 'product_already_in_cart',
          details: { existing_quantity: existingItem.quantity, action_required: 'set_quantity_only_if_customer_requested_change' },
        },
      };
    }
    const selectedModifierIds = new Set(action.modifierIds ?? []);
    const knownModifiers = product.modifierGroups.flatMap((group) => group.modifiers);
    if ([...selectedModifierIds].some((id) => !knownModifiers.some((modifier) => modifier.id === id))) {
      return { ok: false, error: { code: 'modifier_not_found' } };
    }
    for (const group of product.modifierGroups) {
      const selectedCount = group.modifiers.filter((modifier) => selectedModifierIds.has(modifier.id)).length;
      if (selectedCount < group.minSelect) return { ok: false, error: { code: 'modifier_selection_required' } };
      if (selectedCount > group.maxSelect) return { ok: false, error: { code: 'modifier_selection_exceeded' } };
    }
    const item: AthosCartItem = {
      externalProductId: product.id,
      productName: product.name,
      quantity: action.quantity,
      unitPriceCents: product.priceCents,
      modifiers: knownModifiers.filter((modifier) => selectedModifierIds.has(modifier.id))
        .map((modifier) => ({ name: modifier.name, priceDeltaCents: modifier.priceDeltaCents })),
      ...(action.notes?.length ? { notes: [...new Set(action.notes.map((note) => note.trim()).filter(Boolean))] } : {}),
    };
    const requestedFulfillment = fulfillmentFromText(trustedInboundText);
    const operation = requestedFulfillment === null
      ? null
      : await loadFoodserviceOperationSettings(deps.pool, deps.organizationId);
    const requestedFulfillmentEnabled = requestedFulfillment === null
      ? false
      : requestedFulfillment === 'delivery' ? operation?.delivery_enabled === true : operation?.pickup_enabled === true;
    const fulfillmentUpdate = requestedFulfillmentEnabled && requestedFulfillment !== null
      ? requestedFulfillment === 'pickup'
        ? { fulfillment: 'pickup' as const, deliveryAddress: null, deliveryAddressDraft: null,
            deliveryCity: null, deliveryNeighborhood: null, deliveryFeeCents: 0 }
        : { fulfillment: 'delivery' as const, deliveryCity: null, deliveryNeighborhood: null,
            deliveryFeeCents: null }
      : {};
    const next = await persistAthosSnapshot(deps, {
      ...nextBase,
      cartItems: mergeCart(nextBase.cartItems, [item]),
      state: 'collecting_checkout',
      ...fulfillmentUpdate,
      updatedAt: new Date().toISOString(),
    });
    return { ok: true, data: snapshotData(next) };
  }
  if (action.action === 'remove_item' || action.action === 'set_quantity') {
    if (action.action === 'set_quantity' && (!Number.isInteger(action.quantity) || action.quantity < 1 || action.quantity > 99)) {
      return { ok: false, error: { code: 'invalid_quantity' } };
    }
    if (!snapshot.cartItems.some((item) => item.externalProductId === action.productId)) {
      return { ok: false, error: { code: 'cart_item_not_found' } };
    }
    const cartItems = action.action === 'remove_item'
      ? snapshot.cartItems.filter((item) => item.externalProductId !== action.productId)
      : snapshot.cartItems.map((item) => item.externalProductId === action.productId
          ? { ...item, quantity: action.quantity }
          : item);
    const next = await persistAthosSnapshot(deps, {
      ...snapshot,
      cartItems,
      state: 'collecting_checkout',
      confirmationToken: '',
      updatedAt: new Date().toISOString(),
    });
    return { ok: true, data: snapshotData(next) };
  }
  if (action.action === 'set_checkout') {
    const operation = await loadFoodserviceOperationSettings(deps.pool, deps.organizationId);
    const next: AthosOrderSnapshot = { ...snapshot };
    let addressError: { code: string; details?: Record<string, unknown> } | null = null;
    let checkoutDataError: { code: string } | null = null;
    const explicitlyStatedFulfillment = fulfillmentFromText(trustedInboundText);
    const requestedFulfillment = explicitlyStatedFulfillment ?? action.fulfillment ?? undefined;
    if (requestedFulfillment !== undefined) {
      const enabled = requestedFulfillment === 'delivery' ? operation?.delivery_enabled : operation?.pickup_enabled;
      if (enabled !== true) return { ok: false, error: { code: 'fulfillment_unavailable' } };
      const previousFulfillment = next.fulfillment;
      next.fulfillment = requestedFulfillment;
      if (requestedFulfillment === 'pickup') {
        next.deliveryAddress = null;
        next.deliveryAddressDraft = null;
        next.deliveryCity = null;
        next.deliveryNeighborhood = null;
        next.deliveryFeeCents = 0;
      } else if (previousFulfillment !== 'delivery') {
        next.deliveryCity = null;
        next.deliveryNeighborhood = null;
        next.deliveryFeeCents = null;
      }
    }
    const existingDraft = next.deliveryAddressDraft
      ?? parseDeliveryAddressDraft(next.deliveryAddress ?? '', operation?.service_areas ?? []);
    const inboundContainsAddress = next.fulfillment === 'delivery'
      && isAddressCorrectionInput(trustedInboundText, operation?.service_areas ?? [], existingDraft);
    // Persist explicit address facts from the current customer message even if
    // the model's tool arguments omit `address`. The inbound message is the
    // source of truth for successive components and corrections.
    const addressInput = inboundContainsAddress ? trustedInboundText : undefined;
    if (addressInput !== undefined) {
      // Address is meaningful only for delivery. LLM tool payloads may include
      // stale/irrelevant address data while the customer selects pickup; it
      // must not invalidate the other explicitly selected checkout fields.
      if (next.fulfillment !== 'pickup') {
        if (next.fulfillment !== 'delivery') return { ok: false, error: { code: 'delivery_requires_delivery_fulfillment' } };
        const draft = mergeDeliveryAddressDraft(
          existingDraft,
          addressInput,
          operation?.service_areas ?? [],
        );
        next.deliveryAddressDraft = draft;
        next.deliveryAddress = formatDeliveryAddressDraft(draft);
        // Toda correção invalida o cálculo anterior; só a política pode restaurá-lo.
        next.deliveryCity = null;
        next.deliveryNeighborhood = null;
        next.deliveryFeeCents = null;
        next.confirmationToken = '';
        const address = validateAndQuoteAddress(draft, next.cartItems, operation, deps.now);
        if (address.kind === 'ok') {
          next.deliveryCity = address.city;
          next.deliveryNeighborhood = address.neighborhood;
          next.deliveryFeeCents = address.feeCents;
        } else {
          addressError = address.kind === 'blocked'
            ? { code: 'delivery_area_blocked' }
            : address.kind === 'outside_area'
              ? { code: 'delivery_area_outside_service_area' }
              : address.kind === 'incomplete'
                ? {
                    code: 'delivery_location_incomplete',
                    details: { missing_fields: address.missingFields, delivery_address: next.deliveryAddress },
                  }
                : { code: 'delivery_policy_unavailable' };
        }
      }
    }
    const explicitlyStatedPayment = paymentMethodFromText(trustedInboundText);
    if (action.paymentMethod !== undefined && explicitlyStatedPayment === null
      && snapshot.paymentMethod !== action.paymentMethod) {
      checkoutDataError = { code: 'payment_method_requires_explicit_user_choice' };
    }
    const requestedPaymentMethod = explicitlyStatedPayment
      ?? (action.paymentMethod === snapshot.paymentMethod ? action.paymentMethod : undefined);
    if (requestedPaymentMethod !== undefined) {
      const configured = operation?.payment_methods ?? [];
      if (!configured.includes(requestedPaymentMethod)) {
        checkoutDataError = { code: 'payment_method_unavailable' };
      } else {
        if (next.paymentMethod !== requestedPaymentMethod) {
          next.cashChangeNeeded = null;
          next.cashChangeForCents = null;
        }
        next.paymentMethod = requestedPaymentMethod;
      }
    }
    if (next.paymentMethod === 'cash') {
      const choice = cashChangeChoiceFromText(
        trustedInboundText,
        trustedPreviousAssistantText,
        snapshot.paymentMethod === 'cash' && (
          snapshot.cashChangeNeeded === null ||
          (snapshot.cashChangeNeeded === true && snapshot.cashChangeForCents === null)
        ),
      );
      if (choice !== null) {
        if ((action.cashChangeNeeded !== undefined || action.cashChangeForCents !== undefined) && (
          (action.cashChangeNeeded !== undefined && action.cashChangeNeeded !== choice.needed) ||
          (action.cashChangeForCents !== undefined && action.cashChangeForCents !== choice.amountCents)
        )) checkoutDataError = { code: 'cash_change_choice_mismatch' };
        next.cashChangeNeeded = choice.needed;
        next.cashChangeForCents = choice.amountCents;
      } else if ((action.cashChangeNeeded !== undefined || action.cashChangeForCents !== undefined) && !(
        action.cashChangeNeeded === snapshot.cashChangeNeeded &&
        action.cashChangeForCents === snapshot.cashChangeForCents
      )) {
        checkoutDataError = { code: 'cash_change_requires_explicit_user_choice' };
      }
    } else {
      next.cashChangeNeeded = null;
      next.cashChangeForCents = null;
    }
    next.state = addressError !== null
      ? 'collecting_checkout'
      : isCheckoutReady(next) ? 'awaiting_confirmation' : 'collecting_checkout';
    if (next.state === 'awaiting_confirmation') next.confirmationToken ||= createConfirmationToken();
    const saved = await persistAthosSnapshot(deps, { ...next, updatedAt: new Date().toISOString() });
    if (addressError !== null) return { ok: false, error: addressError };
    if (checkoutDataError !== null) return { ok: false, error: checkoutDataError };
    return { ok: true, data: snapshotData(saved) };
  }
  const orderTotalCents = computeTotalCents(snapshot.cartItems)
    + (snapshot.fulfillment === 'delivery' ? snapshot.deliveryFeeCents ?? 0 : 0);
  const exactSummaryWasPresented = assistantAskedToConfirmOrder(
    trustedPreviousAssistantText,
    snapshot.cartItems,
    orderTotalCents,
  );
  const contextualConfirmation = detectContextualOrderConfirmation({
    inboundText: trustedInboundText,
    previousAssistantText: trustedPreviousAssistantText,
    items: snapshot.cartItems,
    totalCents: orderTotalCents,
  });
  if (!detectExplicitConfirmation(trustedInboundText) && !contextualConfirmation) {
    return { ok: false, error: { code: 'explicit_confirmation_required' } };
  }
  if (!isCheckoutReady(snapshot)) {
    return { ok: false, error: { code: 'checkout_incomplete', details: snapshotData(snapshot) } };
  }
  if (!exactSummaryWasPresented) {
    return { ok: false, error: { code: 'confirmation_context_mismatch', details: snapshotData(snapshot) } };
  }
  if (snapshot.state === 'collecting_checkout') {
    // Cart edits intentionally invalidate the previous confirmation token. If
    // the customer now confirms, require the latest assistant message to have
    // shown every current item and the exact total before promoting the fresh
    // snapshot back to the normal, idempotent confirmation flow.
    snapshot = await persistAthosSnapshot(deps, {
      ...snapshot,
      state: 'awaiting_confirmation',
      confirmationToken: snapshot.confirmationToken || createConfirmationToken(),
      updatedAt: new Date().toISOString(),
    });
  }
  if (snapshot.state !== 'awaiting_confirmation') {
    return { ok: false, error: { code: 'checkout_incomplete', details: snapshotData(snapshot) } };
  }
  const catalog = await readCatalogForTurn(deps);
  const result = await handleConfirmation(deps, snapshot, trustedInboundText, catalog);
  const finalSnapshot = await loadAthosSnapshotFromMetadata(deps);
  return {
    ok: result.errorCode === null,
    ...(result.errorCode === null
      ? {
          data: {
            ...snapshotData(finalSnapshot),
            order_created: finalSnapshot.state === 'completed',
            order_id: finalSnapshot.crmOrderId ?? finalSnapshot.externalOrderId,
            oms_status: 'pending',
            team_confirmation_required: true,
            payment_method_selected: finalSnapshot.paymentMethod !== null,
            payment_recorded: false,
            payment_status: 'not_collected',
          },
        }
      : { error: { code: result.errorCode } }),
  } as FoodserviceActionResult;
}

/** Persist structured facts from the latest inbound before the model chooses tools. */
export async function captureExplicitCheckoutFactsFromInbound(
  deps: RuntimeWiringDeps,
  inboundText: string,
  previousAssistantText = '',
): Promise<boolean> {
  const snapshot = await loadAthosSnapshotFromMetadata(deps);
  if (snapshot.cartItems.length === 0 || snapshot.state === 'completed' || snapshot.state === 'crm_recorded') return false;

  const operation = await loadFoodserviceOperationSettings(deps.pool, deps.organizationId);
  const requestedFulfillment = fulfillmentFromText(inboundText);
  const currentDraft = snapshot.deliveryAddressDraft
    ?? parseDeliveryAddressDraft(snapshot.deliveryAddress ?? '', operation?.service_areas ?? []);
  const containsAddress = (requestedFulfillment === 'delivery' || snapshot.fulfillment === 'delivery')
    && isAddressCorrectionInput(inboundText, operation?.service_areas ?? [], currentDraft);
  const payment = paymentMethodFromText(inboundText);
  const previousTurnAskedAboutChange = /\btroco\b/i.test(previousAssistantText);
  const changeChoice = (snapshot.paymentMethod === 'cash' || payment === 'cash')
    ? cashChangeChoiceFromText(inboundText, previousAssistantText, previousTurnAskedAboutChange)
    : null;
  if (requestedFulfillment === null && !containsAddress && payment === null && changeChoice === null) return false;

  await runFoodserviceAction(deps, { action: 'set_checkout' }, inboundText, previousAssistantText);
  return true;
}

function snapshotData(snapshot: AthosOrderSnapshot): Record<string, unknown> {
  const missingFields: string[] = [];
  if (snapshot.fulfillment === null) missingFields.push('fulfillment');
  if (snapshot.fulfillment === 'delivery') {
    const draft = snapshot.deliveryAddressDraft;
    if (!(draft?.street ?? snapshot.deliveryAddress)) missingFields.push('delivery_street');
    if (!(snapshot.deliveryNeighborhood ?? draft?.neighborhood)) missingFields.push('delivery_neighborhood');
    if (!(snapshot.deliveryCity ?? draft?.city)) missingFields.push('delivery_city');
  }
  if (snapshot.paymentMethod === null) missingFields.push('payment_method');
  if (snapshot.paymentMethod === 'cash') {
    if (snapshot.cashChangeNeeded === null) missingFields.push('cash_change_choice');
    if (snapshot.cashChangeNeeded === true && snapshot.cashChangeForCents === null) {
      missingFields.push('cash_change_amount');
    }
  }
  return {
    state: snapshot.state,
    cart_items: snapshot.cartItems,
    subtotal_cents: computeTotalCents(snapshot.cartItems),
    fulfillment: snapshot.fulfillment,
    delivery_address: snapshot.deliveryAddress,
    delivery_address_parts: snapshot.deliveryAddressDraft ?? null,
    delivery_city: snapshot.deliveryCity ?? snapshot.deliveryAddressDraft?.city ?? null,
    delivery_neighborhood: snapshot.deliveryNeighborhood ?? snapshot.deliveryAddressDraft?.neighborhood ?? null,
    delivery_fee_cents: snapshot.deliveryFeeCents,
    payment_method: snapshot.paymentMethod,
    cash_change_needed: snapshot.cashChangeNeeded,
    cash_change_for_cents: snapshot.cashChangeForCents,
    missing_fields: missingFields,
    checkout_ready: isCheckoutReady(snapshot),
  };
}

export async function handleFoodserviceOrderTurn(
  deps: RuntimeWiringDeps,
  inboundText: string,
): Promise<RuntimeWiringOutcome> {
  const previousSnapshot = await loadAthosSnapshotFromMetadata(deps);
  const confirmationMatch = detectExplicitConfirmation(inboundText);

  // Saudações e conversa geral não precisam carregar o cardápio. Mantém o
  // GPT responsável pelo atendimento normal e reserva este bridge para turnos
  // que realmente podem alterar um pedido.
  if (
    previousSnapshot.cartItems.length === 0 &&
    !confirmationMatch &&
    !ORDER_OR_MENU_SIGNAL_RE.test(inboundText)
  ) {
    return {
      handled: false,
      responseText: '',
      partySize: previousSnapshot.partySize,
      cartItems: previousSnapshot.cartItems,
      state: 'no_change',
      errorCode: null,
      fulfillment: previousSnapshot.fulfillment,
    };
  }

  const catalog = await readCatalogForTurn(deps);

  if (confirmationMatch && previousSnapshot.cartItems.length > 0) {
    return handleConfirmation(deps, previousSnapshot, inboundText, catalog);
  }

  const cartSelection = detectAndResolveCartSelection(inboundText, catalog);
  if (cartSelection.unresolvedNames.length > 0) {
    return {
      // Ausência no catálogo não é operação nem autorização para handoff. Deixe
      // a LLM responder com alternativas verificadas; ela pode solicitar humano
      // apenas quando a conversa ou a política operacional justificar.
      handled: false,
      responseText: '',
      partySize: previousSnapshot.partySize,
      cartItems: previousSnapshot.cartItems,
      state: previousSnapshot.state,
      errorCode: null,
      fulfillment: previousSnapshot.fulfillment,
    };
  }
  if (cartSelection.ambiguousNames.length > 0) {
    return {
      handled: true,
      responseText: `Temos mais de um tamanho para ${cartSelection.ambiguousNames.join(', ')}. Você prefere Grande ou Individual?`,
      partySize: previousSnapshot.partySize,
      cartItems: previousSnapshot.cartItems,
      state: previousSnapshot.state,
      errorCode: null,
      fulfillment: previousSnapshot.fulfillment,
    };
  }
  if (cartSelection.matched) {
    return handleCartSelection(
      deps,
      previousSnapshot,
      cartSelection,
      fulfillmentFromText(inboundText) ?? previousSnapshot.fulfillment,
      inboundText,
    );
  }

  if (previousSnapshot.cartItems.length > 0 && previousSnapshot.state === 'collecting_checkout') {
    return progressCheckout(deps, previousSnapshot, inboundText);
  }

  if (
    previousSnapshot.cartItems.length > 0 &&
    previousSnapshot.state !== 'completed' &&
    previousSnapshot.state !== 'crm_recorded'
  ) {
    const responseText = previousSnapshot.state === 'awaiting_confirmation'
      ? 'Entendi os detalhes. O pedido ainda não foi enviado nem registrado. ' +
        'Para eu tentar concluir pela integração, responda “confirmo o pedido”.'
      : 'Não consegui confirmar o registro do pedido na integração. Portanto, ele ainda não está confirmado. ' +
        'O carrinho ficou salvo para conferência.';
    return {
      handled: true,
      responseText,
      partySize: previousSnapshot.partySize,
      cartItems: previousSnapshot.cartItems,
      state: previousSnapshot.state,
      errorCode: null,
      fulfillment: previousSnapshot.fulfillment,
    };
  }

  return {
    handled: false,
    responseText: '',
    partySize: previousSnapshot.partySize,
    cartItems: previousSnapshot.cartItems,
    state: 'no_change',
    errorCode: null,
    fulfillment: previousSnapshot.fulfillment,
  };
}

const ORDER_OR_MENU_SIGNAL_RE =
  /\b(?:card[aá]pio|menu|pizza|pizzas|pedido|pedir|encomenda|comprar|quero|preciso|tortas?|bolos?|retirada|retirar|delivery|entrega|entregar|pix|pagamento|pagar|amanh[aã]|hoje)\b/i;

async function handleConfirmation(
  deps: RuntimeWiringDeps,
  previousSnapshot: AthosOrderSnapshot,
  inboundText: string,
  catalog: AthosCatalog,
): Promise<RuntimeWiringOutcome> {
  if (previousSnapshot.state === 'crm_recorded' || previousSnapshot.state === 'completed') {
    return outcome(previousSnapshot, 'Esse pedido já foi registrado. Se quiser, posso iniciar outro pedido.', null);
  }
  if (previousSnapshot.state !== 'awaiting_confirmation' || !isCheckoutReady(previousSnapshot)) {
    const collecting = previousSnapshot.state === 'awaiting_confirmation'
      ? await persistAthosSnapshot(deps, { ...previousSnapshot, state: 'collecting_checkout' })
      : previousSnapshot;
    return progressCheckout(deps, collecting, inboundText);
  }

  const orderProvider = await resolveConfiguredOrderProvider(deps.pool, deps.organizationId);
  const confirmation = confirmAthosOrder(
    previousSnapshot,
    previousSnapshot.confirmationToken,
    previousSnapshot.partySize,
    orderProvider === 'athos' ? 'submitting_to_athos' : 'persisting_internal',
  );
  let next = confirmation.snapshot;

  const idempotencyKey = computeIdempotencyKeyFromConversation(
    deps,
    orderProvider === 'athos' ? undefined : confirmation.consumedToken,
  );
  const orderInput: AthosOrderWriteInput = {
    organizationId: deps.organizationId,
    contactId: deps.contactId,
    partySize: next.partySize,
    cartItems: next.cartItems,
    idempotencyKey,
    confirmationToken: confirmation.consumedToken,
    totalCents: computeTotalCents(next.cartItems) + (next.fulfillment === 'delivery' ? next.deliveryFeeCents ?? 0 : 0),
    fulfillment: next.fulfillment,
    deliveryAddress: next.deliveryAddress,
    deliveryFeeCents: next.deliveryFeeCents ?? 0,
    paymentMethod: next.paymentMethod,
    cashChangeNeeded: next.cashChangeNeeded,
    cashChangeForCents: next.cashChangeForCents,
  };

  try {
    if (orderProvider === 'internal') {
      const created = await createInternalCrmOrder(deps.pool, {
        organizationId: deps.organizationId,
        contactId: deps.contactId,
        conversationId: deps.conversationId,
        idempotencyKey,
        partySize: next.partySize,
        cartItems: next.cartItems,
        totalCents: orderInput.totalCents,
        fulfillment: next.fulfillment,
        deliveryAddress: next.deliveryAddress,
        deliveryFeeCents: next.deliveryFeeCents ?? 0,
        paymentMethod: next.paymentMethod,
        cashChangeNeeded: next.cashChangeNeeded,
        cashChangeForCents: next.cashChangeForCents,
      });
      next = transitionAthosOrder(next, 'crm_recorded', {
        crmOrderId: created.orderId,
        externalOrderId: null,
        lastError: null,
      });
      next = await persistAthosSnapshot(deps, next);
      next = transitionAthosOrder(next, 'completed');
      next = await persistAthosSnapshot(deps, next);
      return {
        handled: true,
        responseText: `Pedido registrado para a equipe. Total: R$ ${(orderInput.totalCents / 100).toFixed(2)}.`,
        partySize: next.partySize,
        cartItems: next.cartItems,
        state: next.state,
        errorCode: null,
        fulfillment: next.fulfillment,
      };
    }

    const athosCreated = await createAthosOrder(orderInput);
    next = transitionAthosOrder(next, 'athos_created', {
      externalOrderId: athosCreated.externalOrderId,
    });
    next = await persistAthosSnapshot(deps, next);

    const mirror = await mirrorAthosOrderToCrm(
      makePgOrderMirrorClient(deps.pool),
      {
        organizationId: deps.organizationId,
        contactId: deps.contactId,
        conversationId: deps.conversationId,
        athosCreated,
        cartItems: next.cartItems,
        partySize: next.partySize,
        idempotencyKey,
        externalProvider: 'athos',
      },
    );
    next = transitionAthosOrder(next, 'crm_recorded', {
      crmOrderId: mirror.crmOrderId,
    });
    next = await persistAthosSnapshot(deps, next);

    next = transitionAthosOrder(next, 'completed');
    next = await persistAthosSnapshot(deps, next);

    return {
      handled: true,
      responseText: `Pedido criado na Athos. ID: ${athosCreated.externalOrderId}. Total: R$ ${(orderInput.totalCents / 100).toFixed(2)}.`,
      partySize: next.partySize,
      cartItems: next.cartItems,
      state: next.state,
      errorCode: null,
      fulfillment: previousSnapshot.fulfillment,
    };
  } catch (err) {
    const code = (err as { code: string }).code ?? 'athos_order_write_failed';
    next = transitionAthosOrder(next, 'reconciliation_required', {
      lastError: code,
      attempts: next.attempts + 1,
    });
    next = await persistAthosSnapshot(deps, next);
    const tenantName = catalog.tenantDisplayName;
    const failureText = orderProvider === 'internal'
      ? 'Não consegui registrar o pedido no CRM. O carrinho ficou salvo para tentar novamente.'
      : code === 'athos_order_write_unavailable'
        ? `${tenantName}: a Athos ainda nao autorizou a escrita de pedido por aqui. Seu carrinho e party size estao salvos; eu retento assim que a integracao for liberada.`
        : `${tenantName}: nao consegui fechar o pedido na Athos (${code}). Seu carrinho esta salvo; tenta de novo daqui a pouco.`;
    return {
      handled: true,
      responseText: failureText,
      partySize: next.partySize,
      cartItems: next.cartItems,
      state: next.state,
      errorCode: code,
      fulfillment: next.fulfillment,
    };
  }
}

async function handleCartSelection(
  deps: RuntimeWiringDeps,
  previousSnapshot: AthosOrderSnapshot,
  selection: { items: ReadonlyArray<AthosCartItem>; unresolvedNames: ReadonlyArray<string> },
  fulfillment: 'delivery' | 'pickup' | null,
  inboundText: string,
): Promise<RuntimeWiringOutcome> {
  const startingNewOrder = previousSnapshot.state === 'completed';
  const merged = mergeCart(startingNewOrder ? [] : previousSnapshot.cartItems, selection.items);
  let next: AthosOrderSnapshot = {
    ...previousSnapshot,
    cartItems: merged,
    state: 'collecting_checkout',
    fulfillment: startingNewOrder ? fulfillmentFromText(inboundText) : fulfillment,
    deliveryAddress: startingNewOrder ? null : previousSnapshot.deliveryAddress,
    deliveryCity: startingNewOrder ? null : previousSnapshot.deliveryCity,
    deliveryNeighborhood: startingNewOrder ? null : previousSnapshot.deliveryNeighborhood,
    deliveryFeeCents: fulfillment === 'pickup' ? 0 : previousSnapshot.deliveryFeeCents,
    paymentMethod: startingNewOrder ? null : previousSnapshot.paymentMethod,
    cashChangeNeeded: startingNewOrder ? null : previousSnapshot.cashChangeNeeded,
    cashChangeForCents: startingNewOrder ? null : previousSnapshot.cashChangeForCents,
    confirmationToken: startingNewOrder || previousSnapshot.confirmationToken === ''
      ? createConfirmationToken()
      : previousSnapshot.confirmationToken,
    crmOrderId: startingNewOrder ? null : previousSnapshot.crmOrderId,
    externalOrderId: startingNewOrder ? null : previousSnapshot.externalOrderId,
    attempts: previousSnapshot.attempts,
    updatedAt: new Date().toISOString(),
  };
  next = await persistAthosSnapshot(deps, next);
  return progressCheckout(deps, next, inboundText);
}

async function progressCheckout(
  deps: RuntimeWiringDeps,
  snapshot: AthosOrderSnapshot,
  inboundText: string,
): Promise<RuntimeWiringOutcome> {
  const next = { ...snapshot };
  const requestedFulfillment = fulfillmentFromText(inboundText);
  if (requestedFulfillment !== null) {
    next.fulfillment = requestedFulfillment;
    if (requestedFulfillment === 'pickup') {
      next.deliveryAddress = null;
      next.deliveryCity = null;
      next.deliveryNeighborhood = null;
      next.deliveryFeeCents = 0;
    } else {
      next.deliveryFeeCents = null;
    }
  }

  if (next.fulfillment === null) {
    next.state = 'collecting_checkout';
    await persistAthosSnapshot(deps, next);
    return outcome(next, 'Você prefere receber por entrega ou retirar no local?', 'foodservice_fulfillment_required');
  }

  if (next.fulfillment === 'delivery' && (
    !next.deliveryAddress || !next.deliveryCity || !next.deliveryNeighborhood || next.deliveryFeeCents === null
  )) {
    const operation = await loadFoodserviceOperationSettings(deps.pool, deps.organizationId);
    let draft = next.deliveryAddressDraft
      ?? parseDeliveryAddressDraft(next.deliveryAddress ?? '', operation?.service_areas ?? []);
    if (requestedFulfillment === null && isAddressCorrectionInput(inboundText, operation?.service_areas ?? [], draft)) {
      draft = mergeDeliveryAddressDraft(draft, inboundText, operation?.service_areas ?? []);
    }
    next.deliveryAddressDraft = draft;
    next.deliveryAddress = formatDeliveryAddressDraft(draft) || null;
    const address = validateAndQuoteAddress(draft, next.cartItems, operation, deps.now);
    if (address.kind === 'blocked' || address.kind === 'outside_area') {
      next.deliveryCity = null;
      next.deliveryNeighborhood = null;
      next.deliveryFeeCents = null;
      await persistAthosSnapshot(deps, next);
      return outcome(next, 'Esse endereço não está habilitado para entrega conforme a área atendida. Você prefere retirar no local ou informar outro endereço?', address.kind === 'blocked' ? 'delivery_area_blocked' : 'delivery_area_outside_service_area');
    }
    if (address.kind !== 'ok') {
      next.deliveryCity = null;
      next.deliveryNeighborhood = null;
      next.deliveryFeeCents = null;
      next.state = 'collecting_checkout';
      await persistAthosSnapshot(deps, next);
      const missing = address.kind === 'incomplete' ? address.missingFields : ['delivery_policy'];
      const requested = missing.includes('delivery_street')
        ? 'rua e número'
        : missing.includes('delivery_neighborhood')
          ? 'bairro'
          : 'cidade';
      return outcome(next, `Anotei as informações do endereço. Para validar a entrega, me informe apenas ${requested}.`, address.kind === 'incomplete' ? 'delivery_location_incomplete' : 'delivery_policy_unavailable');
    }
    next.deliveryCity = address.city;
    next.deliveryNeighborhood = address.neighborhood;
    next.deliveryFeeCents = address.feeCents;
  }

  if (next.paymentMethod === null) {
    const payment = paymentMethodFromText(inboundText);
    if (payment !== null) next.paymentMethod = payment;
  }
  if (next.paymentMethod === null) {
    next.state = 'collecting_checkout';
    await persistAthosSnapshot(deps, next);
    return outcome(next, 'Qual forma de pagamento você prefere: Pix, dinheiro, crédito ou débito?', null);
  }

  if (next.paymentMethod === 'cash') {
    const waitingForChangeAnswer = snapshot.paymentMethod === 'cash' && (
      snapshot.cashChangeNeeded === null ||
      (snapshot.cashChangeNeeded === true && snapshot.cashChangeForCents === null)
    );
    const choice = cashChangeChoiceFromText(inboundText, '', waitingForChangeAnswer);
    if (choice !== null) {
      next.cashChangeNeeded = choice.needed;
      next.cashChangeForCents = choice.amountCents;
    }
    if (next.cashChangeNeeded === null) {
      next.state = 'collecting_checkout';
      await persistAthosSnapshot(deps, next);
      return outcome(next, 'Você precisa de troco? Se sim, para qual valor?', null);
    }
    if (next.cashChangeNeeded === true && next.cashChangeForCents === null) {
      next.state = 'collecting_checkout';
      await persistAthosSnapshot(deps, next);
      return outcome(next, 'Para qual valor você precisa de troco?', null);
    }
  } else {
    next.cashChangeNeeded = null;
    next.cashChangeForCents = null;
  }

  next.state = 'awaiting_confirmation';
  next.confirmationToken = next.confirmationToken || createConfirmationToken();
  await persistAthosSnapshot(deps, next);
  const subtotal = computeTotalCents(next.cartItems);
  const total = subtotal + (next.fulfillment === 'delivery' ? next.deliveryFeeCents ?? 0 : 0);
  const lines = next.cartItems.map((item) =>
    `- ${item.quantity}x ${item.productName}: R$ ${((item.unitPriceCents * item.quantity) / 100).toFixed(2)}`,
  );
  const shipping = next.fulfillment === 'delivery'
    ? `\nFrete: R$ ${((next.deliveryFeeCents ?? 0) / 100).toFixed(2)}`
    : '\nRetirada no local';
  const address = next.fulfillment === 'delivery' ? `\nEndereço: ${next.deliveryAddress}` : '';
  const response = `Resumo do pedido:\n${lines.join('\n')}${shipping}${address}\nPagamento: ${next.paymentMethod}\nTotal: R$ ${(total / 100).toFixed(2)}.\n\nConfirma o pedido? Só vou registrá-lo depois da sua confirmação explícita.`;
  return outcome(next, response, null);
}

function outcome(snapshot: AthosOrderSnapshot, responseText: string, errorCode: string | null): RuntimeWiringOutcome {
  return {
    handled: true,
    responseText,
    partySize: snapshot.partySize,
    cartItems: snapshot.cartItems,
    state: snapshot.state,
    errorCode,
    fulfillment: snapshot.fulfillment,
  };
}

function fulfillmentFromText(text: string): 'delivery' | 'pickup' | null {
  if (/\b(?:entrega|delivery|entregar)\b/i.test(text)) return 'delivery';
  if (/\b(?:retirada|retirar|buscar|vou buscar)\b/i.test(text)) return 'pickup';
  return null;
}

function paymentMethodFromText(text: string): string | null {
  if (/\bpix\b/i.test(text)) return 'pix';
  if (/\bdinheiro\b/i.test(text)) return 'cash';
  if (/\b(?:cr[eé]dito|credit)\b/i.test(text)) return 'credit_card';
  if (/\b(?:d[eé]bito|debit)\b/i.test(text)) return 'debit_card';
  return null;
}

function cashChangeChoiceFromText(
  inboundText: string,
  previousAssistantText: string,
  awaitingAnswer: boolean,
): { needed: boolean; amountCents: number | null } | null {
  const normalized = normalizeAddress(inboundText);
  const answeringChangeQuestion = awaitingAnswer || /\btroco\b/.test(normalizeAddress(previousAssistantText));
  if (!answeringChangeQuestion && !/\btroco\b/.test(normalized)) return null;

  if (
    /\b(?:sem troco|nao (?:preciso|quero|necessito) (?:de )?troco|nao precisa(?: de)? troco)\b/.test(normalized) ||
    (answeringChangeQuestion && /^\s*(?:nao|dispenso|sem necessidade)\b/.test(normalized))
  ) {
    return { needed: false, amountCents: null };
  }

  const amountCents = cashChangeAmountFromText(inboundText);
  if (amountCents !== null) return { needed: true, amountCents };
  if (answeringChangeQuestion && /^\s*(?:sim|preciso|quero|necessito)\b/.test(normalized)) {
    return { needed: true, amountCents: null };
  }
  return null;
}

function cashChangeAmountFromText(text: string): number | null {
  const value = text.match(/(?:r\$\s*)?(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[,.]\d{1,2})?)/i)?.[1];
  if (!value) return null;
  const normalized = value.includes(',')
    ? value.replace(/\./g, '').replace(',', '.')
    : /\.\d{1,2}$/.test(value)
      ? value
      : value.replace(/\./g, '');
  const cents = Math.round(Number(normalized) * 100);
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 100_000_000 ? cents : null;
}

type DeliveryAddressValidation =
  | { kind: 'ok'; city: string; neighborhood: string; feeCents: number }
  | { kind: 'blocked' }
  | { kind: 'outside_area' }
  | { kind: 'incomplete'; missingFields: string[] }
  | { kind: 'policy_unavailable' };

function validateAndQuoteAddress(
  draft: AthosDeliveryAddressDraft,
  items: ReadonlyArray<AthosCartItem>,
  operation: Awaited<ReturnType<typeof loadFoodserviceOperationSettings>>,
  now?: Date,
): DeliveryAddressValidation {
  if (operation?.delivery_enabled !== true || !operation.delivery_policy) return { kind: 'policy_unavailable' };
  const missingFields = [
    ...(!draft.street ? ['delivery_street'] : []),
    ...(!draft.neighborhood ? ['delivery_neighborhood'] : []),
    ...(!draft.city ? ['delivery_city'] : []),
  ];
  if (missingFields.length > 0) return { kind: 'incomplete', missingFields };
  const cityIsServed = operation.service_areas.some((area) => normalizeAddress(area) === normalizeAddress(draft.city!));
  if (!cityIsServed) return { kind: 'outside_area' };
  // The tenant's configured area is authoritative for eligibility, while the
  // customer spelling is retained for the order, CRM and response.
  const city = draft.city!;
  const neighborhood = draft.neighborhood!;
  const quote = quoteDelivery({
    policy: operation.delivery_policy,
    serviceAreas: operation.service_areas,
    subtotalCents: computeTotalCents(items),
    city,
    neighborhood,
    at: now ?? new Date(),
  });
  if (!quote.eligible) return { kind: quote.reason === 'blocked_neighborhood' ? 'blocked' : 'incomplete', missingFields: ['delivery_neighborhood'] };
  return { kind: 'ok', city, neighborhood, feeCents: quote.fee_cents };
}

function mergeDeliveryAddressDraft(
  previous: AthosDeliveryAddressDraft,
  incoming: string,
  serviceAreas: readonly string[],
): AthosDeliveryAddressDraft {
  const parsed = parseDeliveryAddressDraft(incoming, serviceAreas);
  return {
    street: parsed.street ?? previous.street,
    neighborhood: parsed.neighborhood ?? previous.neighborhood,
    city: parsed.city ?? previous.city,
    additionalDetails: [...new Set([...previous.additionalDetails, ...parsed.additionalDetails])],
  };
}

function parseDeliveryAddressDraft(value: string, serviceAreas: readonly string[]): AthosDeliveryAddressDraft {
  const empty: AthosDeliveryAddressDraft = { street: null, neighborhood: null, city: null, additionalDetails: [] };
  const trimmed = value.trim();
  if (!trimmed) return empty;

  const configuredCity = serviceAreas.find((area) => normalizeAddress(trimmed).includes(normalizeAddress(area)));
  const explicitCity = trimmed.match(/\b(?:em|cidade(?:\s+de)?|munic[ií]pio(?:\s+de)?)\s+([\p{L}][\p{L}\s'-]{1,50})\s*[,.;]?\s*$/iu)?.[1]?.trim();
  // Preserve the spelling supplied by the customer when it matches a configured
  // area after accent normalization. The stored area may use a different accent.
  const city = explicitCity ?? configuredCity ?? null;
  let withoutCity = trimmed;
  if (city) {
    const escapedCity = city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    withoutCity = withoutCity.replace(new RegExp(`(?:^|[,;]?\\s+(?:em\\s+)?${escapedCity})\\s*[,.]?\\s*$`, 'iu'), '').trim();
  }

  const explicitNeighborhood = withoutCity.match(/\bbairro\b(?:\s*(?:[=:]\s*|(?:é|e)\s+))?(?:o\s+|a\s+|do\s+|da\s+)?([^,;\n]+)\s*$/iu)?.[1]?.trim().replace(/[.,;]+$/u, '');
  const segments = withoutCity.split(/[,;\n]+/u).map((part) => part.trim()).filter(Boolean);
  const isComplement = (part: string) => /\b(?:ap(?:to)?\.?|apartamento|bloco|casa|fundos|andar|sala|complemento|refer[eê]ncia)\b/i.test(part);
  const isStreet = (part: string) => /\b(?:rua|avenida|av\.?|travessa|alameda|estrada|rodovia|pra[cç]a|largo)\b/i.test(part);
  const streetIndexes = segments.map((part, index) => isStreet(part) ? index : -1).filter((index) => index >= 0);
  const streetParts: string[] = [];
  const details: string[] = [];
  const lastStreetIndex = streetIndexes.at(-1) ?? -1;
  for (let index = 0; index < segments.length; index += 1) {
    const part = segments[index]!;
    if (/\bbairro\b/i.test(part) || explicitNeighborhood && part === explicitNeighborhood) continue;
    if (isStreet(part) || (lastStreetIndex >= 0 && index > lastStreetIndex && /^\d+[\w/-]*$/u.test(part))) {
      streetParts.push(part);
      continue;
    }
    if (isComplement(part)) {
      details.push(part);
      continue;
    }
  }

  let neighborhood = explicitNeighborhood ?? null;
  if (!neighborhood) {
    const beforeCity = segments.filter((part) => !isStreet(part) && !isComplement(part) && !/^\d+[\w/-]*$/u.test(part));
    if (beforeCity.length > 0 && (city !== null || streetParts.length > 0)) {
      const candidate = beforeCity.at(-1)?.trim();
      if (candidate && !/\b(?:desculpe|corrigindo|correcao)\b/i.test(candidate)) neighborhood = candidate;
    } else if (streetParts.length === 0 && !isComplement(trimmed) && !/\d/u.test(trimmed)) {
      neighborhood = trimmed.replace(/^(?:desculpe[,!]?\s+|corrigindo[,!]?\s+)/i, '').trim() || null;
    }
  }

  return {
    street: streetParts.length > 0 ? streetParts.join(', ') : null,
    neighborhood,
    city,
    additionalDetails: details,
  };
}

function formatDeliveryAddressDraft(draft: AthosDeliveryAddressDraft): string {
  return [
    draft.street,
    ...draft.additionalDetails,
    draft.neighborhood ? `Bairro ${draft.neighborhood}` : null,
    draft.city,
  ].filter((part): part is string => Boolean(part?.trim())).join(', ');
}

function isAddressCorrectionInput(
  value: string,
  serviceAreas: readonly string[],
  current: AthosDeliveryAddressDraft,
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const hasAddressMarker = /\b(?:bairro|rua|avenida|av\.?|travessa|alameda|estrada|rodovia|pra[cç]a|largo|cidade|munic[ií]pio|endere[cç]o)\b/i.test(trimmed);
  const matchesConfiguredArea = serviceAreas.some((area) => normalizeAddress(trimmed).includes(normalizeAddress(area)));
  const hasStreetAndNumber = /\b(?:rua|avenida|av\.?|travessa|alameda|estrada|rodovia|pra[cç]a|largo)\b/i.test(trimmed) && /\d/u.test(trimmed);
  if (hasAddressMarker || matchesConfiguredArea || hasStreetAndNumber) return true;
  if (!current.street) return false;
  if (paymentMethodFromText(trimmed) !== null || fulfillmentFromText(trimmed) !== null
    || cashChangeChoiceFromText(trimmed, '', true) !== null) return false;
  return trimmed.length <= 120 && !/\b(?:quero|pedido|pizza|refrigerante|pix|dinheiro|cart[aã]o|retirar|entrega|sim|n[aã]o|ok|certo|confirmo|confirmar|obrigad[oa]|troco|pagar|pagamento|preciso|por favor|boa noite|bom dia|boa tarde|ol[aá])\b/i.test(trimmed);
}

function normalizeAddress(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function isCheckoutReady(snapshot: AthosOrderSnapshot): boolean {
  const cashChangeComplete = snapshot.paymentMethod !== 'cash' ||
    snapshot.cashChangeNeeded === false ||
    (snapshot.cashChangeNeeded === true && snapshot.cashChangeForCents !== null && snapshot.cashChangeForCents > 0);
  return snapshot.fulfillment !== null && snapshot.paymentMethod !== null && cashChangeComplete &&
    (snapshot.fulfillment === 'pickup' || (
      Boolean(snapshot.deliveryAddress) && Boolean(snapshot.deliveryCity) &&
      Boolean(snapshot.deliveryNeighborhood) && snapshot.deliveryFeeCents !== null
    ));
}

export async function persistPartySizeFromFastPath(
  deps: RuntimeWiringDeps,
  partySize: number,
): Promise<void> {
  await persistPartySize(deps, partySize);
}

export async function runAthosRecovery(deps: RuntimeWiringDeps): Promise<OrderMirrorResult | null> {
  const snapshot = await loadAthosSnapshotFromMetadata(deps);
  if (
    snapshot.state !== 'athos_created' ||
    snapshot.externalOrderId === null
  ) {
    return null;
  }
  return await buildRecoveryOutcome(
    snapshot,
    {
      organizationId: deps.organizationId,
      contactId: deps.contactId,
      conversationId: deps.conversationId,
      cartItems: snapshot.cartItems,
      partySize: snapshot.partySize,
      idempotencyKey: computeIdempotencyKeyFromConversation(deps),
      athosCreated: {
        externalOrderId: snapshot.externalOrderId,
        externalStatus: 'created',
        externalPayload: {},
        athosCreatedAt: snapshot.updatedAt,
      },
      externalProvider: 'athos',
    },
    makePgOrderMirrorClient(deps.pool),
  ).then((outcome) => (outcome.mirror ?? null));
}

function computeTotalCents(items: ReadonlyArray<AthosCartItem>): number {
  return items.reduce((acc, item) => {
    const modifiersDelta = item.modifiers.reduce((s, m) => s + m.priceDeltaCents, 0);
    return acc + item.quantity * (item.unitPriceCents + modifiersDelta);
  }, 0);
}

function mergeCart(
  current: ReadonlyArray<AthosCartItem>,
  incoming: ReadonlyArray<AthosCartItem>,
): ReadonlyArray<AthosCartItem> {
  const map = new Map<string, AthosCartItem>();
  for (const item of current) {
    map.set(item.externalProductId, item);
  }
  for (const item of incoming) {
    const existing = map.get(item.externalProductId);
    if (existing === undefined) {
      map.set(item.externalProductId, item);
    } else {
      map.set(item.externalProductId, {
        ...existing,
        quantity: existing.quantity + item.quantity,
        notes: Array.from(new Set([...(existing.notes ?? []), ...(item.notes ?? [])])),
      });
    }
  }
  return Array.from(map.values());
}

export function newIdempotencyKey(): string {
  return randomUUID();
}
