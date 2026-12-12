import { describe, expect, it } from 'vitest';
import { estimatePromptTokenComponents } from '../edge/llm/prompt-token-estimates';
import type { ModelMessage } from '../edge/llm/run-model-call';
import { pruneToolResults } from './prune-tool-results';

function transcript(rounds: number): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (let index = 0; index < rounds; index += 1) {
    const toolCallId = `call-${index}`;
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool-call', toolCallId, toolName: 'foodservice_search_catalog', input: { query: `categoria-${index}` } }],
    } as unknown as ModelMessage);
    messages.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId,
        toolName: 'foodservice_search_catalog',
        output: { type: 'text', value: `resultado-${index} ` + 'produto preço disponibilidade descrição '.repeat(300) },
      }],
    } as unknown as ModelMessage);
  }
  return messages;
}

function estimatedMessagesTokens(messages: ModelMessage[]): number {
  return estimatePromptTokenComponents({ system: '', tools: undefined, messages }).message_tokens_estimated;
}

describe('pruneToolResults — orçamento entre steps', () => {
  it('reduz retransmissões antigas sem podar as duas rodadas mais recentes', () => {
    const fullHistory = transcript(8);
    const previousWindow = pruneToolResults(fullHistory, { windowTurns: 4, minResultTokens: 200 });
    const candidateWindow = pruneToolResults(fullHistory, { windowTurns: 2, minResultTokens: 200 });

    const previousTokens = estimatedMessagesTokens(previousWindow);
    const candidateTokens = estimatedMessagesTokens(candidateWindow);
    const reduction = 1 - candidateTokens / previousTokens;

    expect(reduction).toBeGreaterThan(0.2);
    expect(candidateWindow.slice(-4)).toEqual(fullHistory.slice(-4));
    expect(JSON.stringify(candidateWindow.slice(0, 12))).toContain('[resultado podado');
  });

  it('mantém intactos resultados pequenos e os dados da rodada atual', () => {
    const messages = transcript(3);
    const toolMessages = messages.filter((message) => message.role === 'tool');
    const tiny = {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'tiny', toolName: 'lookup', output: { type: 'text', value: 'ok' } }],
    } as unknown as ModelMessage;
    const withTiny = [...messages.slice(0, -1), tiny, messages[messages.length - 1]!];
    const pruned = pruneToolResults(withTiny, { windowTurns: 1, minResultTokens: 200 });

    expect(toolMessages).toHaveLength(3);
    expect(pruned[pruned.length - 2]).toEqual(tiny);
    expect(pruned[pruned.length - 1]).toEqual(messages[messages.length - 1]);
  });
});
