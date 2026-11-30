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
  type AthosCartItem,
  type AthosOrderSnapshot,
} from './order-state';
import {
  confirmAthosOrder,
  createConfirmationToken,
} from './confirmation';
import { detectAndResolveCartSelection } from './cart-selection';
import { detectExplicitConfirmation } from './confirmation-detector';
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

export interface RuntimeWiringDeps {
  pool: pg.Pool;
  organizationId: string;
  contactId: string;
  conversationId: string;
  tenantSlug: string;
  contactName?: string | null;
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

  const catalog = await readAthosCatalogForTenant(deps);

  if (confirmationMatch && previousSnapshot.cartItems.length > 0) {
    return handleConfirmation(deps, previousSnapshot, inboundText, catalog);
  }

  const cartSelection = detectAndResolveCartSelection(inboundText, catalog);
  if (cartSelection.unresolvedNames.length > 0) {
    return {
      handled: true,
      responseText:
        `Esse sabor (${cartSelection.unresolvedNames.join(', ')}) não apareceu no meu cardápio aqui agora. ` +
        'Já deixei uma solicitação para a equipe confirmar para você. Ainda não registrei nenhum pedido.',
      partySize: previousSnapshot.partySize,
      cartItems: previousSnapshot.cartItems,
      state: previousSnapshot.state,
      errorCode: 'athos_product_not_found',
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

  if (next.fulfillment === 'delivery' && next.deliveryAddress === null) {
    if (requestedFulfillment === null && isLikelyDeliveryAddress(inboundText)) {
      const operation = await loadFoodserviceOperationSettings(deps.pool, deps.organizationId);
      const address = validateAndQuoteAddress(inboundText, next.cartItems, operation);
      if (address.kind === 'blocked') {
        await persistAthosSnapshot(deps, next);
        return outcome(next, 'Esse bairro não está na nossa área de entrega. Você prefere retirar no local?', 'delivery_area_blocked');
      }
      if (address.kind === 'invalid') {
        await persistAthosSnapshot(deps, next);
        return outcome(next, 'Não consegui validar a região. Me envie o endereço completo com bairro e cidade, por favor.', 'delivery_location_incomplete');
      }
      next.deliveryAddress = inboundText.trim();
      next.deliveryCity = address.city;
      next.deliveryNeighborhood = address.neighborhood;
      next.deliveryFeeCents = address.feeCents;
    } else {
      next.state = 'collecting_checkout';
      await persistAthosSnapshot(deps, next);
      return outcome(next, 'Qual é o endereço completo para entrega? Inclua bairro e cidade.', null);
    }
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

function validateAndQuoteAddress(
  address: string,
  items: ReadonlyArray<AthosCartItem>,
  operation: Awaited<ReturnType<typeof loadFoodserviceOperationSettings>>,
): { kind: 'ok'; city: string; neighborhood: string; feeCents: number } | { kind: 'blocked' } | { kind: 'invalid' } {
  const normalizedAddress = normalizeAddress(address);
  if (operation?.delivery_enabled !== true || !operation.delivery_policy) return { kind: 'invalid' };
  const city = operation.service_areas.find((area) => normalizedAddress.includes(normalizeAddress(area)));
  if (!city) return { kind: 'invalid' };
  const blocked = operation.delivery_policy.blocked_neighborhoods.find((area) =>
    normalizedAddress.includes(normalizeAddress(area)),
  );
  if (blocked) return { kind: 'blocked' };
  const neighborhood = extractNeighborhood(address, city);
  if (!neighborhood) return { kind: 'invalid' };
  const quote = quoteDelivery({
    policy: operation.delivery_policy,
    serviceAreas: operation.service_areas,
    subtotalCents: computeTotalCents(items),
    city,
    neighborhood,
    at: new Date(),
  });
  if (!quote.eligible) return { kind: quote.reason === 'blocked_neighborhood' ? 'blocked' : 'invalid' };
  return { kind: 'ok', city, neighborhood, feeCents: quote.fee_cents };
}

function extractNeighborhood(address: string, city: string): string | null {
  const explicit = address.match(/\bbairro\s+([^,;\n]+)/i)?.[1]?.trim();
  if (explicit) return explicit;
  const parts = address.split(/[,;\n]/).map((part) => part.trim()).filter(Boolean);
  const cityIndex = parts.findIndex((part) => normalizeAddress(part).includes(normalizeAddress(city)));
  if (cityIndex > 0) return parts[cityIndex - 1] ?? null;
  return null;
}

function normalizeAddress(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function isLikelyDeliveryAddress(value: string): boolean {
  return value.trim().length >= 12 &&
    (/[0-9]/.test(value) || /\b(?:rua|avenida|av\.?|travessa|bairro|jacare[ií])\b/i.test(value));
}

function isCheckoutReady(snapshot: AthosOrderSnapshot): boolean {
  return snapshot.fulfillment !== null && snapshot.paymentMethod !== null &&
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
