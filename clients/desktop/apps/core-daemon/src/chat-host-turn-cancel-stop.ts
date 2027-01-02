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
import { TURN_LIMIT_BLOCKER } from './chat-turn-places';

export type DaemonTurnCancelControl = Pick<CoreChatTurnRuns, 'control'>;

export type DaemonTurnRunStop = 'stop_requested' | 'turn_not_active';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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

export function daemonTurnStopKey(turnRunId: string, turnId: string): string {
  return `turn-cancel:${turnRunId}:${turnId}`;
}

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

const STOPPABLE_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  'admitted',
  'claimed',
  'accepted',
  'parked',
]);

export type DaemonTurnAttemptStop =
  | DaemonChatTurnAttemptStopOutcome
  | 'queued'
  | 'main_hosted';

const isQueued = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.queueEntryId !== undefined &&
  (record.state === 'admitted' || record.state === 'parked');

const isMainHosted = (record: ChatTurnLaunchAttemptRecord): boolean =>
  record.claim?.host === 'electron_main' &&
  (record.state === 'claimed' || record.state === 'accepted');

export function daemonTurnAttemptStopRequestId(attemptRef: string): string {
  return `turn-cancel:${attemptRef}`;
}

const REPLY_STOP = /^(?:turn-cancel|chat-stop(?:-again|-resumed)?):/;

export function isReplyStop(stopRequestId: string | undefined): boolean {
  return stopRequestId !== undefined && REPLY_STOP.test(stopRequestId);
}

export async function stopDaemonTurnAttempt(
  attempts: Pick<DaemonChatTurnAttempts, 'stopQueued' | 'ending'>,
  repository: Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>,
  scope: { readonly projectId: string; readonly worktreeId: string },
  chatId: string,
  turnId: string,
  waitsForPlace: () => boolean = () => false,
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
  const endsWaiting =
    first !== undefined &&
    isQueued(first) &&
    (first.blockingTurnId === TURN_LIMIT_BLOCKER || waitsForPlace());
  if (first && isQueued(first) && !endsWaiting) return 'queued';
  if (first && isMainHosted(first)) return 'main_hosted';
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
      {
        offerResume: true,
        stopParked: true,
        ...(endsWaiting && { keepPrompt: true }),
      },
    );
    if (outcome === 'stopped') return outcome;
    const next = stoppable(await newest());
    if (
      outcome === 'already_settled' &&
      next?.attemptRef === record.attemptRef &&
      next.claim !== undefined &&
      attempts.ending?.(next.claim.turnRunId) === true
    )
      return outcome;
    record = next;
  }
  if (record) throw stopUnconfirmed();
  return 'already_settled';
}
