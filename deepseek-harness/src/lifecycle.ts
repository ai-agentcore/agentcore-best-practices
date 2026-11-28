export class Lifecycle {
  private readonly active = new Map<string, AbortController>();
  private stopping = false;
  private onDrained!: () => void;
  private readonly drained = new Promise<void>(resolve => { this.onDrained = resolve; });

  get ready() { return !this.stopping; }

  begin(key: string, signal: AbortSignal) {
    if (this.stopping) throw new Error('Service is stopping');
    if (this.active.has(key)) throw new Error('Session already has an active run');
    signal.throwIfAborted();
    const controller = new AbortController();
    this.active.set(key, controller);
    return {
      signal: AbortSignal.any([signal, controller.signal]),
      release: () => {
        this.active.delete(key);
        if (this.stopping && !this.active.size) this.onDrained();
      },
    };
  }

  async stop() {
    this.stopping = true;
    for (const controller of this.active.values()) controller.abort();
    if (!this.active.size) this.onDrained();
    await this.drained;
  }
}
