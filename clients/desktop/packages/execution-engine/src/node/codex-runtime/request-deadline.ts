export class RequestDeadline {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private remainingMs: number;
  private armedAt = 0;
  private state: 'idle' | 'running' | 'suspended' | 'done' = 'idle';

  constructor(
    timeoutMs: number,
    private readonly onExpire: () => void,
    private readonly now: () => number = Date.now,
  ) {
    this.remainingMs = timeoutMs;
  }

  start(suspended: boolean): void {
    if (this.state !== 'idle') return;
    if (suspended) {
      this.state = 'suspended';
      return;
    }
    this.arm();
  }

  suspend(): void {
    if (this.state !== 'running') return;
    this.clearTimer();
    this.remainingMs = Math.max(
      0,
      this.remainingMs - Math.max(0, this.now() - this.armedAt),
    );
    this.state = 'suspended';
  }

  resume(): void {
    if (this.state !== 'suspended') return;
    this.arm();
  }

  cancel(): void {
    this.clearTimer();
    this.state = 'done';
  }

  isSuspended(): boolean {
    return this.state === 'suspended';
  }

  private arm(): void {
    this.state = 'running';
    this.armedAt = this.now();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.state !== 'running') return;
      this.state = 'done';
      this.onExpire();
    }, this.remainingMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
