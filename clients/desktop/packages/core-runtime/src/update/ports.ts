export type DesktopReleaseFlavor = 'stable' | 'rc' | 'internal';

export type DesktopUpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'not-available'
  | 'error';

export interface DesktopUpdateSnapshot {
  readonly phase: DesktopUpdatePhase;
  readonly currentVersion: string;
  readonly displayVersion: string;
  readonly availableVersion: string | null;
  readonly availableDisplayVersion: string | null;
  readonly progressPercent: number | null;
  readonly message: string | null;
  readonly restartPending: boolean;
  readonly targeted: boolean;
}

export type DesktopUpdateSupport =
  | { readonly supported: true }
  | {
      readonly supported: false;
      readonly reason: string;
      readonly message: string;
      readonly manualInstructions?: string;
    };

export type DesktopUpdateBlockers = {
  readonly activeChatWork: boolean;
  readonly windowBusy: boolean;
};

export interface CoreUpdateHost {
  readonly releaseFlavor: DesktopReleaseFlavor;
  support(): DesktopUpdateSupport;
  snapshot(): DesktopUpdateSnapshot;
  blockers(): DesktopUpdateBlockers;
  subscribe(listener: () => void): () => void;
  check(): Promise<void>;
  startDownload(): Promise<void>;
  installNow(): Promise<void>;
  scheduleRestart(): void;
  cancelScheduledRestart(): void;
  recordAttempt?(attempt: DesktopUpdateAttempt | null): void;
  lastFailedAttempt?(): DesktopFailedUpdateAttempt | null;
}

export type DesktopUpdateAttempt = {
  readonly targetVersion: string;
  readonly requestedBy: string | null;
};

export type DesktopFailedUpdateAttempt = DesktopUpdateAttempt & {
  readonly at: string;
};
