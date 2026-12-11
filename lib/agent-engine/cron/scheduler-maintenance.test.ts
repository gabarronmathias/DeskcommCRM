import { describe, expect, it, vi } from "vitest";
import type pg from "pg";

import { runCronLoop } from "./scheduler";

describe("cron scheduler maintenance hook", () => {
  it("runs card retention through the existing loop without adding another scheduler", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const client = { query, release: vi.fn() };
    const pool = { connect: vi.fn(async () => client) } as unknown as pg.Pool;
    const controller = new AbortController();
    const runRetention = vi.fn(async () => { controller.abort(); return { deleted: 0 }; });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await runCronLoop(
      pool,
      { intervalMs: 30_000, batchSize: 1, staggerWindowMs: 0, retryBaseMs: 30_000 },
      log,
      controller.signal,
      { intervalMs: 900_000, run: runRetention },
    );

    expect(runRetention).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith(expect.stringContaining("from cron_jobs"), expect.any(Array));
  });
});
