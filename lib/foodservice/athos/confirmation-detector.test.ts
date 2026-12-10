import { describe, expect, it } from 'vitest';
import { assistantAskedToConfirmOrder, detectContextualOrderConfirmation } from './confirmation-detector';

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
});
