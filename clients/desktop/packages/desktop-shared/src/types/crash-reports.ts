export interface PendingCrashReport {
  readonly id: string;
  readonly crashedAt: string;
}

export interface PendingCrashReports {
  readonly crashes: readonly PendingCrashReport[];
}

export type CrashReportChoice = 'send' | 'decline';

export type CrashReportDecideFailureReason =
  | 'local-only-build'
  | 'in-progress'
  | 'not-found'
  | 'not-attached'
  | 'too-large'
  | 'failed';

export type CrashReportDecideResult =
  | {
      readonly ok: true;
      readonly referenceId: string | null;
      readonly sent: number;
      readonly tooLarge: number;
      readonly remaining: number;
    }
  | {
      readonly ok: false;
      readonly reason: CrashReportDecideFailureReason;
      readonly message: string;
    };
