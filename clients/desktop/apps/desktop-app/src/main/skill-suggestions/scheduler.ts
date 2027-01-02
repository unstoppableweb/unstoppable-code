import { logMainProcessWarn } from '../lib/main-process-logging';
import { TimeSlicer } from '@canopy/core-runtime/node/catalog/skill-suggestions/time-slicer';

export const SKILL_SUGGESTION_IDLE_DEBOUNCE_MS = 5 * 60_000;

export interface SchedulerRunContext {
  slicer: TimeSlicer;
  isCancelled: () => boolean;
  cancel: () => void;
}

export interface SkillSuggestionSchedulerDeps {
  isScanEnabled: () => boolean;
  chatsWork: () => Promise<boolean>;
  subscribeActivity: (listener: () => void) => () => void;
  runPass: (context: SchedulerRunContext) => Promise<void>;
  debounceMs?: number;
  setTimer?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export class SkillSuggestionScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: (() => void) | null = null;
  private inFlight: { cancelled: boolean } | null = null;
  private started = false;
  private checking = false;

  constructor(private readonly deps: SkillSuggestionSchedulerDeps) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.deps.subscribeActivity(() => this.handleActivity());
  }

  stop(): void {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.clearDebounce();
    this.cancelInFlight();
  }

  cancelInFlight(): void {
    if (this.inFlight) this.inFlight.cancelled = true;
  }

  private clearDebounce(): void {
    if (this.timer !== null) {
      (this.deps.clearTimer ?? clearTimeout)(this.timer);
      this.timer = null;
    }
  }

  handleActivity(): void {
    if (!this.started) return;
    if (this.inFlight) {
      void this.stopForChat(this.inFlight);
      return;
    }
    this.clearDebounce();
    this.arm();
  }

  private async stopForChat(scan: { cancelled: boolean }): Promise<void> {
    if (this.checking || scan.cancelled) return;
    this.checking = true;
    try {
      if (await this.deps.chatsWork()) scan.cancelled = true;
    } finally {
      this.checking = false;
    }
  }

  arm(): void {
    if (!this.started || this.timer !== null || this.inFlight) return;
    if (!this.deps.isScanEnabled()) return;
    this.timer = (this.deps.setTimer ?? setTimeout)(() => {
      this.timer = null;
      void this.runNow();
    }, this.deps.debounceMs ?? SKILL_SUGGESTION_IDLE_DEBOUNCE_MS);
    if (typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref();
    }
  }

  async runNow(): Promise<void> {
    if (!this.started || this.inFlight) return;
    if (!this.deps.isScanEnabled()) return;
    const token = { cancelled: false };
    this.inFlight = token;
    const isCancelled = (): boolean =>
      token.cancelled || !this.deps.isScanEnabled();
    try {
      await this.deps.runPass({
        slicer: new TimeSlicer({ shouldStop: isCancelled }),
        isCancelled,
        cancel: () => {
          token.cancelled = true;
        },
      });
    } catch (error) {
      logMainProcessWarn('[skill-suggestions] scan pass failed', error);
    } finally {
      if (this.inFlight === token) {
        this.inFlight = null;
        if (token.cancelled) this.arm();
      }
    }
  }
}
