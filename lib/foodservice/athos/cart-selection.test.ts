import { describe, expect, it } from 'vitest';
import type { AthosCatalog } from './athos-catalog';
import { detectAndResolveCartSelection } from './cart-selection';

const catalog: AthosCatalog = {
  tenantSlug: 'chopperia-do-gordo',
  tenantDisplayName: 'Chopperia do Gordo',
  tenantCurrency: 'BRL',
  freeShippingThresholdCents: null,
  whatsappNumber: null,
  categories: [],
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
};

describe('catalog name resolution does not parse conversational intent', () => {
  it('does not interpret a preference as a literal product selection', () => {
    const result = detectAndResolveCartSelection('Quero algo mais tradicional', catalog);
    expect(result.matched).toBe(false);
    expect(result.items).toEqual([]);
  });

  it('resolves only the exact catalog name after the caller has interpreted intent', () => {
    const result = detectAndResolveCartSelection('Pizza Portuguesa Grande', catalog);
    expect(result.matched).toBe(true);
    expect(result.items).toMatchObject([{
      externalProductId: '2e3e4760-467e-4b01-85d3-0b40ffb6cd2c',
      productName: 'Pizza Portuguesa Grande',
      unitPriceCents: 11490,
      quantity: 1,
    }]);
  });
});

