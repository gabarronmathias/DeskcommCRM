/** Detect an explicit currency amount without logging or interpreting the amount. */
export function containsExplicitPriceReference(text: string): boolean {
  return /(?:\bR\$\s*\d[\d.,]*|\b\d[\d.,]*\s*(?:reais|real)\b)/iu.test(text);
}

export function hasExplicitInboundPriceReference(
  messages: readonly { direction: 'inbound' | 'outbound'; body: string | null }[],
): boolean {
  return messages.some((message) => message.direction === 'inbound' &&
    message.body !== null && containsExplicitPriceReference(message.body));
}
