import { describe, expect, it, vi } from 'vitest';
import { loadMatchedSkillBodies, loadSkills, matchSkills, renderMatchedSkillBodies } from './skills';

describe('loadSkills', () => {
  it('loadSkills expõe versionId de cada skill', async () => {
    const rows = [{ organization_id: null, id: 'ver-1', name: 'frete', description: 'd', body: 'b', matcher: { any_keywords: ['frete'] } }];
    const query = vi.fn().mockResolvedValue({ rows });
    const db = { query };
    const skills = await loadSkills(db as never, 'org1');
    expect(skills[0]?.versionId).toBe('ver-1');
    expect(skills[0]?.body).toBeUndefined();
    expect(String(query.mock.calls[0]?.[0])).not.toContain('v.body');
  });

  it('lê corpo e descrição somente para a skill casada e mantém filtro do tenant', async () => {
    const metadata = [{
      organization_id: 'org1', id: '00000000-0000-4000-8000-000000000001',
      name: 'objeção de preço', description: 'Ajuda a comparar opções',
      matcher: { any_keywords: ['caro'] }, manifest: [],
    }];
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: metadata })
      .mockResolvedValueOnce({ rows: [{ id: metadata[0]!.id, body: 'Compare alternativas reais.' }] });
    const db = { query };
    const skills = await loadSkills(db as never, 'org1');
    const match = matchSkills(skills, 'Achei caro');
    expect(match.matched).toHaveLength(1);
    const loaded = await loadMatchedSkillBodies(db as never, 'org1', match.matched);

    expect(query).toHaveBeenCalledTimes(2);
    expect(String(query.mock.calls[1]?.[0])).toContain('organization_id is null or organization_id = $2');
    expect(loaded[0]?.body).toBe('Compare alternativas reais.');
    expect(renderMatchedSkillBodies(loaded)).toContain('Ajuda a comparar opções');
  });

  it('não consulta corpos quando nenhuma skill casa', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    await expect(loadMatchedSkillBodies({ query } as never, 'org1', [])).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});
