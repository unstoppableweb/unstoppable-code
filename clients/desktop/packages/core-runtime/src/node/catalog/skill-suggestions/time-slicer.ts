import { performance } from 'node:perf_hooks';

export const SKILL_SUGGESTION_SLICE_BUDGET_MS = 8;

export interface TimeSlicerOptions {
  budgetMs?: number;
  now?: () => number;
  yieldToEventLoop?: () => Promise<void>;
  shouldStop?: () => boolean;
}

function setImmediateYield(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export class TimeSlicer {
  private sliceStartedAt: number;
  private readonly budgetMs: number;
  private readonly now: () => number;
  private readonly yieldToEventLoop: () => Promise<void>;
  private readonly shouldStop: () => boolean;
  longestSliceMs = 0;
  yields = 0;

  constructor(options: TimeSlicerOptions = {}) {
    this.budgetMs = options.budgetMs ?? SKILL_SUGGESTION_SLICE_BUDGET_MS;
    this.now = options.now ?? ((): number => performance.now());
    this.yieldToEventLoop = options.yieldToEventLoop ?? setImmediateYield;
    this.shouldStop = options.shouldStop ?? ((): boolean => false);
    this.sliceStartedAt = this.now();
  }

  get stopped(): boolean {
    return this.shouldStop();
  }

  async tick(): Promise<boolean> {
    if (this.shouldStop()) return false;
    const elapsed = this.now() - this.sliceStartedAt;
    if (elapsed < this.budgetMs) return true;
    this.longestSliceMs = Math.max(this.longestSliceMs, elapsed);
    this.yields += 1;
    await this.yieldToEventLoop();
    this.sliceStartedAt = this.now();
    return !this.shouldStop();
  }
}
