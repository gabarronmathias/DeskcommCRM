import { describe, expect, it } from 'vitest';

import {
  commercialDoctrineForAgent,
  COMMERCIAL_DOCTRINE_VERSION,
  SARAH_COMMERCIAL_DOCTRINE,
} from './commercial-doctrine';

describe('doutrina comercial versionada', () => {
  it('declara os princípios comerciais sem transformar critérios em scripts', () => {
    expect(COMMERCIAL_DOCTRINE_VERSION).toBe('1.0.0');
    expect(SARAH_COMMERCIAL_DOCTRINE).toContain('Conheça a necessidade antes de oferecer');
    expect(SARAH_COMMERCIAL_DOCTRINE).toContain('não são um roteiro nem respostas prontas');
    expect(SARAH_COMMERCIAL_DOCTRINE).toContain('Não use pressão, urgência fabricada ou insistência');
    expect(SARAH_COMMERCIAL_DOCTRINE).toContain('ferramentas e resultados do servidor são a fonte da verdade');
  });

  it('aplica somente à Sarah da Chopperia, independente de caixa e espaços', () => {
    expect(commercialDoctrineForAgent('chopperia-do-gordo', 'Sarah')).toBe(SARAH_COMMERCIAL_DOCTRINE);
    expect(commercialDoctrineForAgent(' Chopperia-Do-Gordo ', ' SARAH ')).toBe(SARAH_COMMERCIAL_DOCTRINE);
    expect(commercialDoctrineForAgent('tortas-do-calmon', 'Sarah')).toBe('');
    expect(commercialDoctrineForAgent('chopperia-do-gordo', 'Outro agente')).toBe('');
    expect(commercialDoctrineForAgent(null, 'Sarah')).toBe('');
  });
});

