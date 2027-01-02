export const READ_NAVIGATION_WAIT_MS = 2_000;

export type NavigationWaitEnd = 'ready' | 'timeout' | 'interrupted';

export class MainFrameNavigationGate {
  private phase: 'idle' | 'navigating' | 'committed' = 'idle';

  private readonly waiters = new Set<() => void>();

  public get inFlight(): boolean {
    return this.phase !== 'idle';
  }

  public started(): void {
    this.phase = 'navigating';
  }

  public committed(): void {
    if (this.phase === 'navigating') this.phase = 'committed';
  }

  public domContentLoaded(): void {
    if (this.phase === 'committed') this.settle();
  }

  public stopped(): void {
    this.settle();
  }

  public wait(options: {
    timeoutMs: number;
    signal?: AbortSignal;
    interrupt?: (end: () => void) => () => void;
  }): Promise<NavigationWaitEnd> {
    if (!this.inFlight) return Promise.resolve('ready');
    if (options.signal?.aborted) return Promise.resolve('interrupted');
    return new Promise((resolve) => {
      const cleanups: Array<() => void> = [];
      let ended = false;
      const end = (how: NavigationWaitEnd): void => {
        if (ended) return;
        ended = true;
        for (const cleanup of cleanups) cleanup();
        resolve(how);
      };
      const ready = (): void => end('ready');
      this.waiters.add(ready);
      cleanups.push(() => this.waiters.delete(ready));
      const timer = setTimeout(() => end('timeout'), options.timeoutMs);
      cleanups.push(() => clearTimeout(timer));
      const signal = options.signal;
      if (signal) {
        const abort = (): void => end('interrupted');
        signal.addEventListener('abort', abort, { once: true });
        cleanups.push(() => signal.removeEventListener('abort', abort));
      }
      if (options.interrupt) {
        const remove = options.interrupt(() => end('interrupted'));
        if (ended) remove();
        else cleanups.push(remove);
      }
    });
  }

  private settle(): void {
    this.phase = 'idle';
    for (const waiter of Array.from(this.waiters)) waiter();
  }
}
