/** A turn may produce one accepted customer-facing reply; split-message handling
 * happens inside that send. This prevents a model tool loop from sending follow-up
 * duplicates after the customer has already received the answer. */
export function hasAcceptedOutboundInTurn(outcomes: ReadonlyArray<{ kind: string }>): boolean {
  return outcomes.some(({ kind }) => kind === 'sent' || kind === 'already_sent' || kind === 'queued');
}
