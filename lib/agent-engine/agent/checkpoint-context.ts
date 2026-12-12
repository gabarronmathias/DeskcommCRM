import type { ModelMessage } from "../edge/llm/run-model-call";

export interface PreviousCheckpointMemory {
  commitments: string[];
  objections: string[];
  next_action: string | null;
  rolling_summary: string;
}

const MAX_RECENT_MESSAGES = 8;
const MAX_MESSAGE_CHARS = 900;

/**
 * Builds the small, privacy-bounded transcript needed to update durable lead
 * memory. Catalog/tool payloads and the Sarah business prompt are deliberately
 * excluded: the checkpoint extracts continuity, it does not answer the lead.
 */
export function buildSelectiveCheckpointMessages(input: {
  previous: PreviousCheckpointMemory | null;
  recentMessages: ReadonlyArray<{ direction: "inbound" | "outbound"; body: string }>;
  currentInbound: string;
  agentMessages: readonly ModelMessage[];
}): ModelMessage[] {
  const recent = [...input.recentMessages.slice(-MAX_RECENT_MESSAGES)];
  const current = oneLine(input.currentInbound);
  const last = recent.at(-1);
  if (last?.direction === "inbound" && oneLine(last.body) === current) recent.pop();

  const history = recent.map(({ direction, body }) => ({
    role: direction === "inbound" ? "cliente" : "sarah",
    text: oneLine(body),
  }));
  const assistantText = input.agentMessages.flatMap((message) => {
    if (message.role !== "assistant") return [];
    if (typeof message.content === "string") {
      return message.content.trim() === ""
        ? []
        : [{ role: "sarah", text: oneLine(message.content) }];
    }
    return message.content.flatMap((part) => {
      if (part.type === "text" && part.text.trim() !== "") {
        return [{ role: "sarah", text: oneLine(part.text) }];
      }
      if (part.type === "tool-call" && (part.toolName === "send_message" || part.toolName === "send_template")) {
        const args = part.input;
        if (typeof args === "object" && args !== null && "body" in args && typeof args.body === "string") {
          return [{ role: "sarah", text: oneLine(args.body) }];
        }
      }
      return [];
    });
  });

  const context = {
    previous_memory: input.previous
      ? {
          commitments: input.previous.commitments.slice(-12).map(oneLine),
          objections: input.previous.objections.slice(-12).map(oneLine),
          next_action:
            input.previous.next_action === null ? null : oneLine(input.previous.next_action),
          rolling_summary: oneLine(input.previous.rolling_summary.slice(-2500)),
        }
      : null,
    recent_dialogue: history,
    current_inbound: current,
    current_agent_responses: assistantText,
  };

  return [{ role: "user", content: JSON.stringify(context) }];
}

export const SELECTIVE_CHECKPOINT_SYSTEM =
  "Você atualiza somente a memória estruturada de continuidade de um contato. " +
  "Preserve compromissos, preferências, objeções ainda relevantes e próxima ação explícita; " +
  "não transforme histórico em intenção de compra atual. A intenção e as correções recentes do cliente " +
  "prevalecem sobre inferências antigas. Mantenha o resumo anterior e acrescente apenas fatos úteis " +
  "deste diálogo. Não invente fatos, resultados de ferramentas ou operações.";

function oneLine(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= MAX_MESSAGE_CHARS
    ? normalized
    : `${normalized.slice(0, MAX_MESSAGE_CHARS)}…`;
}
