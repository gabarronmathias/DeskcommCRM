import { describe, expect, it } from 'vitest';

import { runModelCall, tool } from './run-model-call';
import { z } from 'zod';

const AGENT_VERSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function fixture() {
  const modelIds: string[] = [];
  const requests: Record<string, unknown>[] = [];
  let callId = 0;
  const query = async (sql: string) => {
    if (sql.includes("settings->'llm'")) {
      return {
        rows: [{ llm: { provider: 'openai', default_model: 'gpt-5-mini', params: {}, enabled_models: [] } }],
      };
    }
    if (sql.includes('from ai_purpose_bindings')) {
      return {
        rows: [
          { provider: 'openai', credential_id: null, model_id: 'gpt-5-mini', base_url: null, is_enabled: true },
        ],
      };
    }
    if (sql.includes('from ai_provider_credentials')) return { rows: [] };
    if (sql.includes('insert into llm_calls')) return { rows: [{ id: `call-${++callId}` }] };
    return { rows: [] };
  };
  const model = (modelId: string) => {
    modelIds.push(modelId);
    return {
      specificationVersion: 'v3',
      provider: 'openai',
      modelId,
      doGenerate: async (options: Record<string, unknown>) => {
        requests.push(options);
        return {
          content: [{ type: 'text', text: 'ok' }],
          finishReason: { unified: 'stop', raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 10 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        };
      },
    } as never;
  };
  return {
    modelIds,
    requests,
    db: { query } as never,
    registry: { openai: (_key: string, modelId: string) => model(modelId) },
  };
}

async function call(tenantId: string) {
  const f = fixture();
  const result = await runModelCall(
    f.db,
    { openaiApiKey: 'test-key' },
    {
      tenantId,
      conversationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      agentVersionId: AGENT_VERSION,
      jobId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      purpose: 'agent_turn',
      model: 'gpt-6.1-terra',
      llmOverride: { provider: 'openai' },
      system: 'stable Sarah rules',
      messages: [{ role: 'user', content: 'Quais pizzas vocês têm?' }],
    },
    { registry: f.registry },
  );
  return { ...f, result };
}

describe('Sarah publicada no GPT-6.1 Terra', () => {
  it('respeita o modelo publicado e ativa reasoning low e cache explícito 30m', async () => {
    const out = await call('11111111-1111-4111-8111-111111111111');
    expect(out.modelIds).toEqual(['gpt-6.1-terra']);
    expect(out.result).toMatchObject({ provider: 'openai', model: 'gpt-6.1-terra' });
    expect(out.requests[0]?.providerOptions).toMatchObject({
      openai: {
        reasoningEffort: 'low',
        reasoningMode: 'standard',
        promptCacheOptions: { mode: 'explicit', ttl: '30m' },
      },
    });
    expect(out.requests[0]?.providerOptions).toHaveProperty('openai.promptCacheKey');
  });

  it('isola a chave de cache por tenant', async () => {
    const first = await call('11111111-1111-4111-8111-111111111111');
    const second = await call('22222222-2222-4222-8222-222222222222');
    const firstKey = (first.requests[0]?.providerOptions as { openai: { promptCacheKey: string } }).openai.promptCacheKey;
    const secondKey = (second.requests[0]?.providerOptions as { openai: { promptCacheKey: string } }).openai.promptCacheKey;
    expect(firstKey).not.toBe(secondKey);
  });

  it('para o loop após envio aceito e continua se a ferramenta falhar', async () => {
    for (const accepted of [true, false]) {
      const calls: unknown[] = [];
      let dbCallId = 0;
      const db = {
        query: async (sql: string) => {
          if (sql.includes("settings->'llm'")) return { rows: [{ llm: { provider: 'openai', default_model: 'gpt-5-mini', params: {}, enabled_models: [] } }] };
          if (sql.includes('from ai_purpose_bindings')) return { rows: [{ provider: 'openai', credential_id: null, model_id: 'gpt-6-luna', base_url: null, is_enabled: true }] };
          if (sql.includes('from ai_provider_credentials')) return { rows: [] };
          if (sql.includes('insert into llm_calls')) return { rows: [{ id: `call-${++dbCallId}` }] };
          return { rows: [] };
        },
      } as never;
      const model = {
        specificationVersion: 'v3',
        provider: 'openai',
        modelId: 'gpt-6-luna',
        doGenerate: async () => {
          calls.push(true);
          return {
            content: calls.length === 1
              ? [{ type: 'tool-call', toolCallId: 'send-1', toolName: 'send_message', input: JSON.stringify({ body: 'Resposta' }) }]
              : [{ type: 'text', text: 'fim' }],
            finishReason: { unified: calls.length === 1 ? 'tool-calls' : 'stop', raw: undefined },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
            warnings: [],
          };
        },
      } as never;
      const result = await runModelCall(db, { openaiApiKey: 'test-key' }, {
        tenantId: '11111111-1111-4111-8111-111111111111',
        agentVersionId: AGENT_VERSION,
        model: 'gpt-6-luna',
        llmOverride: { provider: 'openai' },
        messages: [{ role: 'user', content: 'oi' }],
        tools: {
          send_message: tool({
            inputSchema: z.object({ body: z.string() }),
            execute: async () => ({ ok: accepted, status: accepted ? 'enviada' : 'vetoed' }),
          }),
        },
        stopAfterSuccessfulTools: ['send_message'],
      }, { registry: { openai: () => model } });

      expect(calls).toHaveLength(accepted ? 1 : 2);
      expect(result.result.steps).toHaveLength(accepted ? 1 : 2);
    }
  });
});

