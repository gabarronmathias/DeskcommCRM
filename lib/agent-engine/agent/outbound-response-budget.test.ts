import { describe, expect, it } from 'vitest';
import { hasAcceptedOutboundInTurn } from './outbound-response-budget';

describe('agent outbound response budget', () => {
  it.each(['sent', 'already_sent', 'queued'])('stops a second reply after %s is accepted', (kind) => {
    expect(hasAcceptedOutboundInTurn([{ kind }])).toBe(true);
  });

  it.each(['blocked', 'failed'])('allows a retry after %s', (kind) => {
    expect(hasAcceptedOutboundInTurn([{ kind }])).toBe(false);
  });

  it('does not stop the first reply', () => {
    expect(hasAcceptedOutboundInTurn([])).toBe(false);
  });
});
