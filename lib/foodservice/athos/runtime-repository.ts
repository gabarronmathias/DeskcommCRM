/**
 * Repositório de runtime de pedidos Sarah, com suporte histórico Athos.
 *
 * SEM ORM, SEM mock de interface: usa SQL direto via pg.Pool. As queries
 * aqui sao o caminho REAL que o runtime percorre para persistir:
 *   - party_size em contacts.source_metadata (jsonb merge, nao destrutivo)
 *   - cart/confirmation em conversations.metadata (jsonb merge)
 *   - pedidos internos/externos em orders com replay-safe
 *   - itens em food_order_items (via orders.id resolvido pelo idempotency)
 *
 * LGPD: o snapshot do cart NAO persiste cartao, CVV ou documento -
 * apenas party_size, itens, datas e identificadores de idempotencia.
 */

import type pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import type { AthosCartItem, AthosOrderSnapshot } from './order-state';
import { emptyAthosOrderSnapshot } from './order-state';
import type { AthosOrderWriteResult } from './order-adapter';
import type { OrderMirrorClient, OrderMirrorResult } from './order-mirror';
import { fetchAthosCatalog, type AthosCatalog } from './athos-catalog';

/**
 * Resolve o slug pelo id confiável da organização no job. O atendimento do
 * agente usa o catálogo interno mesmo quando a vitrine pública de food commerce
 * não está habilitada para aquele tenant.
 */
export async function resolveEnabledAthosTenantSlug(
  pool: pg.Pool,
  organizationId: string,
): Promise<string | null> {
  const result = await pool.query<{ tenant_slug: string }>(
    `select o.slug::text as tenant_slug
       from organizations o
      where o.id = $1
        and o.status = 'active'
        and nullif(trim(o.slug::text), '') is not null
      limit 1`,
    [organizationId],
  );
  const slug = result.rows[0]?.tenant_slug?.trim();
  return slug === undefined || slug === '' ? null : slug;
}

export interface FoodserviceOperationSettings {
  service_areas: string[];
  delivery_enabled: boolean;
  pickup_enabled: boolean;
  delivery_policy?: {
    timezone: 'America/Sao_Paulo';
    threshold_cents: number;
    up_to_threshold_fee_cents: number;
    weekday_before_cutoff_fee_cents: number;
    weekday_from_cutoff_fee_cents: number;
    weekend_fee_cents: number;
    cutoff_local_time: string;
    blocked_neighborhoods: string[];
  };
  payment_methods: string[];
}

export async function loadFoodserviceOperationSettings(
  pool: pg.Pool,
  organizationId: string,
): Promise<FoodserviceOperationSettings | null> {
  const result = await pool.query<{ operation: FoodserviceOperationSettings | null }>(
    `select settings->'foodservice'->'operation' as operation
       from organizations where id = $1 and status = 'active' limit 1`,
    [organizationId],
  );
  return result.rows[0]?.operation ?? null;
}

export async function readContactSourceMetadata(
  pool: pg.Pool,
  organizationId: string,
  contactId: string,
): Promise<Record<string, unknown> | null> {
  const result = await pool.query<{ source_metadata: Record<string, unknown> | null }>(
    `select source_metadata
       from contacts
      where organization_id = $1 and id = $2
      limit 1`,
    [organizationId, contactId],
  );
  return result.rows[0]?.source_metadata ?? null;
}

export async function writeContactSourceMetadata(
  pool: pg.Pool,
  organizationId: string,
  contactId: string,
  next: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    `update contacts
        set source_metadata = $3::jsonb,
            updated_at = now()
      where organization_id = $1 and id = $2`,
    [organizationId, contactId, JSON.stringify(next)],
  );
}

export async function readConversationMetadata(
  pool: pg.Pool,
  organizationId: string,
  conversationId: string,
): Promise<Record<string, unknown> | null> {
  const result = await pool.query<{ metadata: Record<string, unknown> | null }>(
    `select metadata
       from conversations
      where organization_id = $1 and id = $2
      limit 1`,
    [organizationId, conversationId],
  );
  return result.rows[0]?.metadata ?? null;
}

export async function writeConversationMetadata(
  pool: pg.Pool,
  organizationId: string,
  conversationId: string,
  next: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    `update conversations
        set metadata = $3::jsonb,
            updated_at = now()
      where organization_id = $1 and id = $2`,
    [organizationId, conversationId, JSON.stringify(next)],
  );
}

/**
 * Tenta reservar a idempotency_key para um pedido Athos. Se a chave ja
 * existe, retorna `wasReplay=true` e o `crmOrderId` gravado na reserva
 * anterior - garantindo que 5 replays da mesma confirmacao resultem em
 * 1 espelho CRM.
 */
export async function reserveAthosIdempotencyKey(
  pool: pg.Pool,
  organizationId: string,
  idempotencyKey: string,
  externalProvider: 'athos',
): Promise<{ reservationId: string; wasReplay: boolean }> {
  const insert = await pool.query<{ id: string }>(
    `insert into idempotency_keys
       (organization_id, key, external_provider, created_at)
     values ($1, $2, $3, now())
     on conflict (organization_id, key, external_provider) do nothing
     returning id`,
    [organizationId, idempotencyKey, externalProvider],
  );
  if (insert.rows[0] !== undefined) {
    return { reservationId: insert.rows[0].id, wasReplay: false };
  }
  const lookup = await pool.query<{ id: string }>(
    `select id
       from idempotency_keys
      where organization_id = $1 and key = $2 and external_provider = $3
      limit 1`,
    [organizationId, idempotencyKey, externalProvider],
  );
  return { reservationId: lookup.rows[0]?.id ?? '', wasReplay: true };
}

export function makePgOrderMirrorClient(pool: pg.Pool): OrderMirrorClient {
  return {
    async insertOrderWithIdempotency(input) {
      const reservation = await reserveAthosIdempotencyKey(
        pool,
        input.organizationId,
        input.idempotencyKey,
        'athos',
      );
      if (reservation.wasReplay) {
        const existing = await pool.query<{ id: string }>(
          `select id
             from orders
            where organization_id = $1
              and external_provider = $2
              and external_id = $3
            limit 1`,
          [input.organizationId, input.externalProvider, input.externalId],
        );
        const orderId = existing.rows[0]?.id ?? '';
        return { orderId, wasReplay: true };
      }
      const totalCents = Math.max(0, input.totalCents);
      const orderId = randomUUID();
      const insert = await pool.query(
        `insert into orders
           (id, organization_id, contact_id, external_provider, external_id,
            external_status, external_payload, status, currency,
            total_cents, conversation_id, idempotency_key_id, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10,
                 $11, $12, now(), now())
         returning id`,
        [
          orderId,
          input.organizationId,
          input.contactId,
          input.externalProvider,
          input.externalId,
          input.externalStatus,
          JSON.stringify(input.externalPayload),
          'pending',
          input.currency,
          totalCents,
          input.conversationId,
          reservation.reservationId,
        ],
      );
      return { orderId: insert.rows[0]?.id ?? orderId, wasReplay: false };
    },
    async insertFoodOrderItems(input) {
      if (input.items.length === 0) return [] as string[];
      const ids: string[] = [];
      for (const item of input.items) {
        const id = randomUUID();
        await pool.query(
          `insert into food_order_items
             (id, organization_id, order_id, product_id,
              product_name_snapshot, unit_price_cents, quantity,
              line_total_cents, selected_modifiers, created_at)
           values ($1, $2, $3, $4, $5, $6, $7,
                   ($6 * $8), $9::jsonb, now())`,
          [
            id,
            input.organizationId,
            input.orderId,
            item.externalProductId,
            item.productName,
            item.unitPriceCents,
            item.quantity,
            item.modifiers.reduce((s, m) => s + m.priceDeltaCents, 0) +
              item.unitPriceCents,
            JSON.stringify(item.modifiers),
          ],
        );
        ids.push(id);
      }
      return ids;
    },
  };
}

/**
 * Snapshot persistido em conversations.metadata.athos_order.
 * NAO inclui dados sensiveis (cartao, CVV, documento).
 */
export const ATHOS_METADATA_KEY = 'athos_order';
export const PARTY_SIZE_METADATA_KEY = 'foodservice';

export async function loadAthosSnapshotFromMetadata(deps: {
  pool: pg.Pool;
  organizationId: string;
  conversationId: string;
}): Promise<AthosOrderSnapshot> {
  const metadata = await readConversationMetadata(
    deps.pool,
    deps.organizationId,
    deps.conversationId,
  );
  if (metadata === null) return emptyAthosOrderSnapshot();
  const value = metadata[ATHOS_METADATA_KEY];
  if (value === null || value === undefined || typeof value !== 'object') {
    return emptyAthosOrderSnapshot();
  }
  return { ...emptyAthosOrderSnapshot(), ...(value as Partial<AthosOrderSnapshot>) };
}

export async function persistAthosSnapshot(
  deps: {
    pool: pg.Pool;
    organizationId: string;
    conversationId: string;
  },
  snapshot: AthosOrderSnapshot,
): Promise<AthosOrderSnapshot> {
  const current = await readConversationMetadata(
    deps.pool,
    deps.organizationId,
    deps.conversationId,
  );
  const next = { ...(current ?? {}), [ATHOS_METADATA_KEY]: snapshot };
  await writeConversationMetadata(
    deps.pool,
    deps.organizationId,
    deps.conversationId,
    next,
  );
  return snapshot;
}

export async function persistPartySize(
  deps: {
    pool: pg.Pool;
    organizationId: string;
    contactId: string;
  },
  partySize: number,
): Promise<void> {
  const current = await readContactSourceMetadata(
    deps.pool,
    deps.organizationId,
    deps.contactId,
  );
  const next = buildPartySizeMetadata(current, partySize);
  await writeContactSourceMetadata(
    deps.pool,
    deps.organizationId,
    deps.contactId,
    next,
  );
}

export function computeIdempotencyKeyFromConversation(deps: {
  organizationId: string;
  conversationId: string;
}, confirmationToken?: string): string {
  return createHash('sha256')
    .update(`${deps.organizationId}|${deps.conversationId}${confirmationToken ? `|${confirmationToken}` : ''}`)
    .digest('hex')
    .slice(0, 32);
}

export async function resolveConfiguredOrderProvider(
  pool: pg.Pool,
  organizationId: string,
): Promise<'athos' | 'internal'> {
  const result = await pool.query<{ order_provider: string | null }>(
    `select nullif(lower(trim(settings->>'order_provider')), '') as order_provider
       from food_commerce_settings
      where organization_id = $1 and is_enabled = true
      limit 1`,
    [organizationId],
  );
  // A ausência de provedor significa pedido interno. Variável global não habilita Athos.
  return result.rows[0]?.order_provider === 'athos' ? 'athos' : 'internal';
}

export interface InternalCrmOrderInput {
  organizationId: string;
  contactId: string;
  conversationId: string;
  idempotencyKey: string;
  partySize: number | null;
  cartItems: ReadonlyArray<AthosCartItem>;
  totalCents: number;
  fulfillment: 'delivery' | 'pickup' | null;
  deliveryAddress: string | null;
  deliveryFeeCents: number;
  paymentMethod: string | null;
  cashChangeNeeded?: boolean | null;
  cashChangeForCents?: number | null;
}

export interface InternalCrmOrderResult {
  orderId: string;
  wasReplay: boolean;
}

/** Persiste pedido interno no mesmo modelo que o CRM/OMS lista e atualiza. */
export async function createInternalCrmOrder(
  pool: pg.Pool,
  input: InternalCrmOrderInput,
): Promise<InternalCrmOrderResult> {
  const externalId = `sarah-${input.idempotencyKey}`;
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `select pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`${input.organizationId}:${externalId}`],
    );
    const inserted = await client.query<{ id: string }>(
      `insert into orders
         (organization_id, external_id, external_provider, contact_id,
          status, total_cents, currency, payment_method, payload, ordered_at,
          created_at, updated_at)
       values ($1, $2, 'deskcomm_food', $3, 'pending', $4, 'BRL', $5, $6::jsonb,
               now(), now(), now())
       on conflict (organization_id, external_provider, external_id) do nothing
       returning id`,
      [
        input.organizationId,
        externalId,
        input.contactId,
        input.totalCents,
        input.paymentMethod === 'cash' ? 'dinheiro'
          : input.paymentMethod === 'credit_card' || input.paymentMethod === 'debit_card' ? 'cartao'
            : input.paymentMethod,
        JSON.stringify(buildInternalOrderPayload(input)),
      ],
    );
    let orderId = inserted.rows[0]?.id;
    const wasReplay = orderId === undefined;
    if (wasReplay) {
      const existing = await client.query<{ id: string }>(
        `select id from orders
          where organization_id = $1
            and external_provider = 'deskcomm_food'
            and external_id = $2
          limit 1`,
        [input.organizationId, externalId],
      );
      orderId = existing.rows[0]?.id;
      if (!orderId) throw new Error('internal_order_idempotency_lookup_failed');
    } else {
      for (const item of input.cartItems) {
        const modifierDelta = item.modifiers.reduce((sum, modifier) => sum + modifier.priceDeltaCents, 0);
        const lineTotal = item.quantity * (item.unitPriceCents + modifierDelta);
        await client.query(
          `insert into food_order_items
             (organization_id, order_id, product_id, product_name_snapshot,
              unit_price_cents, quantity, line_total_cents, selected_modifiers, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, now())`,
          [
            input.organizationId,
            orderId,
            item.externalProductId,
            item.productName,
            item.unitPriceCents + modifierDelta,
            item.quantity,
            lineTotal,
            JSON.stringify(item.modifiers),
          ],
        );
      }
    }
    if (orderId === undefined) throw new Error('internal_order_id_missing');
    await client.query('commit');
    return { orderId, wasReplay };
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
}

export function buildInternalOrderPayload(input: InternalCrmOrderInput): Record<string, unknown> {
  return {
    source: 'whatsapp',
    created_by: 'sarah',
    conversation_id: input.conversationId,
    party_size: input.partySize,
    subtotal_cents: Math.max(0, input.totalCents - input.deliveryFeeCents),
    total_cents: input.totalCents,
    notes: null,
    fulfillment: input.fulfillment === 'delivery' ? 'entrega'
      : input.fulfillment === 'pickup' ? 'retirada'
        : null,
    address_notes: input.deliveryAddress,
    payment_method: input.paymentMethod,
    cash_change_needed: input.cashChangeNeeded ?? null,
    cash_change_for_cents: input.cashChangeForCents ?? null,
    // Escolher um meio de pagamento não significa que a cobrança foi recebida.
    payment_status: 'not_collected',
    payment_recorded: false,
    delivery_fee_cents: input.deliveryFeeCents,
    integration_status: 'not_applicable',
    items: input.cartItems.map((item) => ({
      product_id: item.externalProductId,
      name: item.productName,
      quantity: item.quantity,
      unit_price_cents: item.unitPriceCents,
      modifiers: item.modifiers,
      notes: item.notes ?? [],
      line_total_cents: item.quantity * (item.unitPriceCents + item.modifiers.reduce((sum, modifier) => sum + modifier.priceDeltaCents, 0)),
    })),
  };
}

export async function readAthosCatalogForTenant(deps: {
  pool: pg.Pool;
  organizationId: string;
  tenantSlug: string;
}): Promise<AthosCatalog> {
  return await fetchAthosCatalog(deps.pool, deps.organizationId, deps.tenantSlug);
}

export function buildAthosOrderMetadata(snapshot: AthosOrderSnapshot): Record<string, unknown> {
  return { [ATHOS_METADATA_KEY]: snapshot };
}

export function buildPartySizeMetadata(
  current: Record<string, unknown> | null,
  partySize: number,
): Record<string, unknown> {
  const foodservice = (current?.['foodservice'] as Record<string, unknown> | undefined) ?? {};
  return {
    ...(current ?? {}),
    foodservice: {
      ...foodservice,
      party_size: partySize,
      updated_at: new Date().toISOString(),
    },
  };
}

export function buildCartMetadataPatch(
  snapshot: AthosOrderSnapshot,
  cartItems: ReadonlyArray<AthosCartItem>,
  partySize: number,
  idempotencyKey: string,
  confirmationToken: string,
): AthosOrderSnapshot {
  return {
    ...snapshot,
    cartItems,
    partySize,
    confirmationToken,
    updatedAt: new Date().toISOString(),
  };
}

export async function loadOrderMirrorResultByIdempotencyKey(
  pool: pg.Pool,
  organizationId: string,
  idempotencyKey: string,
): Promise<OrderMirrorResult | null> {
  const order = await pool.query<{
    id: string;
    organization_id: string;
    external_payload: Record<string, unknown> | null;
  }>(
    `select id, organization_id, external_payload
       from orders
      where organization_id = $1
        and external_provider = 'athos'
        and exists (
          select 1 from idempotency_keys k
           where k.organization_id = orders.organization_id
             and k.id = orders.idempotency_key_id
             and k.key = $2
        )
      limit 1`,
    [organizationId, idempotencyKey],
  );
  const orderRow = order.rows[0];
  if (orderRow === undefined) return null;
  const items = await pool.query<{ id: string }>(
    `select id from food_order_items where order_id = $1 and organization_id = $2`,
    [orderRow.id, organizationId],
  );
  return {
    crmOrderId: orderRow.id,
    foodOrderItemIds: items.rows.map((r) => r.id),
    wasReplay: true,
  };
}

export function externalOrderIdFromSnapshot(snapshot: AthosOrderSnapshot): string | null {
  return snapshot.externalOrderId;
}

export function buildAthosOrderWriteResult(
  externalOrderId: string,
): AthosOrderWriteResult {
  return {
    externalOrderId,
    externalStatus: 'created',
    externalPayload: {},
    athosCreatedAt: new Date().toISOString(),
  };
}
