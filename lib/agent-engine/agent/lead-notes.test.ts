import { describe, expect, it, vi } from 'vitest';

import { buildNotesIndexBlock } from './lead-notes';

describe('buildNotesIndexBlock', () => {
  it('retorna o índice e a contagem da mesma leitura', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        { id: 'note-1', headline: 'Prefere entrega' },
        { id: 'note-2', headline: 'Gosta de sabores tradicionais' },
      ],
    });
    const result = await buildNotesIndexBlock({ query } as never, 'tenant-1', 'lead-1', 500);

    expect(result.count).toBe(2);
    expect(result.block).toContain('Prefere entrega');
    expect(query).toHaveBeenCalledTimes(1);
  });
});
