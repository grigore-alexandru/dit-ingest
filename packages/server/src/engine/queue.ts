/** Runs tasks with bounded concurrency; tasks must not reject (callers handle their own errors). */
export class TaskQueue {
  private readonly waiting: (() => Promise<void>)[] = [];
  private running = 0;
  private readonly listeners: (() => void)[] = [];
  private readonly concurrency: number;

  constructor(concurrency: number) {
    this.concurrency = Math.max(1, concurrency);
  }

  /** Queued + running. */
  get size(): number {
    return this.waiting.length + this.running;
  }

  push(task: () => Promise<void>): void {
    this.waiting.push(task);
    this.pump();
  }

  private pump(): void {
    while (this.running < this.concurrency) {
      const task = this.waiting.shift();
      if (!task) break;
      this.running++;
      void task()
        .catch(() => undefined)
        .finally(() => {
          this.running--;
          this.pump();
          this.notify();
        });
    }
  }

  private notify(): void {
    for (const l of this.listeners.splice(0)) l();
  }

  /** Resolves on the next task completion. */
  changed(): Promise<void> {
    return new Promise((resolve) => this.listeners.push(resolve));
  }

  async waitBelow(n: number): Promise<void> {
    while (this.size >= n) await this.changed();
  }

  async idle(): Promise<void> {
    await this.waitBelow(1);
  }
}
