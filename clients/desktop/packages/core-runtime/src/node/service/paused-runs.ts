import {
  WORKER_PIPELINE_LIST_LIMIT_MAX,
  type WorkerPipelineExecutionListResult,
} from '@canopy/protocol/canopy-core';
import { printableRunName } from './runs';

export const SERVICE_PAUSED_RUNS_PAGE = WORKER_PIPELINE_LIST_LIMIT_MAX;

export interface ServicePausedRunsTarget {
  readonly daemonEpoch: string;
}

export interface ServicePausedRun {
  readonly executionId: string;
  readonly pipelineId: string;
  readonly name: string;
  readonly startedAt: string;
}

export type ServicePausedRuns =
  | {
      readonly kind: 'read';
      readonly runs: readonly ServicePausedRun[];
      readonly more: boolean;
    }
  | {
      readonly kind: 'unread';
      readonly reason: 'not_service' | 'unreadable' | 'changed';
    };

export function pausedScheduledRuns(
  page: WorkerPipelineExecutionListResult,
): ServicePausedRuns {
  const runs: ServicePausedRun[] = [];
  for (const { execution, detail } of page.executions) {
    if (execution.status !== 'paused') continue;
    if (detail?.initiation.source !== 'automation') continue;
    runs.push({
      executionId: execution.executionId,
      pipelineId: execution.pipelineId,
      name: printableRunName(execution.name),
      startedAt: execution.startedAt,
    });
  }
  return { kind: 'read', runs, more: page.nextCursor !== null };
}
