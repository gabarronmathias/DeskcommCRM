import { describe, expect, it } from 'vitest';
import type { AthosCatalog } from './athos-catalog';
import { customerMessageIdentifiesProduct, detectAndResolveCartSelection } from './cart-selection';

const catalog: AthosCatalog = {
  tenantSlug: 'chopperia-do-gordo', tenantDisplayName: 'Chopperia do Gordo', tenantCurrency: 'BRL',
  freeShippingThresholdCents: null, whatsappNumber: null, categories: [],
  recommendationRules: [],
  products: [
    { id: 'port-grande', categoryId: 'pizza', name: 'Pizza Portuguesa (Grande)', slug: 'portuguesa-grande', priceCents: 11490, description: null, emoji: null, modifierGroups: [] },
    { id: 'calab-grande', categoryId: 'pizza', name: 'Pizza Calabresa (Grande)', slug: 'calabresa-grande', priceCents: 11490, description: null, emoji: null, modifierGroups: [] },
  ],
};

describe('pizza catalog item resolution', () => {
  it.each([
    ['Quero uma Pizza Portuguesa Grande', 'port-grande'],
    ['Quero uma Pizza Calabresa Grande', 'calab-grande'],
  ])('resolves the existing flavor %s to its catalog product', (text, id) => {
    const result = detectAndResolveCartSelection(text, catalog);
    expect(result.matched).toBe(true);
    expect(result.items[0]?.externalProductId).toBe(id);
    expect(result.unresolvedNames).toEqual([]);
  });

  it('stores an onion omission as a free item note without inventing a product', () => {
    const result = detectAndResolveCartSelection('Quero uma Pizza Calabresa Grande sem cebola', catalog);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      externalProductId: 'calab-grande',
      productName: 'Pizza Calabresa (Grande)',
      unitPriceCents: 11490,
      notes: ['Sem cebola'],
      modifiers: [],
    });
  });

  it('reports an unknown flavor for confirmation instead of fabricating a match', () => {
    const result = detectAndResolveCartSelection('Quero uma Pizza de Alcachofra Grande', catalog);
    expect(result.matched).toBe(false);
    expect(result.unresolvedNames).toEqual(['Pizza de Alcachofra Grande']);
  });

  it('asks which size when a flavor exists in multiple sizes', () => {
    const result = detectAndResolveCartSelection('Quero uma Pizza Calabresa', {
      ...catalog,
      products: [...catalog.products, {
        ...catalog.products[1]!, id: 'calab-individual', name: 'Pizza Calabresa (Individual)',
        slug: 'calabresa-individual',
      }],
    });
    expect(result.ambiguousNames).toEqual(['Pizza Calabresa']);
    expect(result.items).toEqual([]);
  });
});

describe('catalog product selection integrity', () => {
  it('recognizes a customer preference when the current message names the real catalog product', () => {
    expect(customerMessageIdentifiesProduct('Eu prefiro Guaraná.', 'Guaraná 600 ml')).toBe(true);
  });

  it('does not treat rejection of an unspecified drink as acceptance of a recommendation', () => {
    expect(customerMessageIdentifiesProduct('Não gosto dessa bebida. O que mais combina?', 'Guaraná 600 ml')).toBe(false);
  });

  it('identifies a chosen pizza without relying on a full catalog title match', () => {
    expect(customerMessageIdentifiesProduct('Quero uma Portuguesa Grande', 'Pizza Portuguesa (Grande)')).toBe(true);
  });
});
