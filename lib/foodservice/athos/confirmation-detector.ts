/**
 * Detector de confirmacao explicita para o pedido Athos (briefing recovery
 * Athos x Sarah E2E 2026-09-13).
 *
 * Reconhece confirmacoes inequivocas:
 *   "confirmar pedido"
 *   "confirmo"
 *   "pode confirmar"
 *   "fechar pedido"
 *   "pode fechar"
 *   "confirmar"
 *
 * Afirmacoes curtas como "pode" so contam quando a mensagem anterior da
 * assistente apresentou todos os itens e o valor atual e pediu confirmacao.
 */

export const CONFIRMATION_PHRASES: ReadonlyArray<string> = [
  'confirmar pedido',
  'confirma o pedido',
  'confirmo o pedido',
  'pode confirmar',
  'pode fechar',
  'pode registrar o pedido',
  'pode registrar',
  'fechar pedido',
  'confirma',
  'confirmo',
  'pode confirmar o pedido',
  'finalizar pedido',
  'manda ver',
];

const CONFIRMATION_RE = new RegExp(
  `\\b(?:${CONFIRMATION_PHRASES.map(escapeForRegex).join('|')})\\b`,
  'iu',
);

export function detectExplicitConfirmation(text: string): boolean {
  const normalized = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.!?]+$/g, '')
    .trim()
    .toLowerCase();
  // Uma negação direta não pode virar consentimento só porque contém “confirmar”
  // ou “pode registrar”. A confirmação ainda passa pelo gate do resumo exato.
  if (/\bnao\s+(?:(?:quero|vou)\s+)?(?:pode\s+(?:confirmar|registrar)|confirm(?:ar|o|a)?|registr(?:ar|e))\b/u.test(normalized)) {
    return false;
  }
  if (CONFIRMATION_RE.test(normalized)) return true;
  return /\bconfirmar\b|\bpode fechar\b/i.test(normalized);
}

/**
 * A short affirmative is consent only when the immediately preceding trusted
 * assistant message asked to confirm the exact current cart and total.
 */
export function detectContextualOrderConfirmation(input: {
  inboundText: string;
  previousAssistantText: string;
  items: ReadonlyArray<{ productName: string }>;
  totalCents: number;
}): boolean {
  const inbound = normalizeConfirmationText(input.inboundText);
  if (!/^(?:sim|pode|pode sim|sim pode|pode ser|isso|ok|ok pode)$/u.test(inbound)) return false;
  return assistantAskedToConfirmOrder(input.previousAssistantText, input.items, input.totalCents);
}

export function assistantAskedToConfirmOrder(
  previousAssistantText: string,
  items: ReadonlyArray<{ productName: string }>,
  totalCents: number,
): boolean {
  if (items.length === 0 || !Number.isInteger(totalCents) || totalCents < 0) return false;
  const assistantAskedQuestion = previousAssistantText.includes('?');
  const previous = normalizeConfirmationText(previousAssistantText);
  if (!assistantAskedQuestion || !/\b(?:pedido|confirm|fech)\w*\b/u.test(previous)) return false;
  const previousTokens = new Set(productTokens(previous));
  if (!items.every((item) => {
    const requiredTokens = productTokens(item.productName);
    // A Sarah pode apresentar o nome comercial com capitalização, pontuação,
    // hífen ou unidade escritos de forma diferente do nome interno do catálogo.
    // Exigimos todos os tokens do item (inclusive tamanho/variante) no resumo.
    return requiredTokens.length > 0 && requiredTokens.every((token) => previousTokens.has(token));
  })) return false;

  const whole = Math.floor(totalCents / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const cents = String(totalCents % 100).padStart(2, '0');
  const amount = `${whole},${cents}`;
  return new RegExp(`\\br\\$\\s*${escapeForRegex(amount)}(?!\\d)`, 'u').test(previous);
}

function normalizeConfirmationText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.!?]+$/g, '')
    .trim();
}

function productTokens(text: string): string[] {
  const normalized = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase('pt-BR')
    .replace(/\b(\d+)\s*(?:l|litro|litros)\b/gu, '$1 litro')
    .replace(/\blitros?\b/gu, 'litro');
  return normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function escapeForRegex(phrase: string): string {
  return phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
