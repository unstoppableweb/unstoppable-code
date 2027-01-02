import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import type { CanopyCapabilities } from '@canopy/app-core';
import { isFeatureSurfaceAvailable } from '@canopy/app-core/gating';
import type { StatusGlyphState } from '@canopy/ui-shared/lib';
import {
  WORKFLOW_KIND_LABELS,
  type WorkflowKind,
} from '@canopy/ui-shared/lib/workflow-labels';
import type {
  PipelineRunStatus,
  PipelineRunSummary,
} from '../code/activity/pipeline/PipelineRunRows';
import { formatRunDuration } from './workflow-time';

export type WorkflowRunKind = WorkflowKind;

export const NO_PROJECT_LABEL = 'No project';

export type WorkflowRunLocation = 'local' | 'cloud';

export const WORKFLOW_RUN_LOCATION_LABELS: Readonly<
  Record<WorkflowRunLocation, string>
> = {
  local: 'This computer',
  cloud: 'Cloud',
};

export const WORKFLOW_RUN_KINDS: readonly WorkflowRunKind[] = [
  'automation',
  'pipeline',
  'watcher',
];

export const WORKFLOW_RUN_KIND_LABELS: Readonly<
  Record<WorkflowRunKind, string>
> = WORKFLOW_KIND_LABELS;

export type WorkflowAutomationRunStatus =
  | 'running'
  | 'success'
  | 'failure'
  | 'skipped'
  | 'canceled'
  | 'missed';

export type WorkflowWatcherState =
  | 'watching'
  | 'firing'
  | 'fired'
  | 'delivery-failed';

export type WorkflowRunStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'watching'
  | 'success'
  | 'failure'
  | 'skipped'
  | 'canceled'
  | 'missed'
  | 'fired'
  | 'delivery-failed';

export const WORKFLOW_RUN_STATUSES: readonly WorkflowRunStatus[] = [
  'running',
  'waiting',
  'watching',
  'queued',
  'success',
  'failure',
  'skipped',
  'canceled',
  'missed',
  'fired',
  'delivery-failed',
];

export const WORKFLOW_RUN_STATUS_LABELS: Readonly<
  Record<WorkflowRunStatus, string>
> = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting for you',
  watching: 'Watching',
  success: 'Succeeded',
  failure: 'Failed',
  skipped: 'Skipped',
  canceled: 'Canceled',
  missed: 'Missed',
  fired: 'Fired',
  'delivery-failed': 'Delivery failed',
};

export type WorkflowRunStarter =
  | 'schedule'
  | 'catch-up'
  | 'run-now'
  | 'automation'
  | 'manual'
  | 'plan-approved'
  | 'task-ready'
  | 'workflow'
  | 'app-advisor'
  | 'remote-control'
  | 'chat'
  | 'hook'
  | 'webhook';

export const WORKFLOW_RUN_STARTERS: readonly WorkflowRunStarter[] = [
  'schedule',
  'catch-up',
  'run-now',
  'automation',
  'manual',
  'plan-approved',
  'task-ready',
  'workflow',
  'app-advisor',
  'remote-control',
  'chat',
  'hook',
  'webhook',
];

export const WORKFLOW_RUN_STARTER_LABELS: Readonly<
  Record<WorkflowRunStarter, string>
> = {
  schedule: 'Schedule',
  'catch-up': 'Catch-up',
  'run-now': 'Run now',
  automation: 'Scheduled workflow',
  manual: 'Manual',
  'plan-approved': 'Plan approved',
  'task-ready': 'Task ready',
  workflow: 'Workflow',
  'app-advisor': ORCHESTRATOR_LABEL,
  'remote-control': 'Remote control',
  chat: 'Chat',
  hook: 'Hook',
  webhook: 'Webhook',
};

export function workflowRunStarterLabel(
  starter: WorkflowRunStarter,
  botsOn: boolean,
): string {
  return starter === 'app-advisor' && botsOn
    ? 'Bot'
    : WORKFLOW_RUN_STARTER_LABELS[starter];
}

export type WorkflowRunAction =
  | 'respond'
  | 'cancel'
  | 'edit-limit'
  | 'review-bot-mode'
  | 'retry'
  | 'rerun'
  | 'open-library'
  | 'open-workflow'
  | 'go-to-chat'
  | 'inspect'
  | 'hide';

export const WORKFLOW_RUN_ACTION_LABELS: Readonly<
  Record<WorkflowRunAction, string>
> = {
  respond: 'Respond',
  cancel: 'Cancel',
  'edit-limit': 'Edit limit',
  'review-bot-mode': 'Review Bot mode',
  retry: 'Try again',
  rerun: 'Rerun',
  'open-library': 'Open in Library',
  'open-workflow': 'Open workflow',
  'go-to-chat': 'Go to chat',
  inspect: 'Inspect',
  hide: 'Dismiss',
};

const PRIMARY_RUN_ACTIONS: readonly WorkflowRunAction[] = [
  'respond',
  'cancel',
  'edit-limit',
  'review-bot-mode',
  'retry',
];

export type WorkflowRunResult =
  | { readonly available: true }
  | { readonly available: false; readonly reason?: string };

interface WorkflowRunRowBase {
  readonly key: string;
  readonly name: string;
  readonly status: WorkflowRunStatus;
  readonly starter?: WorkflowRunStarter;
  readonly location?: WorkflowRunLocation;
  readonly where?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly detail?: string;
  readonly attention?: {
    readonly kind: 'bot-mode';
    readonly botId: string | null;
    readonly needsApproval: boolean;
  };
  readonly output?: string;
  readonly actions: readonly WorkflowRunAction[];
  readonly libraryRowKey?: string;
  readonly result: WorkflowRunResult;
}

export interface WorkflowAutomationRunRow extends WorkflowRunRowBase {
  readonly kind: 'automation';
  readonly runId: string;
  readonly activityId: string;
  readonly linkedExecutionId?: string;
  readonly cancellable: boolean;
}

export interface WorkflowPipelineRunRow extends WorkflowRunRowBase {
  readonly kind: 'pipeline';
  readonly summary: PipelineRunSummary;
}

export interface WorkflowWatcherRunRow extends WorkflowRunRowBase {
  readonly kind: 'watcher';
  readonly watcherId: string;
  readonly state: WorkflowWatcherState;
  readonly subscriberLabel?: string;
}

export type WorkflowRunRow =
  | WorkflowAutomationRunRow
  | WorkflowPipelineRunRow
  | WorkflowWatcherRunRow;

export function workflowRunStatusFromPipeline(
  status: PipelineRunStatus,
): WorkflowRunStatus {
  switch (status) {
    case 'pending':
      return 'queued';
    case 'running':
      return 'running';
    case 'paused':
      return 'waiting';
    case 'success':
      return 'success';
    case 'failure':
      return 'failure';
    case 'cancelled':
      return 'canceled';
  }
}

export function normalizeAutomationRunStatus(
  status: string,
): WorkflowAutomationRunStatus {
  switch (status) {
    case 'running':
    case 'pending':
    case 'queued':
      return 'running';
    case 'success':
    case 'succeeded':
    case 'completed':
      return 'success';
    case 'skipped':
      return 'skipped';
    case 'cancelled':
    case 'canceled':
      return 'canceled';
    case 'missed':
      return 'missed';
    default:
      return 'failure';
  }
}

export function workflowRunStatusFromWatcher(
  state: WorkflowWatcherState,
): WorkflowRunStatus {
  switch (state) {
    case 'watching':
      return 'watching';
    case 'firing':
      return 'running';
    case 'fired':
      return 'fired';
    case 'delivery-failed':
      return 'delivery-failed';
  }
}

export function workflowRunStatusLabel(
  status: WorkflowRunStatus,
  attention?: WorkflowRunRow['attention'],
): string {
  if (attention?.kind !== 'bot-mode') return WORKFLOW_RUN_STATUS_LABELS[status];
  return attention.needsApproval
    ? 'Needs your approval'
    : 'Stopped by Bot mode';
}

export function isActiveWorkflowRunStatus(status: WorkflowRunStatus): boolean {
  return (
    status === 'queued' ||
    status === 'running' ||
    status === 'waiting' ||
    status === 'watching'
  );
}

export function workflowRunStatusGlyphState(
  status: WorkflowRunStatus,
): StatusGlyphState {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'running':
    case 'watching':
      return 'running';
    case 'waiting':
      return 'needs-you';
    case 'success':
    case 'fired':
      return 'done';
    case 'failure':
    case 'delivery-failed':
      return 'failed';
    case 'missed':
    case 'skipped':
    case 'canceled':
      return 'cancelled';
  }
}

export function workflowRunDurationLabel(row: WorkflowRunRow): string {
  switch (row.status) {
    case 'queued':
      return 'queued';
    case 'running':
      return 'running';
    case 'watching':
      return 'watching';
    case 'skipped':
      return 'skipped';
    case 'missed':
      return 'missed';
    case 'fired':
      return 'fired';
    case 'delivery-failed':
      return 'not delivered';
    case 'waiting':
    case 'success':
    case 'failure':
    case 'canceled':
      break;
  }
  if (row.startedAt !== undefined && row.endedAt !== undefined) {
    const label = formatRunDuration(row.endedAt - row.startedAt);
    if (label) return label;
  }
  if (row.status === 'canceled') return 'canceled';
  if (row.status === 'waiting') return 'waiting';
  return '';
}

export function workflowRunWhereLabel(row: WorkflowRunRow): string {
  return [
    row.location === undefined
      ? undefined
      : WORKFLOW_RUN_LOCATION_LABELS[row.location],
    row.where,
  ]
    .filter((part): part is string => part !== undefined && part !== '')
    .join(' · ');
}

export function primaryWorkflowRunAction(
  actions: readonly WorkflowRunAction[],
): WorkflowRunAction | undefined {
  return PRIMARY_RUN_ACTIONS.find((action) => actions.includes(action));
}

export function menuWorkflowRunActions(
  actions: readonly WorkflowRunAction[],
): readonly WorkflowRunAction[] {
  const primary = primaryWorkflowRunAction(actions);
  const order: readonly WorkflowRunAction[] = [
    'inspect',
    'open-workflow',
    'open-library',
    'edit-limit',
    'review-bot-mode',
    'rerun',
    'retry',
    'respond',
    'go-to-chat',
    'hide',
    'cancel',
  ];
  return order.filter(
    (action) => action !== primary && actions.includes(action),
  );
}

export function sortWorkflowRunRows(
  rows: readonly WorkflowRunRow[],
): readonly WorkflowRunRow[] {
  return [...rows].sort((a, b) => {
    const activeA = isActiveWorkflowRunStatus(a.status);
    const activeB = isActiveWorkflowRunStatus(b.status);
    if (activeA !== activeB) return activeA ? -1 : 1;
    const startedA = a.startedAt ?? Number.NEGATIVE_INFINITY;
    const startedB = b.startedAt ?? Number.NEGATIVE_INFINITY;
    if (startedA !== startedB) return startedB - startedA;
    return a.key.localeCompare(b.key);
  });
}

export function countActiveWorkflowRuns(
  rows: readonly WorkflowRunRow[],
): number {
  return rows.filter((row) => isActiveWorkflowRunStatus(row.status)).length;
}

export function availableWorkflowRunKinds(
  capabilities: CanopyCapabilities,
): readonly WorkflowRunKind[] {
  return WORKFLOW_RUN_KINDS.filter((kind) => {
    if (kind === 'automation') {
      return isFeatureSurfaceAvailable(capabilities, 'workflow-automations');
    }
    if (kind === 'watcher') {
      return isFeatureSurfaceAvailable(capabilities, 'workflow-watchers');
    }
    return true;
  });
}
