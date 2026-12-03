import { describe, expect, it } from 'vitest';

import { CONVERSATION_STATE_POLICY, ritualBlocks } from './inbound-turn';
import { shouldRunStageClassifier } from './stage-classifier';
import type { ModelMessage } from '../edge/llm/run-model-call';
import { prepareToolResultsForStep, type PruneToolResultsKnobs } from './prune-tool-results';

const pruning: PruneToolResultsKnobs = { windowTurns: 1, minResultTokens: 20 };

function catalogRound(id: string, result: unknown): ModelMessage[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId: id, toolName: 'foodservice_search_catalog', input: { query: id } }],
    } as ModelMessage,
    {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: id, toolName: 'foodservice_search_catalog', output: { type: 'json', value: result } }],
    } as ModelMessage,
  ];
}

describe('contexto comercial e custo do Agent Engine', () => {
  it('separa memória durável de estado comercial e dá precedência à intenção explícita atual', () => {
    expect(CONVERSATION_STATE_POLICY).toContain('memória durável do cliente');
    expect(CONVERSATION_STATE_POLICY).toContain('estado temporário de uma negociação');
    expect(CONVERSATION_STATE_POLICY).toContain('intenção comercial explícita nesta mensagem prevalece');
    expect(CONVERSATION_STATE_POLICY).toContain('uma saudação isolada não solicita retomada');
    expect(CONVERSATION_STATE_POLICY).toContain('Não apague nem altere carrinho ou pedido existente por inferência');
  });

  it('marca checkpoint como histórico e preserva o índice durável de memória do cliente', () => {
    const previous = {
      commitments: ['verificar uma opção antiga'],
      objections: ['preço da negociação anterior'],
      next_action: 'retomar o orçamento anterior',
      rolling_summary: 'O cliente já pediu no passado.',
    } as Parameters<typeof ritualBlocks>[0];
    const state = {
      stage: 'negotiating',
      qualification: {},
      next_action: 'follow up the old deal',
    } as Parameters<typeof ritualBlocks>[1];
    const context = {
      lead_id: 'contact-test',
      contact: { name: 'Cliente', phone: null, email: null, tags: [], is_blocked: false },
      conversation_id: 'conversation-test',
      last_human_decision: null,
      messages: [],
    } as unknown as Parameters<typeof ritualBlocks>[2];
    const blocks = ritualBlocks(previous, state, context, 'preferência durável: gosta de bebidas cítricas');

    expect(blocks.join('\n')).toContain('historical_only');
    expect(blocks.join('\n')).toContain('Histórico acumulado, não representa intenção ativa');
    expect(blocks.join('\n')).toContain('preferência durável: gosta de bebidas cítricas');
    expect(blocks.join('\n')).not.toContain('follow up the old deal');
  });

  it('mantém resultados de busca atuais e compacta os antigos antes da rodada seguinte', () => {
    const largeResult = { products: Array.from({ length: 80 }, (_, index) => ({
      id: `product-${index}`,
      name: `Produto real ${index}`,
      price_cents: 1000 + index,
      description: 'descrição do produto '.repeat(10),
    })) };
    const messages = [
      ...catalogRound('old-search', largeResult),
      ...catalogRound('current-search', { products: [{ id: 'wanted', name: 'Pizza Portuguesa Grande', price_cents: 11490 }] }),
    ];

    expect(prepareToolResultsForStep(messages, 0, pruning)).toBe(messages);
    const nextStep = prepareToolResultsForStep(messages, 2, pruning);
    const oldResult = nextStep[1] as { content: Array<{ output: { type: string; value?: string } }> };
    const currentResult = nextStep[3] as { content: Array<{ output: { type: string; value?: unknown } }> };
    expect(oldResult.content[0]?.output.type).toBe('text');
    expect(oldResult.content[0]?.output.value).toContain('foodservice_search_catalog');
    expect(currentResult.content[0]?.output.type).toBe('json');
    expect(JSON.stringify(currentResult)).toContain('Pizza Portuguesa Grande');
  });

  it('não chama um classificador auxiliar de estágio quando a Luna já controla a mesma FSM', () => {
    expect(shouldRunStageClassifier({ enabled: true, agentCanUpdateLeadState: true })).toBe(false);
    expect(shouldRunStageClassifier({ enabled: true, agentCanUpdateLeadState: false })).toBe(true);
    expect(shouldRunStageClassifier({ enabled: false, agentCanUpdateLeadState: false })).toBe(false);
  });
});

