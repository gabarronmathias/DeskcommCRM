import { describe, expect, it } from "vitest";
import { selectSarahModelDraft } from "@/lib/admin/sarah-model-draft";

describe("platform admin Sarah draft hydration", () => {
  it("selects the existing latest Terra draft so test and publish are enabled without duplicating it", () => {
    const versions = [
      { id: "draft-v2", version_number: 2, status: "draft", provider: "openai", model: "gpt-6.1-terra", reasoning_effort: "low" },
      { id: "published-v1", version_number: 1, status: "published", provider: "openai", model: "gpt-5-mini", reasoning_effort: "low" },
    ];

    expect(selectSarahModelDraft(versions, 1)).toEqual(versions[0]);
  });

  it("does not expose test or publish when there is no draft", () => {
    const versions = [
      { id: "published-v1", version_number: 1, status: "published", provider: "openai", model: "gpt-5-mini", reasoning_effort: "low" },
    ];

    expect(selectSarahModelDraft(versions, 1)).toBeNull();
  });

  it("ignores an orphaned draft older than the published version", () => {
    const versions = [
      { id: "published-v7", version_number: 7, status: "published", provider: "openai", model: "gpt-6-luna", reasoning_effort: "low" },
      { id: "draft-v4", version_number: 4, status: "draft", provider: "openai", model: "gpt-6-luna", reasoning_effort: "low" },
    ];

    expect(selectSarahModelDraft(versions, 7)).toBeNull();
  });
});
