import { describe, expect, it } from 'vitest';
import {
  applyChopperiaSalesGuidance,
  CHOPPERIA_SALES_GUIDANCE,
  shouldRequestChopperiaCatalogConfirmation,
} from './sales-guidance';

describe('Sarah consultative foodservice guidance', () => {
  it('limits broad catalog answers and discovers preferences before recommendations or checkout', () => {
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('não despeje a lista completa');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('descubra preferências');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('2 ou 3 produtos');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('confirmação explícita antes de criar pedido');
  });

  it('applies only to the Chopperia tenant slug', () => {
    expect(applyChopperiaSalesGuidance('base', 'chopperia-do-gordo')).toContain(CHOPPERIA_SALES_GUIDANCE);
    expect(applyChopperiaSalesGuidance('base', 'tortas-do-calmon')).toBe('base');
  });

  it('opens a human confirmation only for missing Chopperia catalog items', () => {
    expect(shouldRequestChopperiaCatalogConfirmation('chopperia-do-gordo', 'athos_product_not_found')).toBe(true);
    expect(shouldRequestChopperiaCatalogConfirmation('tortas-do-calmon', 'athos_product_not_found')).toBe(false);
    expect(shouldRequestChopperiaCatalogConfirmation('chopperia-do-gordo', null)).toBe(false);
  });
});
