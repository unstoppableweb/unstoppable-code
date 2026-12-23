import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type {
  ChatTurnRunRef,
  CoreChatTurnRuns,
} from '@canopy/core-runtime/node/agent/turns';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import type {
  DaemonChatTurnAttemptStopOutcome,
  DaemonChatTurnAttempts,
} from './chat-turn-launch';

/*
 * CAN-10760 R8: the user's exact-turn Stop (`core.chat.turn.cancel` `turnId`
 * arm) of a turn the daemon runs itself, so no client needs the agent host
 * owner's `worker.agent.execute` grant or Electron main's in-process Stop.
 *
 * Two kinds of daemon runs answer a Stop here:
 *
 * - A run the host's turn runs began (`CoreChatTurnRuns.begin`): its live
 *   ref is stopped by a keyed `worker.agent.turn.control{stop}` child of the
 *   run, for that user message only (never a newer turn).
 * - A launch attempt of the turn's message (`core.chat.turn.launch`, D5c):
 *   stopped exactly as a queue cancel stops it (`stopQueued`, OQ-1), which
 *   tombstones an admitted or claimed attempt with the `cancelled` end, and
 *   stops an accepted run at its provider through the composed provider stop
 *   port (L2-1'). One this process does not hold refuses `provider_stop`;
 *   it is never answered as stopped. A message already queued behind
 *   another turn when the Stop began is left to its queue cancel (`queued`);
 *   one its launch parks there under the Stop is stopped with its row.
 *
 * Neither stops a turn Electron main runs in process: main keeps that Stop,
 * and a turn the daemon cannot find here keeps today's typed refusal.
 */

/** The turn runs control a Stop of a begun run needs. */
export type DaemonTurnCancelControl = Pick<CoreChatTurnRuns, 'control'>;

/** What stopping a begun run answered. */
export type DaemonTurnRunStop = 'stop_requested' | 'turn_not_active';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A Stop that may not have reached the turn: retryable, never an answer. */
export function stopUnconfirmed(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'The Stop did not reach this chat turn. Try again.',
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

/** The key one user Stop of one run sends its control under. */
export function daemonTurnStopKey(turnRunId: string, turnId: string): string {
  return `turn-cancel:${turnRunId}:${turnId}`;
}

/**
 * Stops one live begun run of `turnId`. A run that settled before the
 * control was sent answers `turn_not_active`. The worker says the same, or
 * `runNotFound`, of a run it has not started yet, so either counts only once
 * `isLive` says the run is gone; until then, and for any control the worker
 * did not complete, this refuses `unavailable`. The ledger replays a keyed
 * control's outcome, so a retry that gets an earlier failure back sends one
 * control under a fresh key: a Stop is idempotent at the worker.
 */
export async function stopDaemonTurnRun(
  turns: DaemonTurnCancelControl,
  run: ChatTurnRunRef,
  turnId: string,
  isLive: () => boolean,
): Promise<DaemonTurnRunStop> {
  const key = daemonTurnStopKey(run.turnRunId, turnId);
  const send = (idempotencyKey: string): ReturnType<typeof turns.control> =>
    turns.control(
      run.turnRunId,
      { kind: 'stop', userMessageId: turnId },
      idempotencyKey,
    );
  let answer: Awaited<ReturnType<typeof send>>;
  try {
    answer = await send(key);
    if (answer?.replayed && answer.operation.status !== 'completed')
      answer = await send(`${key}:${randomUUID()}`);
  } catch (error) {
    throw stopUnconfirmed(error);
  }
  // Null: the run settled before the control was sent.
  if (!answer) return 'turn_not_active';
  const { operation } = answer;
  const result: unknown = answer.result;
  const outcome =
    operation.status === 'completed' &&
    isRecord(result) &&
    result.kind === 'stop'
      ? result.outcome
      : undefined;
  if (outcome === 'stop_requested') return outcome;
  const gone =
    outcome === 'turn_not_active' ||
    operation.error?.code === 'worker.agent.runNotFound';
  if (gone && !isLive()) return 'turn_not_active';
  throw stopUnconfirmed();
}

/** The attempt states a user Stop of the message still stops. */
const STOPPABLE_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  'admitted',
  'claimed',
  'accepted',
  // Only one parked under this Stop: one queued before it is left alone.
  'parked',
]);

/** What a turn Stop of the message's newest launch attempt found. */
export type DaemonTurnAttemptStop = DaemonChatTurnAttemptStopOutcome | 'queued';

/** An attempt its queue row still holds: admitted or parked, unclaimed. */
const isQueued = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.queueEntryId !== undefined &&
  (record.state === 'admitted' || record.state === 'parked');

/** The stop request id one user Stop of one attempt replays under. */
export function daemonTurnAttemptStopRequestId(attemptRef: string): string {
  return `turn-cancel:${attemptRef}`;
}

/**
 * Stops the newest launch attempt of the turn's user message, if it still
 * runs or may run. `not_found` when the message has no such attempt (the
 * turn is not a daemon launch, or it already ended); the caller keeps its
 * own answer for that case. `queued` when the message's queue row still
 * holds it: nothing is stopped. A launch may claim the attempt between the
 * read and the stop, which then answers `already_settled` for an attempt
 * about to run: that is stopped once more, and refused if it still may run.
 */
export async function stopDaemonTurnAttempt(
  attempts: Pick<DaemonChatTurnAttempts, 'stopQueued'>,
  repository: Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  turnId: string,
): Promise<DaemonTurnAttemptStop> {
  const newest = async (): Promise<ChatTurnLaunchAttemptRecord | undefined> =>
    new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    ).forMessage(chatId, turnId);
  const stoppable = (
    record: ChatTurnLaunchAttemptRecord | undefined,
  ): ChatTurnLaunchAttemptRecord | undefined =>
    record && STOPPABLE_ATTEMPT_STATES.has(record.state) ? record : undefined;
  const first = await newest();
  // A send queued behind another turn waits in the queue, whose own cancel
  // stops it with its row; a turn Stop never takes it from there.
  if (first && isQueued(first)) return 'queued';
  let record = stoppable(first);
  if (!record) return 'not_found';
  for (let sent = 0; sent < 2 && record; sent += 1) {
    const outcome = await attempts.stopQueued(
      {
        scope,
        chatId,
        messageId: turnId,
        eventNamespace: record.eventNamespace,
        admissionGeneration: record.admissionGeneration,
      },
      daemonTurnAttemptStopRequestId(record.attemptRef),
      { offerResume: true, stopParked: true },
    );
    if (outcome === 'stopped') return outcome;
    record = stoppable(await newest());
  }
  if (record) throw stopUnconfirmed();
  return 'already_settled';
}
