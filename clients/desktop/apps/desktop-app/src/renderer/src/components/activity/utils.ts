import type {
  ExecutionSummary,
  JobResult,
  PipelineAdvisorHealthStatus,
} from '@canopy/execution-engine/types/pipeline';
import {
  runStatusGlyphState,
  statusBadgeTone,
  type BadgeTone,
  type StatusGlyphState,
} from '@canopy/ui-shared/lib';

type PipelineExecutionStatus = ExecutionSummary['status'];

export {
  getBackgroundProcessStatusClassName as getStatusClassName,
  isTerminalBackgroundProcessStatus as isTerminalStatus,
} from '@canopy/ui-shared/lib';

export function isPipelineExecutionActiveStatus(
  status: PipelineExecutionStatus,
): boolean {
  return status === 'pending' || status === 'running' || status === 'paused';
}

export interface PipelineStatusBadge {
  readonly tone: BadgeTone;
  readonly muted: boolean;
}

export function pipelineStatusBadge(
  status: PipelineExecutionStatus | JobResult['status'],
): PipelineStatusBadge {
  switch (status) {
    case 'running':
    case 'restarting':
      return { tone: statusBadgeTone('active'), muted: false };
    case 'success':
      return { tone: statusBadgeTone('success'), muted: false };
    case 'failure':
      return { tone: statusBadgeTone('failed'), muted: false };
    case 'cancelled':
    case 'paused':
      return { tone: statusBadgeTone('paused'), muted: false };
    default:
      return { tone: statusBadgeTone('paused'), muted: true };
  }
}

export function pipelineStatusGlyphState(
  status: PipelineExecutionStatus | JobResult['status'],
): StatusGlyphState {
  return runStatusGlyphState(status) ?? 'queued';
}

export function advisorHealthBadgeTone(
  status: PipelineAdvisorHealthStatus,
): BadgeTone {
  switch (status) {
    case 'healthy':
    case 'complete':
      return 'success';
    case 'watch':
      return 'info';
    case 'degraded':
      return 'warning';
    case 'blocked':
      return 'danger';
    case 'unknown':
    default:
      return 'neutral';
  }
}
