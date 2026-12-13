import { encode } from "gpt-tokenizer";

import type { ModelMessage, ToolSet } from "./run-model-call";

export interface PromptTokenComponentEstimate {
  system_tokens_estimated: number;
  tool_schema_tokens_estimated: number;
  message_tokens_estimated: number;
  total_tokens_estimated: number;
}

/** Estimates component sizes without returning or storing any prompt content. */
export function estimatePromptTokenComponents(input: {
  system: unknown;
  tools: ToolSet | undefined;
  messages: readonly ModelMessage[];
}): PromptTokenComponentEstimate {
  const system = estimate(input.system);
  const tools = input.tools === undefined ? 0 : estimate(input.tools);
  const messages = estimate(input.messages);
  return {
    system_tokens_estimated: system,
    tool_schema_tokens_estimated: tools,
    message_tokens_estimated: messages,
    total_tokens_estimated: system + tools + messages,
  };
}

function estimate(value: unknown): number {
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value ?? "");
    return encode(serialized ?? "").length;
  } catch {
    return 0;
  }
}
