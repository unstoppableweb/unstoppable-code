import type { LocalComposerPress } from '../canopy-runtime/local-composer-press';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import type { CanopyErrorKind } from '@canopy/protocol/canopy-core';
import { desktopPeer } from '../canopy-runtime/daemon-chat-main-hosted-peer';
import { saveOnlyMainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  daemonUnreachableReason,
  isElectronDaemonRefusal,
} from '../canopy-runtime/electron-daemon-connection';
import {
  isServiceBusy,
  readRepeatingWhileBusy,
} from '../canopy-runtime/service-overload-repeat';
import { findInIpcErrorChain } from '../ipc/error-chain';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readMessageOwner } from '../lib/message-owner';
import { assertWritableScope } from '../lib/read-only-scope';
import { assertChatScopeAcceptsTurns } from '../lib/retired-chat-scope-guard';

export const STOPPED_SEND_SAVE = {
  answerMs: 3_000,
  firstRetryMs: 1_000,
  maxRetryMs: 30_000,
};

export type StoppedSendSave = 'saved' | 'waits' | 'refused';

const UNANSWERED_KINDS: ReadonlySet<CanopyErrorKind> = new Set([
  'unavailable',
  'deadline_exceeded',
  'resource_exhausted',
  'cancelled',
  'internal',
]);

const isUnreached = (error: unknown): error is object =>
  daemonUnreachableReason(error) !== null || isElectronDaemonRefusal(error);

async function refusalKind(
  error: unknown,
): Promise<CanopyErrorKind | undefined> {
  if (
    !(
      error instanceof CanopyOperationError ||
      error instanceof CanopyClientError
    ) ||
    isServiceBusy(error) ||
    findInIpcErrorChain(error, isUnreached)
  )
    return undefined;
  const { kind } = error.payload;
  if (UNANSWERED_KINDS.has(kind)) return undefined;
  if (kind === 'capability_unavailable') {
    const { chatStatePortMissing } = await import('../ipc/chat');
    if (chatStatePortMissing()) return undefined;
  }
  return kind;
}

interface Saving {
  owner: string | undefined;
  unsure: boolean;
  readonly end: Promise<StoppedSendSave>;
}
const saves = new Map<string, Saving>();

export class StoppedSendOwnerAwayError extends Error {
  constructor() {
    super('The stopped message waits for the account that sent it.');
    this.name = 'StoppedSendOwnerAwayError';
  }
}

async function placeOf(
  request: ChatSendMessageRequest,
): Promise<'saved' | 'waits' | 'nowhere' | 'unknown'> {
  try {
    const { findDaemonChatMessage } =
      await import('../canopy-runtime/daemon-chat-message-lookup');
    const found = await readRepeatingWhileBusy(() =>
      findDaemonChatMessage(request, request.userMessageId),
    );
    if (!found) return 'nowhere';
    return found.kind === 'queued' ? 'waits' : 'saved';
  } catch {
    return 'unknown';
  }
}

async function saveOnce(
  request: ChatSendMessageRequest,
  isLate: () => boolean,
  assertOwner: () => Promise<void>,
): Promise<{ readonly alreadyAccepted: boolean }> {
  const { ensureHostedChat } = await import('./chat-service');
  await ensureHostedChat(
    request,
    {
      get preserveActiveTab(): boolean {
        return isLate();
      },
    },
    new AbortController().signal,
    true,
  );
  await assertOwner();
  const { projectId, worktreeId, chatId, userMessageId } = request;
  const turn = saveOnlyMainHostedTurn(
    {
      projectId,
      worktreeId,
      chatId,
      userMessageId,
    },
    assertOwner,
  );
  return await turn.open(request, false, undefined, true);
}

function takesMessages(request: ChatSendMessageRequest): boolean {
  try {
    assertWritableScope(request.projectId);
    assertChatScopeAcceptsTurns(request.projectId, request.worktreeId);
    return true;
  } catch (error) {
    logNotSaved(error);
    return false;
  }
}

const logNotSaved = (error: unknown): void =>
  logMainProcessWarn('[chat-service] A stopped message was not saved', {
    error: error instanceof Error ? error.name : 'unknown',
  });

async function save(
  request: ChatSendMessageRequest,
  saving: Pick<Saving, 'owner' | 'unsure'>,
): Promise<StoppedSendSave> {
  const started = Date.now();
  saving.owner ??= await readMessageOwner();
  const assertOwner = async (): Promise<void> => {
    if (!saving.owner || (await readMessageOwner()) !== saving.owner)
      throw new StoppedSendOwnerAwayError();
  };
  let conflicting = false;
  const locate = async (): Promise<StoppedSendSave | undefined> => {
    let place =
      saving.unsure || conflicting ? await placeOf(request) : 'nowhere';
    if (place === 'nowhere' && conflicting) {
      await assertOwner();
      const { projectId, worktreeId, chatId, userMessageId } = request;
      const outcome = await desktopPeer
        .supersede?.({
          projectId,
          worktreeId,
          chatId,
          userMessageId,
        })
        .catch(() => undefined);
      if (outcome !== 'applied' && outcome !== 'superseded') return undefined;
      place = await placeOf(request);
    }
    if (place === 'unknown') return undefined;
    if (place === 'saved' || place === 'waits') return place;
    await assertOwner();
    return 'refused';
  };
  let delay = STOPPED_SEND_SAVE.firstRetryMs;
  for (let late = false; ; late = true) {
    await assertOwner();
    if (!takesMessages(request)) {
      const result = await locate();
      if (result) return result;
    } else
      try {
        const { alreadyAccepted } = await saveOnce(
          request,
          () => late || Date.now() - started >= STOPPED_SEND_SAVE.answerMs,
          assertOwner,
        );
        if (!alreadyAccepted) return 'saved';
        const place = await placeOf(request);
        if (place === 'waits') return 'waits';
        if (place !== 'unknown') return 'saved';
      } catch (error) {
        if (error instanceof StoppedSendOwnerAwayError) throw error;
        const refusal = await refusalKind(error);
        if (!refusal) saving.unsure = true;
        else {
          if (refusal === 'conflict') conflicting = true;
          const result = await locate();
          if (result === 'refused') logNotSaved(error);
          if (result) return result;
        }
      }
    await new Promise((resolve) => {
      setTimeout(resolve, delay).unref();
    });
    delay = Math.min(delay * 2, STOPPED_SEND_SAVE.maxRetryMs);
  }
}

const keyOf = (request: ChatSendMessageRequest): string =>
  JSON.stringify([
    request.projectId,
    request.worktreeId,
    request.chatId,
    request.userMessageId,
  ]);

export const stoppedSendSaving = (
  request: ChatSendMessageRequest,
): Promise<StoppedSendSave> | undefined => saves.get(keyOf(request))?.end;

export async function saveStoppedSend(
  {
    sendWhileRunning: _way,
    steerTurnId: _turn,
    ...request
  }: ChatSendMessageRequest,
  owner?: string,
  unsure = false,
): Promise<StoppedSendSave> {
  void _way;
  void _turn;
  const key = keyOf(request);
  const running = saves.get(key);
  if (running) {
    if (owner && running.owner && running.owner !== owner)
      throw new StoppedSendOwnerAwayError();
    if (unsure) running.unsure = true;
    return running.end;
  }
  const state = { owner, unsure };
  const end = save(request, state).finally(() => saves.delete(key));
  saves.set(key, Object.assign(state, { end }));
  return end;
}

export async function saveStoppedSendInTime(
  request: ChatSendMessageRequest,
  owner?: string,
  localComposer?: LocalComposerPress,
): Promise<StoppedSendSave | 'pending'> {
  const unsure = localComposer?.mayHaveWritten();
  const notWritten = localComposer?.writing();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      saveStoppedSend(request, owner, unsure)
        .then((answer) => {
          if (answer === 'refused') notWritten?.();
          return answer;
        })
        .catch((error: unknown): 'pending' => {
          if (error instanceof StoppedSendOwnerAwayError) return 'pending';
          throw error;
        }),
      new Promise<'pending'>((resolve) => {
        timer = setTimeout(
          () => resolve('pending'),
          STOPPED_SEND_SAVE.answerMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
