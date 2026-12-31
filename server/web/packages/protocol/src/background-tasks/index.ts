export type BackgroundTaskKind = 'agent' | 'bash' | 'task' | 'workflow';

export type BackgroundTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface BackgroundTask {
  readonly id: string;
  readonly kind: BackgroundTaskKind;
  readonly status: BackgroundTaskStatus;
  readonly title: string;
  readonly ownerToolUseId: string | null;
  readonly parentTaskId: string | null;
  readonly startedAt: number | null;
  readonly settledAt: number | null;
  readonly updatedAt: number;
  readonly lastDescription: string | null;
  readonly summary: string | null;
  readonly outputLines: readonly string[];
  readonly canStop: boolean;
}
