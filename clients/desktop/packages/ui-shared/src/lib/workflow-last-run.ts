import type { StatusGlyphState } from './status-glyph';

export type WorkflowLastRunState =
  | 'success'
  | 'failure'
  | 'running'
  | 'skipped'
  | 'canceled';

export interface WorkflowLastRun {
  readonly state: WorkflowLastRunState;
  readonly at?: number;
  readonly errorMessage?: string;
}

export const WORKFLOW_LAST_RUN_LABELS: Readonly<
  Record<WorkflowLastRunState, string>
> = {
  success: 'Succeeded',
  failure: 'Failed',
  running: 'Running',
  skipped: 'Skipped',
  canceled: 'Canceled',
};

export const WORKFLOW_LAST_RUN_GLYPHS: Readonly<
  Record<WorkflowLastRunState, StatusGlyphState>
> = {
  success: 'done',
  failure: 'failed',
  running: 'running',
  skipped: 'cancelled',
  canceled: 'cancelled',
};

export const WORKFLOW_NOT_RUN_YET = 'Not run yet';
