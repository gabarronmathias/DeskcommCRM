/**
 * Coordena ações do carrinho com o envio de card no mesmo turno do Agent Engine.
 * O SDK pode executar ferramentas em paralelo; o envio aguarda apenas ações que
 * produzem um snapshot de carrinho/OMS usado pelo card.
 */
export class SarahOrderCardActionBarrier {
  private readonly pending = new Set<Promise<unknown>>();

  track<T>(action: Promise<T>): Promise<T> {
    const tracked = action.finally(() => this.pending.delete(tracked));
    // O caller recebe a rejeição normalmente; esta ramificação só evita uma
    // janela de unhandled rejection enquanto o send_message espera a barreira.
    void tracked.catch(() => undefined);
    this.pending.add(tracked);
    return tracked;
  }

  async waitForPending(): Promise<void> {
    // Permite que as demais tools da mesma rodada do SDK registrem suas ações.
    await new Promise<void>((resolve) => setImmediate(resolve));
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }
}
