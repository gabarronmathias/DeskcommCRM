import { describe, expect, it } from "vitest";
import { selectSarahModelDraft } from "@/lib/admin/sarah-model-draft";

describe("platform admin Sarah draft hydration", () => {
  it("selects the existing latest Terra draft so test and publish are enabled without duplicating it", () => {
    const versions = [
      { id: "draft-v2", status: "draft", provider: "openai", model: "gpt-6.1-terra", reasoning_effort: "low" },
      { id: "published-v1", status: "published", provider: "openai", model: "gpt-5-mini", reasoning_effort: "low" },
    ];

    expect(selectSarahModelDraft(versions)).toEqual(versions[0]);
  });

  it("does not expose test or publish when there is no draft", () => {
    const versions = [
      { id: "published-v1", status: "published", provider: "openai", model: "gpt-5-mini", reasoning_effort: "low" },
    ];

    expect(selectSarahModelDraft(versions)).toBeNull();
  });
});
