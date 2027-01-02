import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatSendMessageResult } from '@canopy/desktop-shared/types';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isRefusedBeforeSave } from '../agent-runs/background-service-refusal';
import { saysServiceBusy } from '../lib/chat-send-refusals';
import { chatDriver } from '../remote-control/host/chat-drivers';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  mainHostedTurnFor,
  pairedTurnOf,
  wasPairedMessageOpened,
  wasPairedMessageQueued,
  type MainHostedTurn,
  type MainHostedTurnTarget,
} from './daemon-chat-provider-event-route';
import { pairedMessageInChat } from './paired-message-in-chat';
import { wasPairedSendUnanswered } from './paired-unanswered-sends';
import {
  asOneSend,
  isServiceBusy,
  isStartBusy,
  mayBeSavedBefore,
  SERVICE_BUSY_SEND_MESSAGE,
} from './service-overload-repeat';

export const PAIRED_SEND_UNCONFIRMED_REASON =
  'This message may have reached the computer. Check the chat before you send it again.';
export const PAIRED_SEND_STARTING_REASON =
  'An earlier send of this message is still starting. Check the chat before you send it again.';
export const PAIRED_SEND_NOT_SENT_REASON =
  "The message wasn't sent. Send it again.";
export const PAIRED_SEND_NEW_MESSAGE_REASON =
  "The message wasn't sent. Send it as a new message.";
export const PAIRED_SEND_NOT_RUN_REASON =
  "This message reached the computer but didn't run. The chat shows it as failed. Send it as a new message.";

export type PairedSendAnswer =
  | { readonly kind: 'accepted' }
  | {
      readonly kind: 'may_have_reached' | 'not_sent' | 'not_run';
      readonly reason: string;
    };

const ACCEPTED: PairedSendAnswer = { kind: 'accepted' };
const UNCONFIRMED: PairedSendAnswer = {
  kind: 'may_have_reached',
  reason: PAIRED_SEND_UNCONFIRMED_REASON,
};
const UNANSWERED: PairedSendAnswer = { ...UNCONFIRMED };
const BUSY: PairedSendAnswer = {
  kind: 'may_have_reached',
  reason: SERVICE_BUSY_SEND_MESSAGE,
};
const STARTING: PairedSendAnswer = {
  kind: 'may_have_reached',
  reason: PAIRED_SEND_STARTING_REASON,
};
const NEW_MESSAGE: PairedSendAnswer = {
  kind: 'not_sent',
  reason: PAIRED_SEND_NEW_MESSAGE_REASON,
};
const NOT_RUN: PairedSendAnswer = {
  kind: 'not_run',
  reason: PAIRED_SEND_NOT_RUN_REASON,
};

const OPENED: ReadonlySet<unknown> = new Set([
  'already_opened',
  'already_hosted',
]);
const UNDECIDED: ReadonlySet<unknown> = new Set([
  'intent_changed',
  'receipt_spent',
  'generation_superseded',
]);
const SPENT: ReadonlySet<unknown> = new Set([
  'not_admitted',
  'stopped_before_handoff',
]);
const SPENT_ENDS: ReadonlySet<unknown> = new Set(['stopped', 'rejected']);
const DEFINITE: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'failed_precondition',
  'capability_unavailable',
  'conflict',
  'not_found',
]);

function detailOf(
  error: unknown,
  key: 'reason' | 'disposition' | 'promptWritten',
): unknown {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const details: unknown = error.payload.details;
  return typeof details === 'object' && details !== null
    ? Reflect.get(details, key)
    : undefined;
}

export function isDefinite(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    !(error.runtimeCause instanceof CanopyOutcomeUnknownError) &&
    DEFINITE.has(error.payload.kind)
  );
}

const mayBeSaved = ({ chatId, userMessageId }: MainHostedTurnTarget): boolean =>
  mayBeSavedBefore({ chatId, messageId: userMessageId });

async function claimAnswer(
  turn: MainHostedTurn,
  error: unknown,
): Promise<PairedSendAnswer> {
  if (detailOf(error, 'promptWritten') === true) return NOT_RUN;
  const reason = detailOf(error, 'reason');
  if (reason === 'peer_required')
    return turn.isReplay
      ? chatAnswer(turn.target, UNCONFIRMED, UNCONFIRMED)
      : UNCONFIRMED;
  if (OPENED.has(reason)) return ACCEPTED;
  if (UNDECIDED.has(reason) || !isDefinite(error)) return UNCONFIRMED;
  if (isStartBusy(error)) return { kind: 'not_sent', reason: error.message };
  return turn.isReplay &&
    (SPENT.has(reason) || SPENT_ENDS.has(detailOf(error, 'disposition')))
    ? NEW_MESSAGE
    : { kind: 'not_sent', reason: PAIRED_SEND_NOT_SENT_REASON };
}

async function chatAnswer<Absent, NoChat>(
  target: MainHostedTurnTarget,
  absent: Absent,
  noChat: NoChat,
  neverLeft = false,
): Promise<PairedSendAnswer | Absent | NoChat> {
  switch (await pairedMessageInChat(target)) {
    case 'held':
      return ACCEPTED;
    case 'not_run':
      return NOT_RUN;
    case 'absent':
      return absent;
    case 'no_chat':
      return noChat;
    case 'busy':
      return neverLeft && !mayBeSaved(target) ? BUSY : UNCONFIRMED;
    default:
      return UNCONFIRMED;
  }
}

async function openAnswer(
  target: MainHostedTurnTarget,
  error: unknown,
): Promise<PairedSendAnswer | undefined> {
  const busy = isServiceBusy(error) && !mayBeSaved(target);
  if (!busy && !isDefinite(error)) return UNCONFIRMED;
  const reason = detailOf(error, 'reason');
  if (reason === 'dispatch_failed') return NOT_RUN;
  return chatAnswer(
    target,
    reason === 'key_reused' ||
      reason === 'receipt_missing' ||
      reason === 'not_admitted' ||
      reason === 'replay_unconfirmed' ||
      (isDefinite(error) && error.payload.kind === 'conflict')
      ? UNCONFIRMED
      : undefined,
    UNCONFIRMED,
    busy,
  );
}

export async function pairedSendAnswer(
  turn: MainHostedTurn,
): Promise<PairedSendAnswer | undefined> {
  if (turn.wasOpened) return turn.isReplay ? ACCEPTED : undefined;
  const unanswered = await wasPairedSendUnanswered(turn.target);
  const answer = await unopenedAnswer(turn);
  return unanswered &&
    (!answer || answer === BUSY || answer.kind === 'not_sent')
    ? UNCONFIRMED
    : answer;
}

async function unopenedAnswer(
  turn: MainHostedTurn,
): Promise<PairedSendAnswer | undefined> {
  if (wasPairedMessageOpened(turn.target)) return ACCEPTED;
  if (turn.claimError !== undefined) return claimAnswer(turn, turn.claimError);
  if (turn.openError !== undefined)
    return openAnswer(turn.target, turn.openError);
  return turn.isReplay ? UNCONFIRMED : undefined;
}

export async function refusedSendAnswer(
  target: MainHostedTurnTarget,
  refusal?: unknown,
): Promise<PairedSendAnswer | undefined> {
  if (wasPairedMessageOpened(target)) return ACCEPTED;
  const queued = wasPairedMessageQueued(target);
  const unanswered = await wasPairedSendUnanswered(target);
  const found = await chatAnswer(
    target,
    undefined,
    undefined,
    saysServiceBusy(refusal),
  );
  if (found && found !== UNCONFIRMED && found !== BUSY) return found;
  if (!wasPairedMessageOpened(target)) {
    if (queued) return UNCONFIRMED;
    if (unanswered && !wasPairedMessageQueued(target)) return UNANSWERED;
  }
  if (wasPairedMessageOpened(target) || wasPairedMessageQueued(target))
    return ACCEPTED;
  return (
    found ??
    (saysServiceBusy(refusal) && mayBeSaved(target) ? UNANSWERED : undefined)
  );
}

export async function assertPairedMessageKept(
  target: MainHostedTurnTarget,
): Promise<void> {
  const answer = await chatAnswer(target, UNCONFIRMED, UNCONFIRMED);
  if (answer.kind !== 'accepted') throw pairedSendError(answer.reason);
}

export function pairedSendError(reason: string): Error {
  return classifyError(new Error(reason), 'input.not_accepted');
}

function delivered(answer: PairedSendAnswer): ChatSendMessageResult {
  if (answer.kind !== 'accepted') throw pairedSendError(answer.reason);
  return { disposition: 'already_accepted' };
}

function nameOf(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

const pressing = new Map<string, number>();
const pressKey = (target: MainHostedTurnTarget): string =>
  JSON.stringify([
    target.projectId,
    target.worktreeId,
    target.chatId,
    target.userMessageId,
  ]);

function countPress(target: MainHostedTurnTarget): () => void {
  const key = pressKey(target);
  pressing.set(key, (pressing.get(key) ?? 0) + 1);
  let inCount = true;
  return () => {
    if (!inCount) return;
    inCount = false;
    const left = (pressing.get(key) ?? 1) - 1;
    if (left > 0) pressing.set(key, left);
    else pressing.delete(key);
  };
}

async function counted<T>(
  send: () => Promise<T>,
  leave: () => void,
): Promise<T> {
  try {
    return await send();
  } finally {
    leave();
  }
}

interface PairedPress {
  readonly leave: () => void;
  readonly stillPaired: () => boolean;
  answered: boolean;
}
const currentPress = new AsyncLocalStorage<PairedPress>();

async function answerRefused(
  target: MainHostedTurnTarget,
  refusal: unknown,
  turn?: MainHostedTurn,
): Promise<PairedSendAnswer | undefined> {
  const starting = (): boolean => {
    const other = mainHostedTurnFor(target, target.userMessageId);
    return (
      pressing.has(pressKey(target)) || (other !== undefined && other !== turn)
    );
  };
  const atFirst = starting();
  const answer = await refusedSendAnswer(target, refusal);
  if (currentPress.getStore()?.stillPaired() === false) return undefined;
  if (answer && answer !== UNANSWERED && answer !== BUSY) return answer;
  return atFirst || starting() ? STARTING : answer;
}

export async function countPairedPress(
  target: MainHostedTurnTarget,
  stillPaired: () => boolean,
  send: () => Promise<ChatSendMessageResult>,
): Promise<ChatSendMessageResult> {
  const press: PairedPress = {
    leave: countPress(target),
    stillPaired,
    answered: false,
  };
  const refusedEarly = async (
    refusal: unknown,
  ): Promise<PairedSendAnswer | undefined> =>
    press.answered || isChatStateConstructionAdmitted() || !stillPaired()
      ? undefined
      : answerRefused(target, refusal);
  const answered = async (): Promise<ChatSendMessageResult> => {
    let result: ChatSendMessageResult;
    try {
      result = await counted(send, press.leave);
    } catch (error) {
      if (nameOf(error) === 'ChatSendAuthorizationRevokedError') throw error;
      const answer = await refusedEarly(error);
      if (answer) return delivered(answer);
      throw error;
    }
    const answer =
      result.refusedSend || result.refusedAuthDependencies
        ? await refusedEarly(result.refusedSend?.message)
        : undefined;
    return answer ? delivered(answer) : result;
  };
  return currentPress.run(press, () => asOneSend(answered));
}

export async function answerPairedSend(
  target: MainHostedTurnTarget,
  send: () => Promise<ChatSendMessageResult>,
): Promise<ChatSendMessageResult> {
  const press = currentPress.getStore();
  if (press) press.answered = true;
  const fromDevice = chatDriver(target.chatId) !== null;
  if (wasPairedMessageOpened(target)) return delivered(ACCEPTED);
  const before = pairedTurnOf(target);
  const mine = (): MainHostedTurn | undefined => {
    const turn = pairedTurnOf(target);
    return turn === before ? undefined : turn;
  };
  const leave = press?.leave ?? countPress(target);
  let result: ChatSendMessageResult;
  try {
    result = await counted(send, leave);
  } catch (error) {
    if (nameOf(error) === 'ChatSendAuthorizationRevokedError') throw error;
    const turn = mine();
    const answer = turn
      ? await pairedSendAnswer(turn)
      : wasPairedMessageOpened(target)
        ? ACCEPTED
        : undefined;
    if (answer) return delivered(answer);
    const other = mainHostedTurnFor(target, target.userMessageId);
    if (
      fromDevice &&
      !turn?.wasOpened &&
      !isChatStateConstructionAdmitted() &&
      (nameOf(error) === 'MessageRefusedBeforeSaveError' ||
        isRefusedBeforeSave(error) ||
        (!turn &&
          !(nameOf(error) === 'ChatTurnBusyError' && other) &&
          detailOf(error, 'reason') !== 'pairing_revoked' &&
          (await import('./daemon-chat-main-hosted-peer')).pairedSendsWait()))
    ) {
      const found = await answerRefused(target, error, turn);
      if (found) return delivered(found);
      throw error;
    }
    if (
      nameOf(error) !== 'ChatTurnBusyError' ||
      other?.target.remoteBridge === undefined
    )
      throw error;
    if (other.wasOpened) return delivered(ACCEPTED);
    throw pairedSendError(PAIRED_SEND_STARTING_REASON);
  }
  const turn = mine();
  if (
    fromDevice &&
    (result.refusedAuthDependencies || result.refusedSend) &&
    (!turn || (turn.isReplay && !turn.wasOpened)) &&
    !isChatStateConstructionAdmitted()
  ) {
    const found = await answerRefused(
      target,
      result.refusedSend?.message,
      turn,
    );
    return found ? delivered(found) : result;
  }
  if (
    turn &&
    result.disposition === 'already_accepted' &&
    !turn.wasOpened &&
    !turn.handedOff
  )
    throw pairedSendError(PAIRED_SEND_UNCONFIRMED_REASON);
  return result;
}
