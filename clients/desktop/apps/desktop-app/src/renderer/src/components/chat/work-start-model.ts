import type { AgentArtifactNavigationRequest } from '@canopy/desktop-shared/types';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type {
  WorkCardStatus,
  WorkStart,
} from '@canopy/ui-shared/components/bots';

export function runCardStatus(
  status: ExecutionState['status'] | undefined,
): WorkCardStatus | null {
  switch (status) {
    case 'pending':
    case 'running':
      return 'working';
    case 'paused':
      return 'needs-you';
    case 'success':
      return 'done';
    case 'failure':
    case 'cancelled':
      return 'failed';
    default:
      return null;
  }
}

export interface TaskSignals {
  readonly needsYou: boolean;
  readonly working: boolean;
  readonly background: boolean;
}

export interface WorkEntryState {
  readonly active: boolean;
  readonly replied: boolean;
  readonly stopped?: boolean;
  readonly unread: boolean;
}

export function taskCardStatus(
  signals: TaskSignals,
  entry: WorkEntryState | null,
  resultPosted = false,
  held = false,
): WorkCardStatus | null {
  if (signals.needsYou) return 'needs-you';
  if (entry?.active === true || signals.working) return 'working';
  if (held) return 'held';
  if (signals.background) return 'waiting';
  if (entry?.stopped === true) return 'stopped';
  if (entry?.replied === true || resultPosted) return 'replied';
  return null;
}

export function pollsFast(status: WorkCardStatus): boolean {
  return status === 'working' || status === 'waiting' || status === 'held';
}

export type WorkOpenRoute = {
  readonly kind: 'artifact';
  readonly target: Extract<
    AgentArtifactNavigationRequest,
    { kind: 'pipeline_execution' | 'worktree_chat' }
  >;
};

export function workOpenRoute(
  work: WorkStart,
  options: { readonly cowork: boolean },
): WorkOpenRoute | null {
  if (work.kind === 'workflow-run') {
    return work.executionId !== null &&
      work.projectId !== null &&
      work.taskId !== null
      ? {
          kind: 'artifact',
          target: {
            kind: 'pipeline_execution',
            executionId: work.executionId,
            projectId: work.projectId,
            worktreeId: work.taskId,
          },
        }
      : null;
  }
  if (work.taskId === null) return null;
  if (work.botId !== null) return null;
  if (work.projectId === null) return null;
  if (work.chatId === null && options.cowork) return null;
  return {
    kind: 'artifact',
    target: {
      kind: 'worktree_chat',
      projectId: work.projectId,
      worktreeId: work.taskId,
      ...(work.chatId !== null ? { chatId: work.chatId } : {}),
    },
  };
}
