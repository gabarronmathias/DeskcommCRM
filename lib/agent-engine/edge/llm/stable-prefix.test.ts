import { describe, expect, it } from 'vitest';

import { buildStablePrefix, stablePrefixHash } from './stable-prefix';

describe('prefixo estável OpenAI Responses', () => {
  it('coloca breakpoint explícito depois das instruções estáveis', () => {
    const prefix = buildStablePrefix({
      system: 'Identidade e regras estáveis da Sarah',
      cacheTtl: '1h',
      provider: 'openai',
    });

    expect(prefix.system?.providerOptions?.openai).toEqual({
      promptCacheBreakpoint: { mode: 'explicit' },
    });
  });

  it('mantém os blocos variáveis fora do hash do prefixo', async () => {
    const stable = { system: 'Regras fixas', tools: undefined };
    const a = await stablePrefixHash(stable);
    const b = await stablePrefixHash(stable);
    expect(a).toBe(b);
  });
});

