/** A dedicated port also works in a file:// document without SharedArrayBuffer. */
export class WorkerPermit {
  private held = false;
  private pending?: () => void;
  private budgetLevel = 0;
  constructor(private port?: MessagePort) {
    if (port)
      port.onmessage = ({data}) => {
        this.budgetLevel = data.level;
        if (data.granted) {
          this.held = true;
          this.pending?.();
          this.pending = undefined;
        }
      };
  }
  get pressure() {
    return this.budgetLevel;
  }
  async acquire() {
    if (!this.port || this.held) return;
    await new Promise<void>((resolve) => {
      this.pending = resolve;
      this.port!.postMessage('acquire');
    });
  }
  release() {
    if (!this.held) return;
    this.held = false;
    this.port?.postMessage('release');
  }
  async gpuWait<T>(promise: Promise<T>): Promise<T> {
    this.release();
    try {
      return await promise;
    } finally {
      await this.acquire();
    }
  }
  close() {
    this.release();
    this.port?.close();
  }
}
