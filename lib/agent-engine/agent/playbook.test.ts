import { describe, expect, it } from 'vitest';

import { composePlaybook } from './playbook';

describe('composePlaybook platform addendum', () => {
  it('places the platform-owned doctrine after compliance and before tenant instructions', () => {
    const prompt = composePlaybook([
      { layer: 'platform', content: 'Compliance.' },
      { layer: 'tenant', content: 'Persona da Sarah.' },
      { layer: 'campaign', content: 'Campanha ativa.' },
    ], 'Doutrina comercial v1.0.0.');

    expect(prompt.indexOf('Compliance.')).toBeLessThan(prompt.indexOf('Doutrina comercial'));
    expect(prompt.indexOf('Doutrina comercial')).toBeLessThan(prompt.indexOf('Persona da Sarah.'));
    expect(prompt.indexOf('Persona da Sarah.')).toBeLessThan(prompt.indexOf('Campanha ativa.'));
  });

  it('keeps existing prompts byte-for-byte when no platform addendum is selected', () => {
    expect(composePlaybook([
      { layer: 'platform', content: 'Compliance.' },
      { layer: 'tenant', content: 'Persona.' },
    ])).toBe('=== playbook:platform ===\nCompliance.\n\n=== playbook:tenant ===\nPersona.');
  });
});

