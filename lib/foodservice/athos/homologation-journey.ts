import type pg from 'pg';

const HOMOLOGATION_METADATA_KEY = 'sarah_homologation';
const ORDER_HISTORY_KEY = 'athos_order_history';
const HOMOLOGATION_ORDER_KEY = 'athos_order';

export interface HomologationJourney {
  active: boolean;
  startedAt: string | null;
  startedByMessageId: string | null;
  reset: boolean;
}

export function normalizeHomologationPhone(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '');
}

export function isNewHomologationGreeting(text: string | null | undefined): boolean {
  const normalized = (text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (/\b(?:retomar|retome|continuar|continue|prosseguir|mesmo pedido|pedido de ontem|carrinho de ontem)\b/u.test(normalized)) {
    return false;
  }
  return /^(?:oi+|ola+|bom dia|boa tarde|boa noite)\b(?:[\s,.!?:;]|$)/u.test(normalized);
}

export async function prepareHomologationJourney(
  pool: pg.Pool,
  input: {
    tenantId: string;
    contactId: string;
    conversationId: string;
    messageId: string;
  },
): Promise<HomologationJourney> {
  const configuredTenant = process.env.SARAH_HOMOLOGATION_TENANT_ID ?? '';
  const configuredPhone = normalizeHomologationPhone(process.env.SARAH_HOMOLOGATION_PHONE);
  if (!configuredTenant || configuredTenant !== input.tenantId || !configuredPhone) {
    return { active: false, startedAt: null, startedByMessageId: null, reset: false };
  }

  const { rows } = await pool.query<{
    phone_number: string | null;
    sent_at: string;
    body: string | null;
    metadata: Record<string, unknown> | null;
  }>(
    `select c.phone_number, m.sent_at::text as sent_at, m.body, v.metadata
       from contacts c
       join conversations v on v.organization_id = c.organization_id and v.contact_id = c.id
       join messages m on m.organization_id = v.organization_id and m.conversation_id = v.id
      where c.organization_id = $1 and c.id = $2 and v.id = $3 and m.id = $4
      limit 1`,
    [input.tenantId, input.contactId, input.conversationId, input.messageId],
  );
  const row = rows[0];
  if (!row || normalizeHomologationPhone(row.phone_number) !== configuredPhone) {
    return { active: false, startedAt: null, startedByMessageId: null, reset: false };
  }

  let metadata = row.metadata ?? {};
  const current = metadata[HOMOLOGATION_METADATA_KEY] as
    | { started_at?: unknown; started_by_message_id?: unknown }
    | undefined;
  if (isNewHomologationGreeting(row.body) && current?.started_by_message_id !== input.messageId) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const locked = await client.query<{ metadata: Record<string, unknown> | null }>(
        `select metadata from conversations
          where organization_id = $1 and contact_id = $2 and id = $3
          for update`,
        [input.tenantId, input.contactId, input.conversationId],
      );
      metadata = locked.rows[0]?.metadata ?? {};
      const prior = metadata[HOMOLOGATION_METADATA_KEY] as
        | { started_by_message_id?: unknown }
        | undefined;
      if (prior?.started_by_message_id !== input.messageId) {
        const previousOrder = metadata[HOMOLOGATION_ORDER_KEY];
        const history = Array.isArray(metadata[ORDER_HISTORY_KEY])
          ? metadata[ORDER_HISTORY_KEY] as unknown[]
          : [];
        const next = {
          ...metadata,
          [ORDER_HISTORY_KEY]: previousOrder === undefined
            ? history
            : [...history, { archived_at: new Date().toISOString(), snapshot: previousOrder }],
          [HOMOLOGATION_ORDER_KEY]: null,
          [HOMOLOGATION_METADATA_KEY]: {
            enabled: true,
            started_at: row.sent_at,
            started_by_message_id: input.messageId,
          },
        };
        await client.query(
          `update conversations set metadata = $4::jsonb, updated_at = now()
            where organization_id = $1 and contact_id = $2 and id = $3`,
          [input.tenantId, input.contactId, input.conversationId, JSON.stringify(next)],
        );
        metadata = next;
      }
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  const active = metadata[HOMOLOGATION_METADATA_KEY] as
    | { enabled?: unknown; started_at?: unknown; started_by_message_id?: unknown }
    | undefined;
  return {
    active: active?.enabled === true && typeof active.started_at === 'string',
    startedAt: typeof active?.started_at === 'string' ? active.started_at : null,
    startedByMessageId: typeof active?.started_by_message_id === 'string'
      ? active.started_by_message_id
      : null,
    reset: current?.started_by_message_id !== input.messageId && isNewHomologationGreeting(row.body),
  };
}

