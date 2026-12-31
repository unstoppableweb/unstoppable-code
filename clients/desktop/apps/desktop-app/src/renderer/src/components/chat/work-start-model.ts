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
  /**
   * No turn runs and the latest one was stopped, not finished (CAN-10389):
   * the chat's recorded turn end says cancelled.
   */
  readonly stopped?: boolean;
  readonly unread: boolean;
}

/**
 * A Task's card status: Needs you, then Working, then held for a free slot
 * (CAN-10389), then Waiting (a background job and no turn), then Stopped
 * (the latest turn was stopped), then Replied. Null when nothing live is
 * known, so the card keeps the receipt's Started or Queued. Done and Failed
 * never apply: a Task has no terminal state, and a later turn makes it
 * Working again.
 */
export function taskCardStatus(
  signals: TaskSignals,
  entry: WorkEntryState | null,
  resultPosted = false,
  held = false,
): WorkCardStatus | null {
  if (signals.needsYou) return 'needs-you';
  // A live turn is the truth: a held read can be a moment behind it.
  if (entry?.active === true || signals.working) return 'working';
  // A held task has never run: its first message waits for a free slot.
  if (held) return 'held';
  if (signals.background) return 'waiting';
  // The latest turn's own end beats an earlier turn's posted result.
  if (entry?.stopped === true) return 'stopped';
  // A result posted into the card's chat (CAN-8875) means the Task replied,
  // also where no Work Entry is served (a code project's Task).
  if (entry?.replied === true || resultPosted) return 'replied';
  return null;
}

/**
 * Working, Waiting and held poll fast (a held task starts by itself);
 * every other status polls slowly.
 */
export function pollsFast(status: WorkCardStatus): boolean {
  return status === 'working' || status === 'waiting' || status === 'held';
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
