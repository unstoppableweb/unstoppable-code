/**
 * The pure parts of the inline work card (CAN-8874): which status the card
 * shows and how its Open reaches the work. `WorkStartToolCard` reads the
 * live signals and renders.
 */
import type { AgentArtifactNavigationRequest } from '@canopy/desktop-shared/types';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type {
  WorkCardStatus,
  WorkStart,
} from '@canopy/ui-shared/components/bots';

/** A workflow run's card status from its row state; null when unknown. */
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

/** Positive live signals this renderer's stores have for a Task. */
export interface TaskSignals {
  readonly needsYou: boolean;
  readonly working: boolean;
  readonly background: boolean;
}

/** A Task's turn state from main's session registry (`workEntries.list`). */
export interface WorkEntryState {
  /** A turn runs, or a message waits for one. */
  readonly active: boolean;
  /** No turn runs and the Task has had one: the agent replied. */
  readonly replied: boolean;
  readonly unread: boolean;
}

/**
 * A Task's card status: Needs you, then Working, then Waiting (a background
 * job and no turn), then Replied. Null when nothing live is known, so the
 * card keeps the receipt's Started or Queued. Done and Failed never apply:
 * a Task has no terminal state, and a later turn makes it Working again.
 */
export function taskCardStatus(
  signals: TaskSignals,
  entry: WorkEntryState | null,
  resultPosted = false,
): WorkCardStatus | null {
  if (signals.needsYou) return 'needs-you';
  if (entry?.active === true || signals.working) return 'working';
  if (signals.background) return 'waiting';
  // A result posted into the card's chat (CAN-8875) means the Task replied,
  // also where no Work Entry is served (a code project's Task).
  if (entry?.replied === true || resultPosted) return 'replied';
  return null;
}

/** Working and Waiting poll fast; every other status polls slowly. */
export function pollsFast(status: WorkCardStatus): boolean {
  return status === 'working' || status === 'waiting';
}

/**
 * How Open reaches the work, or null where the card has no Open: a Bot's
 * own Task posts its result into that Bot's chat (CAN-8875), so its card
 * shows only the status (CAN-8878), and a Cowork Task needs the chat the
 * receipt named.
 */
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
