/** Only successful checkpoint commits extend a shard's own stop deadline. */
export const STOP_IDLE_MS = 15_000;

export class StopReceipt {
  private timer?: ReturnType<typeof setTimeout>;
  private resolve!: (received: boolean) => void;
  private settled = false;
  readonly done = new Promise<boolean>((resolve) => {
    this.resolve = resolve;
  });

  wait() {
    if (!this.settled && this.timer === undefined) this.arm();
    return this.done;
  }

  committed() {
    if (this.timer !== undefined) this.arm();
  }

  private arm() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.finish(false), STOP_IDLE_MS);
  }

  finish(received = true) {
    if (this.settled) return;
    this.settled = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.resolve(received);
  }
}
