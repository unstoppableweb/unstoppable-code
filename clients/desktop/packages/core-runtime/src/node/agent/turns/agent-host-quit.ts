import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';

import type { OperationServicePort } from '../../operations/service';
import type { ChatTurnRunRef } from './core-chat-turn-runs';

export const AGENT_HOST_QUIT_REASON = 'desktop_quit';

export const AGENT_HOST_QUIT_RECORD_DEADLINE_MS = 3_000;

export interface InterruptedChatTurn {
  readonly scope: WorkerAgentTurnScope;
  readonly interruptedUserMessageId: string;
}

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

export async function quitAgentHost(options: {
  runs: { closeAdmission(): Promise<readonly ChatTurnRunRef[]> };
  operations: Pick<OperationServicePort, 'cancel'>;
  attached?: readonly InterruptedChatTurn[];
  recorder: InterruptedChatRecorder;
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
  for (const turn of options.attached ?? []) byTurn.set(turnKey(turn), turn);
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
