import { afterEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import {
  isNewHomologationGreeting,
  normalizeHomologationPhone,
  prepareHomologationJourney,
} from './homologation-journey';

const envTenant = process.env.SARAH_HOMOLOGATION_TENANT_ID;
const envPhone = process.env.SARAH_HOMOLOGATION_PHONE;
const tenantId = '20e9decd-4c08-4363-a080-e088e1357ffd';

afterEach(() => {
  if (envTenant === undefined) delete process.env.SARAH_HOMOLOGATION_TENANT_ID;
  else process.env.SARAH_HOMOLOGATION_TENANT_ID = envTenant;
  if (envPhone === undefined) delete process.env.SARAH_HOMOLOGATION_PHONE;
  else process.env.SARAH_HOMOLOGATION_PHONE = envPhone;
});

describe('homologation journey isolation', () => {
  it('recognizes a new greeting as the homologation boundary but preserves explicit order resumption', () => {
    expect(isNewHomologationGreeting('Oi!')).toBe(true);
    expect(isNewHomologationGreeting('oi, tudo bem?')).toBe(true);
    expect(isNewHomologationGreeting('Boa tarde, Sarah! Quero fazer um pedido novo.')).toBe(true);
    expect(isNewHomologationGreeting('Oi, quero continuar o pedido de ontem.')).toBe(false);
    expect(normalizeHomologationPhone('+55 (11) 93219-2207')).toBe('5511932192207');
  });

  it('archives the previous cart snapshot and starts clean without deleting message history', async () => {
    process.env.SARAH_HOMOLOGATION_TENANT_ID = tenantId;
    process.env.SARAH_HOMOLOGATION_PHONE = '+55 11 93219-2207';
    const prior = { cartItems: [{ productName: 'Pizza' }], fulfillment: 'delivery' };
    const saved: { value: Record<string, unknown> | null } = { value: null };
    const sqlSeen: string[] = [];
    const client = {
      query: vi.fn(async (sql: string, args?: unknown[]) => {
        sqlSeen.push(sql);
        if (sql.includes('select metadata from conversations')) return { rows: [{ metadata: { athos_order: prior } }] };
        if (sql.includes('update conversations')) {
          saved.value = JSON.parse(String(args?.[3])) as Record<string, unknown>;
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    const pool = {
      query: vi.fn(async () => ({ rows: [{
        phone_number: '+5511932192207', sent_at: '2026-11-30T15:00:00.000Z', body: 'Olá Sarah, tudo bem?', metadata: {},
      }] })),
      connect: vi.fn(async () => client),
    } as unknown as pg.Pool;

    const result = await prepareHomologationJourney(pool, {
      tenantId, contactId: 'contact', conversationId: 'conversation', messageId: 'message',
    });

    expect(result).toMatchObject({
      active: true,
      reset: true,
      startedAt: '2026-11-30T15:00:00.000Z',
      startedByMessageId: 'message',
    });
    expect(saved.value?.athos_order).toBeNull();
    expect(saved.value?.athos_order_history).toEqual([{ archived_at: expect.any(String), snapshot: prior }]);
    expect(sqlSeen.every((sql) => !/delete\s+from\s+messages/i.test(sql))).toBe(true);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it('keeps the first greeting message as the history boundary on later turns', async () => {
    process.env.SARAH_HOMOLOGATION_TENANT_ID = tenantId;
    process.env.SARAH_HOMOLOGATION_PHONE = '+55 11 93219-2207';
    const pool = {
      query: vi.fn(async () => ({ rows: [{
        phone_number: '+5511932192207',
        sent_at: '2026-11-30T15:05:00.000Z',
        body: 'Quais pizzas vocês têm?',
        metadata: {
          sarah_homologation: {
            enabled: true,
            started_at: '2026-11-30T15:00:00.000Z',
            started_by_message_id: 'journey-start-message',
          },
        },
      }] })),
      connect: vi.fn(),
    } as unknown as pg.Pool;

    const result = await prepareHomologationJourney(pool, {
      tenantId,
      contactId: 'contact',
      conversationId: 'conversation',
      messageId: 'current-message',
    });

    expect(result).toMatchObject({
      active: true,
      reset: false,
      startedAt: '2026-11-30T15:00:00.000Z',
      startedByMessageId: 'journey-start-message',
    });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('does not reset a different tenant or an unauthorized phone', async () => {
    process.env.SARAH_HOMOLOGATION_TENANT_ID = tenantId;
    process.env.SARAH_HOMOLOGATION_PHONE = '+55 11 93219-2207';
    const pool = {
      query: vi.fn(async () => ({ rows: [{
        phone_number: '+5511975263944', sent_at: '2026-11-30T15:00:00.000Z', body: 'Oi', metadata: {},
      }] })),
      connect: vi.fn(),
    } as unknown as pg.Pool;
    const result = await prepareHomologationJourney(pool, {
      tenantId, contactId: 'contact', conversationId: 'conversation', messageId: 'message',
    });
    expect(result.active).toBe(false);
    expect(pool.connect).not.toHaveBeenCalled();

    const otherTenant = await prepareHomologationJourney(pool, {
      tenantId: 'other-tenant', contactId: 'contact', conversationId: 'conversation', messageId: 'message',
    });
    expect(otherTenant.active).toBe(false);
    expect(pool.query).toHaveBeenCalledOnce();
  });
});

