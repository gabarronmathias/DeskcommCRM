import { describe, expect, it } from 'vitest';
import { operationSchema } from './schema';

const baseOperation = {
  business_days: ['mon'],
  opens_at: '11:30',
  closes_at: '23:00',
  delivery_enabled: true,
  pickup_enabled: true,
  service_areas: ['Jacareí'],
  delivery_fee_cents: 0,
  minimum_order_cents: 0,
  average_prep_minutes: 30,
  payment_methods: ['pix'],
};

describe('foodservice operation menu link', () => {
  it('accepts and preserves an HTTPS menu URL in the existing operation settings', () => {
    expect(operationSchema.parse({
      ...baseOperation,
      menu_url: 'https://chopperia-do-gordo.goomer.app/menu',
    }).menu_url).toBe('https://chopperia-do-gordo.goomer.app/menu');
  });

  it('rejects non-HTTPS menu URLs', () => {
    expect(operationSchema.safeParse({ ...baseOperation, menu_url: 'http://example.com/menu' }).success).toBe(false);
  });
});
