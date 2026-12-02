import { describe, expect, it } from "vitest";

import { costCents } from "./pricing";

describe("OpenAI model usage pricing", () => {
  it("records Luna input, cached input, cache writes and output", () => {
    expect(costCents("gpt-6-luna", {
      inputTokens: 1_000_000,
      outputTokens: 20_000,
      cacheReadTokens: 100_000,
      cacheWriteTokens: 10_000,
    })).toBeCloseTo(10.125, 6);
  });

  it("records Terra at its configured model rates", () => {
    expect(costCents("gpt-6.1-terra-2026-11-30", {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
    })).toBeCloseTo(5, 6);
  });

  it("keeps unknown-model costs explicitly unknown", () => {
    expect(costCents("unpriced-model", {
      inputTokens: 10,
      outputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })).toBeNull();
  });
});
