import { describe, expect, it } from 'vitest';

import { containsExplicitPriceReference, hasExplicitInboundPriceReference } from './explicit-price-reference';

describe('explicit price reference detection for recommendation tool context', () => {
  it('recognizes monetary amounts without retaining or returning the amount', () => {
    expect(containsExplicitPriceReference('Quero gastar até R$ 60,00.')).toBe(true);
    expect(containsExplicitPriceReference('Essa opção de 40 reais ficou cara.')).toBe(true);
    expect(containsExplicitPriceReference('O item custa R$114,90.')).toBe(true);
  });

  it('does not treat quantities or ordinary item selection as a price limit', () => {
    expect(containsExplicitPriceReference('Quero uma Portuguesa Grande.')).toBe(false);
    expect(containsExplicitPriceReference('Somos duas pessoas.')).toBe(false);
    expect(containsExplicitPriceReference('Quero duas pizzas para entregar.')).toBe(false);
  });

  it('does not treat the assistant quoting its own catalog price as a customer budget', () => {
    expect(hasExplicitInboundPriceReference([
      { direction: 'inbound', body: 'Quero uma Portuguesa Grande.' },
      { direction: 'outbound', body: 'A pizza custa R$ 114,90.' },
    ])).toBe(false);
    expect(hasExplicitInboundPriceReference([
      { direction: 'inbound', body: 'Meu limite é R$ 60.' },
      { direction: 'outbound', body: 'Entendi.' },
    ])).toBe(true);
  });
});
