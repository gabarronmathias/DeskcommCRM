import { describe, expect, it } from 'vitest';
import {
  assistantAskedToConfirmOrder,
  detectContextualOrderConfirmation,
  detectExplicitConfirmation,
} from './confirmation-detector';

const items = [
  { productName: 'Filé à Parmegiana Família' },
  { productName: 'Coca-Cola 2L' },
];
const exactSummary = 'Filé à Parmegiana Família + Coca-Cola 2L. Retirada, Pix, total R$ 241,90. Posso confirmar o pedido?';

describe('contextual order confirmation', () => {
  it('accepts a short natural affirmative only for the exact order just summarized', () => {
    expect(detectContextualOrderConfirmation({
      inboundText: 'pode.', previousAssistantText: exactSummary, items, totalCents: 24190,
    })).toBe(true);
  });

  it('does not treat a generic affirmative as consent to a different or unsummarized order', () => {
    expect(detectContextualOrderConfirmation({
      inboundText: 'pode', previousAssistantText: exactSummary, items, totalCents: 12590,
    })).toBe(false);
    expect(detectContextualOrderConfirmation({
      inboundText: 'pode', previousAssistantText: 'Posso confirmar o pedido?', items, totalCents: 24190,
    })).toBe(false);
    expect(assistantAskedToConfirmOrder(exactSummary, [{ productName: 'Pizza Portuguesa Grande' }], 24190)).toBe(false);
  });

  it('accepts the production summary with catalog names rendered commercially and natural confirmations', () => {
    const productionItems = [
      { productName: 'Pizza Calabresa (Grande)' },
      { productName: 'COCA 2 LITROS' },
    ];
    const productionSummary = [
      'Pedido:',
      '',
      'Pizza Calabresa grande — R$ 114,90',
      'Coca-Cola de 2 litros — R$ 18,00',
      '',
      'Retirada | Pix',
      'Total: R$ 132,90',
      '',
      'Posso registrar o pedido com esses dados?',
    ].join('\n');

    expect(assistantAskedToConfirmOrder(productionSummary, productionItems, 13290)).toBe(true);
    expect(detectContextualOrderConfirmation({
      inboundText: 'sIM', previousAssistantText: productionSummary, items: productionItems, totalCents: 13290,
    })).toBe(true);
    expect(detectExplicitConfirmation('pode registrar')).toBe(true);
    expect(detectExplicitConfirmation('pode registrar o pedido')).toBe(true);
    expect(assistantAskedToConfirmOrder(productionSummary, productionItems, 13289)).toBe(false);
    expect(assistantAskedToConfirmOrder(
      productionSummary.replace('Pizza Calabresa grande', 'Pizza Portuguesa grande'),
      productionItems,
      13290,
    )).toBe(false);
  });

  it('does not interpret a direct negative as confirmation', () => {
    expect(detectExplicitConfirmation('não pode registrar')).toBe(false);
    expect(detectExplicitConfirmation('não confirmo')).toBe(false);
  });
});
