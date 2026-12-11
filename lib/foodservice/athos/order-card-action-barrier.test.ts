import { describe, expect, it } from "vitest";

import { SarahOrderCardActionBarrier } from "./order-card-action-barrier";

describe("Sarah order card action barrier", () => {
  it("waits for a cart action started alongside the send tool before reading its result", async () => {
    const barrier = new SarahOrderCardActionBarrier();
    let cardReady = false;
    let releaseAction!: () => void;
    const action = new Promise<void>((resolve) => { releaseAction = resolve; })
      .then(() => { cardReady = true; });
    const tracked = barrier.track(action);
    let sendReadCard = false;
    const send = (async () => {
      await barrier.waitForPending();
      sendReadCard = true;
      return cardReady;
    })();

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sendReadCard).toBe(false);
    releaseAction();
    await tracked;
    await expect(send).resolves.toBe(true);
    expect(sendReadCard).toBe(true);
  });

  it("does not let a failed cart tool reject the send barrier", async () => {
    const barrier = new SarahOrderCardActionBarrier();
    barrier.track(Promise.reject(new Error("cart unavailable")));
    await expect(barrier.waitForPending()).resolves.toBeUndefined();
  });
});
