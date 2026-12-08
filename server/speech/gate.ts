import { delay } from "./timing";

export class TurnGate {
  private resolveCommit!: (at: number) => void;
  private at?: number;
  private skipPause?: AbortController;
  private expedited = false;
  readonly committed = new Promise<number>((resolve) => {
    this.resolveCommit = resolve;
  });

  static open(at = Date.now()): TurnGate {
    const gate = new TurnGate();
    gate.commit(at);
    return gate;
  }

  get isCommitted(): boolean {
    return this.at !== undefined;
  }

  commit(at = Date.now()): void {
    if (this.at !== undefined) return;
    this.at = at;
    this.resolveCommit(at);
  }

  expeditePlayback(): void {
    this.expedited = true;
    this.skipPause?.abort();
  }

  async waitForPlayback(signal: AbortSignal, waitMs: number): Promise<void> {
    const at = await this.until(signal);
    const remaining = at + waitMs - Date.now();
    if (remaining > 0 && !this.expedited) {
      this.skipPause ??= new AbortController();
      try {
        await delay(remaining, AbortSignal.any([signal, this.skipPause.signal]));
      } catch (error) {
        if (!this.expedited) throw error;
      }
    }
    signal.throwIfAborted();
  }

  until(signal: AbortSignal): Promise<number> {
    if (this.at !== undefined) return Promise.resolve(this.at);
    return new Promise<number>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      void this.committed.then((at) => {
        signal.removeEventListener("abort", onAbort);
        resolve(at);
      });
    });
  }
}
