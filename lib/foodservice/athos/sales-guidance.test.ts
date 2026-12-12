import { describe, expect, it } from 'vitest';
import {
  applyChopperiaSalesGuidance,
  CHOPPERIA_SALES_GUIDANCE,
  hasMultipleQuestions,
  hasSarahIntroduced,
  isBroadPizzaDiscoveryRequest,
  isExplicitPizzaListRequest,
  isPizzaCatalogDump,
  shouldRequestChopperiaCatalogConfirmation,
  suppressRepeatedSarahIntroduction,
} from './sales-guidance';

describe('Sarah consultative foodservice guidance', () => {
  it('limits broad catalog answers and discovers preferences before recommendations or checkout', () => {
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('Não consulte ferramenta de catálogo nem cite produtos nessa resposta');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('descubra uma preferência');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('2 ou 3 produtos');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('confirmação explícita antes de criar pedido');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('Use nomes e preços exatos');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('não use perguntas genéricas de upsell');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('Ofereça no máximo uma alternativa real');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('não como escolha automática de categoria');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('avalie os resultados e categorias correspondentes');
    expect(CHOPPERIA_SALES_GUIDANCE).toContain('acrescente exatamente o produto escolhido');
  });

  it('applies only to the Chopperia tenant slug', () => {
    expect(applyChopperiaSalesGuidance('base', 'chopperia-do-gordo')).toContain(CHOPPERIA_SALES_GUIDANCE);
    expect(applyChopperiaSalesGuidance('base', 'tortas-do-calmon')).toBe('base');
  });

  it('blocks a repeated self-introduction based on assistant history in this conversation', () => {
    const history = [
      { direction: 'inbound' as const, body: 'Oi' },
      { direction: 'outbound' as const, body: 'Olá! Eu sou a Sarah, atendente da Chopperia.' },
    ];
    expect(hasSarahIntroduced(history)).toBe(true);
    expect(suppressRepeatedSarahIntroduction('Eu sou a Sarah. Posso ajudar com o cardápio?', true))
      .toBe('Posso ajudar com o cardápio?');
    expect(suppressRepeatedSarahIntroduction('Eu sou a Sarah. Posso ajudar?', false))
      .toBe('Eu sou a Sarah. Posso ajudar?');
    expect(hasSarahIntroduced([{ direction: 'outbound', body: '[Mensagem anterior enviada por um atendente humano] Olá, sou Sarah.' }]))
      .toBe(false);
    expect(applyChopperiaSalesGuidance('base', 'chopperia-do-gordo', { hasSarahIntroduced: true }))
      .toContain('não se apresente novamente neste turno');
  });

  it('turns broad pizza questions into preference discovery and leaves explicit list requests searchable', () => {
    expect(isBroadPizzaDiscoveryRequest('Quais pizzas vocês têm?')).toBe(true);
    expect(isBroadPizzaDiscoveryRequest('Que sabores de pizza tem?')).toBe(true);
    expect(isExplicitPizzaListRequest('Quais pizzas vocês têm? Me manda a lista completa.')).toBe(true);
    expect(isExplicitPizzaListRequest('Quero ver o cardápio completo de pizzas')).toBe(true);
    expect(isPizzaCatalogDump('Temos bastante variedade 😊 Você prefere sabores tradicionais ou mais recheados?'))
      .toBe(false);
    expect(isPizzaCatalogDump('Temos Portuguesa, Calabresa e Mussarela.')).toBe(true);
    expect(isPizzaCatalogDump('• Portuguesa\n• Calabresa')).toBe(true);
    expect(applyChopperiaSalesGuidance('base', 'chopperia-do-gordo', { broadPizzaDiscovery: true }))
      .toContain('faça apenas uma pergunta para descobrir a preferência');
  });

  it('keeps each commercial message to one question and one topic', () => {
    expect(hasMultipleQuestions('Você prefere sabores tradicionais ou diferentes?')).toBe(false);
    expect(hasMultipleQuestions('Qual sabor você prefere? Para quantas pessoas?')).toBe(true);
    expect(hasMultipleQuestions('Qual sabor e qual tamanho você quer?')).toBe(true);
  });

  it('opens a human confirmation only for missing Chopperia catalog items', () => {
    expect(shouldRequestChopperiaCatalogConfirmation('chopperia-do-gordo', 'athos_product_not_found')).toBe(true);
    expect(shouldRequestChopperiaCatalogConfirmation('tortas-do-calmon', 'athos_product_not_found')).toBe(false);
    expect(shouldRequestChopperiaCatalogConfirmation('chopperia-do-gordo', null)).toBe(false);
  });
});

