import { describe, expect, it } from 'vitest';
import { AGENT_TOOL_DEFS } from './inbound-turn';

import {
  appliesChopperiaSarahCommercialInitiative,
  CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY,
} from './commercial-initiative';

describe('Chopperia Sarah contextual commercial initiative', () => {
  it('is scoped to Sarah in the Chopperia tenant', () => {
    expect(appliesChopperiaSarahCommercialInitiative({
      tenantSlug: 'chopperia-do-gordo',
      agentName: 'Sarah',
    })).toBe(true);
    expect(appliesChopperiaSarahCommercialInitiative({
      tenantSlug: 'tortas-do-calmon',
      agentName: 'Sarah',
    })).toBe(false);
    expect(appliesChopperiaSarahCommercialInitiative({
      tenantSlug: 'chopperia-do-gordo',
      agentName: 'Support',
    })).toBe(false);
    expect(appliesChopperiaSarahCommercialInitiative({ tenantSlug: null, agentName: 'Sarah' })).toBe(false);
  });

  it('guides contextual initiative while preserving choice, grounding, and checkout autonomy', () => {
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('espontaneamente');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('preferências');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('catálogo');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('foodservice_recommend_products');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('A consulta usada para localizar o item principal não valida um complemento');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('pediu rapidez');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('somente o item');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('já recusou');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('sem insistir');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('recusar');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('Não adicione complemento ao carrinho sem aceitação clara');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('você deve recomendá-lo espontaneamente');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('quantidade de pessoas');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('priorize um formato que atenda ao grupo');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('refrigerante de 2 litros');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('uma linha em branco entre assuntos');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('sem criar chamadas extras');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).toContain('não chame foodservice_read_cart para reler o mesmo estado');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).not.toContain('A iniciativa é opcional');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).not.toContain('você pode recomendá-lo espontaneamente');
    expect(CHOPPERIA_SARAH_COMMERCIAL_INITIATIVE_POLICY).not.toMatch(/Coca-Cola|Guaraná|Portuguesa|Calabresa|R\$\s?\d/);
  });

  it('requires null instead of an invented price ceiling when no budget was stated', () => {
    const schema = AGENT_TOOL_DEFS.foodservice_recommend_products.inputSchema;
    expect(schema.safeParse({ query: 'bebida para acompanhar' }).success).toBe(false);
    expect(schema.safeParse({ query: 'bebida para acompanhar', price_ceiling_cents: null }).success).toBe(true);
    expect(schema.safeParse({ query: 'alternativa abaixo de R$ 40', price_ceiling_cents: 4000 }).success).toBe(true);
    expect(schema.safeParse({ query: 'bebida para acompanhar', price_ceiling_cents: 0 }).success).toBe(false);
    expect(AGENT_TOOL_DEFS.foodservice_recommend_products.description).toContain('maior formato identificado');
  });
});
