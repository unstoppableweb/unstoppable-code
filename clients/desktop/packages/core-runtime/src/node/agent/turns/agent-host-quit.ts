import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';

import type { OperationServicePort } from '../../operations/service';
import type { ChatTurnRunRef } from './core-chat-turn-runs';

/** The ledger's cancel reason for a quit (ADR 5); the stored resume reason stays app_shutdown. */
export const AGENT_HOST_QUIT_REASON = 'desktop_quit';

/**
 * How long a quit waits for the owner to record its interrupted turns before
 * it stops them anyway. Inside the app's quit budget.
 */
export const AGENT_HOST_QUIT_RECORD_DEADLINE_MS = 3_000;

export interface InterruptedChatTurn {
  readonly scope: WorkerAgentTurnScope;
  /** The turn's user message id, which Resume's accepted-prompt guard needs. */
  readonly interruptedUserMessageId: string;
}

/** Where a quit records its interrupted turns; the owner channel in the daemon. */
export interface InterruptedChatRecorder {
  record(turns: readonly InterruptedChatTurn[]): Promise<void>;
}

export type AgentHostQuitRecord = 'recorded' | 'failed' | 'timed_out';

export interface AgentHostQuitResult {
  readonly interrupted: readonly InterruptedChatTurn[];
  readonly record: AgentHostQuitRecord;
}

function turnKey(turn: InterruptedChatTurn): string {
  const { scope } = turn;
  return [
    scope.workspaceId,
    scope.worktreeId,
    scope.chatId,
    turn.interruptedUserMessageId,
  ].join('\u0000');
}

/**
 * The quit order (CAN-6995 S8a): no new turn starts; every running
 * turn is recorded as interrupted with its user message id, within a deadline;
 * only then does any run stop. A recorded quit cancels each run as desktop_quit.
 * A record that fails or misses the deadline still stops every run, through
 * `abandon`, which leaves each turn's durable running marker in place, so the
 * next start's reconciliation records it.
 */
export async function quitAgentHost(options: {
  runs: { closeAdmission(): Promise<readonly ChatTurnRunRef[]> };
  operations: Pick<OperationServicePort, 'cancel'>;
  recorder: InterruptedChatRecorder;
  /** Stops a run without settling its chat turn, as a crash would. */
  abandon: (ref: ChatTurnRunRef) => Promise<void>;
  requestedBy: string;
  deadlineMs?: number;
  onError?: (error: unknown, context: string) => void;
}): Promise<AgentHostQuitResult> {
  const live = await options.runs.closeAdmission();
  const byTurn = new Map<string, InterruptedChatTurn>();
  for (const ref of live) {
    const turn = { scope: ref.scope, interruptedUserMessageId: ref.turnId };
    byTurn.set(turnKey(turn), turn);
  }
  const interrupted = Array.from(byTurn.values());
  const record =
    interrupted.length === 0
      ? 'recorded'
      : await recordWithin(
          options.recorder.record(interrupted),
          options.deadlineMs ?? AGENT_HOST_QUIT_RECORD_DEADLINE_MS,
          options.onError,
        );
  const stop =
    record === 'recorded'
      ? (ref: ChatTurnRunRef): Promise<unknown> =>
          options.operations.cancel(ref.operationId, {
            reason: AGENT_HOST_QUIT_REASON,
            requestedBy: options.requestedBy,
          })
      : options.abandon;
  await Promise.all(
    live.map((ref) =>
      stop(ref).catch((error: unknown) => {
        options.onError?.(error, 'agent host quit stop');
      }),
    ),
  );
  return { interrupted, record };
}

async function recordWithin(
  recording: Promise<void>,
  deadlineMs: number,
  onError: ((error: unknown, context: string) => void) | undefined,
): Promise<AgentHostQuitRecord> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      recording.then(
        (): AgentHostQuitRecord => 'recorded',
        (error: unknown): AgentHostQuitRecord => {
          onError?.(error, 'agent host quit record');
          return 'failed';
        },
      ),
      new Promise<AgentHostQuitRecord>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), deadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
