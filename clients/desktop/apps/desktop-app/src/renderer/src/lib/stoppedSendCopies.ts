import { z } from 'zod';
import { CoreChatHostFileReferenceSchema } from '@canopy/protocol/canopy-core/core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { messageOwnerOf } from '@canopy/desktop-shared/lib/guest-account';
import {
  STOPPED_SEND_PENDING_NOTICE,
  type CanopyCloudAccountPublicState,
  type ChatSendMessageRequest,
  type ChatSendMessageResult,
  type StoppedSendRequest,
} from '@canopy/desktop-shared/types';
import {
  shouldShowInAppNotification,
  whenInAppNotificationPrefsLoaded,
} from '@/lib/osNotifications';
import { chatBackendFor, localChatBackend } from '@/stores/chat/backend';
import { readRemoteControlContext } from '@/stores/remoteControlStore';
import { addToast } from '@/stores/toastStore';
import { rendererSurface } from './rendererSurface';

const PREFIX = 'canopy:chat-draft-inbox:stopped:v1:';
const ASK_AGAIN_MS = 30_000;

const SentSchema = z.looseObject({
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
  userMessageId: z.string().min(1),
  text: z.string(),
  attachmentPaths: z.array(z.string().min(1)).optional(),
});
const CopySchema = z.object({
  surface: z.string(),
  owner: z.string().optional(),
  request: z.custom<ChatSendMessageRequest>(
    (value) => SentSchema.safeParse(value).success,
  ),
  returned: z.literal(true).optional(),
  refused: z.literal(true).optional(),
  privateRetryReferences: z.array(CoreChatHostFileReferenceSchema).optional(),
  reason: z.string().optional(),
});
type StoppedSendCopy = z.infer<typeof CopySchema>;

type SendTarget = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

const keyOf = (request: SendTarget): string =>
  PREFIX +
  JSON.stringify([
    request.projectId,
    request.worktreeId,
    request.chatId,
    request.userMessageId,
  ]);

interface Attempt {
  readonly request: ChatSendMessageRequest;
  owner: string | undefined;
  stopped: boolean;
}

const copies = new Map<string, StoppedSendCopy>();
const undecided = new Set<string>();
const asking = new Map<string, string>();
const sending = new Set<Attempt>();
type End = 'sender' | 'over' | 'uncertain';
const ended = new Map<string, End>();
let giveBack = (): void => undefined;

const isOut = (key: string): boolean =>
  [...sending].some(({ request }) => keyOf(request) === key);

let owner: string | undefined;
let beforeChange: string | undefined;
let ownerRead: Promise<void> | undefined;
let ownerReads = 0;
let watching = false;
let toldOfKeptCopy = false;
let waitingForPrefs = false;
let confirmedRead = 0;
const failedTransfers = new Set<string>();

const isOwners = (copy: StoppedSendCopy): boolean =>
  copy.owner !== undefined && copy.owner === owner;

function readOwner(): void {
  const load = window.api?.loadCanopyCloudAccount;
  if (typeof load !== 'function') return;
  ownerReads += 1;
  const read = ownerReads;
  const again = (): void => {
    setTimeout(() => {
      if (read === ownerReads) readOwner();
    }, ASK_AGAIN_MS);
  };
  ownerRead = Promise.resolve()
    .then(() => load())
    .then(
      (account: CanopyCloudAccountPublicState | undefined) => {
        if (read !== ownerReads) return;
        if (!account || !isConclusiveAccountRead(account)) {
          again();
          return;
        }
        const previous = owner ?? beforeChange;
        beforeChange = undefined;
        owner = messageOwnerOf(account, account.hasApiKey);
        if (previous !== owner) changeOwner(previous, owner);
        confirmedRead = read;
        if (owner?.startsWith('account:')) tellOfKeptCopy(owner);
        if (copies.size === 0) return;
        for (const key of copies.keys())
          if (undecided.has(key) || !isOut(key)) void settle(key);
        giveBack();
      },
      (error: unknown) => {
        reportClientAppError(error);
        if (read === ownerReads) again();
      },
    );
}

function watchOwner(): void {
  if (watching) return;
  watching = true;
  if (typeof window.addEventListener === 'function')
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, readOwner);
  const onChanged = window.api?.onCanopyCloudAccountChanged;
  if (typeof onChanged === 'function')
    onChanged(() => {
      beforeChange = owner;
      owner = undefined;
      readOwner();
      if (copies.size > 0) giveBack();
    });
  readOwner();
}

function write(copy: StoppedSendCopy): boolean {
  const key = keyOf(copy.request);
  copies.set(key, copy);
  try {
    localStorage.setItem(key, JSON.stringify(copy));
    return true;
  } catch (error) {
    reportClientAppError(error);
    return false;
  }
}

const noticeKey = (key: string): string =>
  'canopy:chat-draft-inbox:noticed:v1:' + key.slice(PREFIX.length);

function needsNotice(key: string, copy: StoppedSendCopy): boolean {
  if (
    copy.owner !== 'signed-out' &&
    !copy.owner?.startsWith('guest:') &&
    !failedTransfers.has(key)
  )
    return false;
  try {
    return localStorage.getItem(noticeKey(key)) !== '1';
  } catch (error) {
    reportClientAppError(error);
    return true;
  }
}

function tellOfKeptCopy(account: string): void {
  if (toldOfKeptCopy || waitingForPrefs || copies.size === 0) return;
  if (![...copies].some(([key, copy]) => needsNotice(key, copy))) return;
  waitingForPrefs = true;
  whenInAppNotificationPrefsLoaded(() => {
    waitingForPrefs = false;
    if (
      owner !== account ||
      confirmedRead !== ownerReads ||
      !shouldShowInAppNotification('Account')
    )
      return;
    const pending = [...copies].filter(([key, copy]) => needsNotice(key, copy));
    if (!pending.length) return;
    toldOfKeptCopy = true;
    addToast(
      'A stopped message was kept on this computer.',
      'info',
      undefined,
      { category: 'Account' },
    );
    for (const [key] of pending) {
      try {
        localStorage.setItem(noticeKey(key), '1');
      } catch (error) {
        reportClientAppError(error);
      }
    }
  });
}

export const isGuestSignIn = (
  previous: string | undefined,
  next: string | undefined,
): boolean =>
  previous?.startsWith('guest:') === true &&
  next?.startsWith('account:') === true;

function changeOwner(
  previous: string | undefined,
  next: string | undefined,
): void {
  failedTransfers.clear();
  if (!next || !isGuestSignIn(previous, next)) return;
  for (const attempt of sending)
    if (attempt.owner === previous) attempt.owner = next;
  for (const [key, copy] of copies)
    if (copy.owner === previous && !write({ ...copy, owner: next }))
      failedTransfers.add(key);
}

function removeStoredCopy(key: string): void {
  localStorage.removeItem(key);
  localStorage.removeItem(noticeKey(key));
}

function remove(key: string): void {
  copies.delete(key);
  undecided.delete(key);
  failedTransfers.delete(key);
  try {
    removeStoredCopy(key);
  } catch (error) {
    reportClientAppError(error);
  }
}

function end(key: string, how: End): void {
  remove(key);
  if (isOut(key)) ended.set(key, how);
}

export function rekeyStoppedSends(from: string, to: string): void {
  if (owner === from) owner = to;
  for (const attempt of sending) if (attempt.owner === from) attempt.owner = to;
  const moved: string[] = [];
  for (const [key, copy] of copies)
    if (copy.owner === from) {
      write({ ...copy, owner: to });
      moved.push(key);
    }
  try {
    const stored: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(PREFIX) && !copies.has(key)) stored.push(key);
    }
    for (const key of stored) {
      const copy = CopySchema.safeParse(
        JSON.parse(localStorage.getItem(key) ?? 'null'),
      );
      if (copy.success && copy.data.owner === from)
        localStorage.setItem(key, JSON.stringify({ ...copy.data, owner: to }));
    }
  } catch (error) {
    reportClientAppError(error);
  }
  if (moved.length === 0) return;
  for (const key of moved)
    if (undecided.has(key) || !isOut(key)) void settle(key);
  giveBack();
}

export const hasStoppedSend = (send: SendTarget): boolean =>
  copies.has(keyOf(send));

export const dropStoppedSend = (request: ChatSendMessageRequest): void =>
  end(keyOf(request), 'over');

async function settle(key: string): Promise<void> {
  const copy = copies.get(key);
  if (
    !copy?.owner ||
    !isOwners(copy) ||
    copy.returned ||
    asking.get(key) === copy.owner
  )
    return;
  asking.set(key, copy.owner);
  try {
    const request: StoppedSendRequest = {
      ...copy.request,
      savesStopped: true,
      stoppedOwner: copy.owner,
    };
    const answer = await localChatBackend().chat.sendMessage(request);
    const now = copies.get(key);
    if (!now || now.owner !== copy.owner || now.returned || !isOwners(now))
      return;
    if (answer.refusedSend) {
      write({ ...now, returned: true });
      giveBack();
    } else end(key, 'over');
  } catch {
    reportClientAppError(
      new Error('Main did not say how a stopped send ended.'),
    );
    setTimeout(() => void settle(key), ASK_AGAIN_MS);
  } finally {
    if (asking.get(key) === copy.owner) asking.delete(key);
  }
}

const KEPT: ChatSendMessageResult = { disposition: 'already_accepted' };

const STOPPED_SEND_UNSURE =
  'Your stopped message may not be saved. Check this chat before you send it again.';

const keep = ({ request, owner: sender }: Attempt): boolean =>
  sender !== undefined &&
  write({ surface: rendererSurface(), request, owner: sender });

const senderLeft = ({ owner: sender }: Attempt): boolean =>
  sender !== undefined && sender !== owner;

export async function sendWithStoppedCopy(
  request: ChatSendMessageRequest,
  send: () => Promise<ChatSendMessageResult>,
): Promise<ChatSendMessageResult> {
  if (readRemoteControlContext().mode !== 'local') return send();
  watchOwner();
  const attempt: Attempt = { request, owner, stopped: false };
  sending.add(attempt);
  if (owner === undefined) {
    const read = ownerReads;
    void ownerRead?.then(() => {
      if (read !== ownerReads || !sending.has(attempt)) return;
      attempt.owner = owner;
      if (attempt.stopped) keepStopped(attempt);
    });
  }
  let answer: ChatSendMessageResult;
  try {
    answer = await send();
  } catch (error) {
    const kept = concluded(attempt, 'failed');
    if (!kept) throw error;
    reportClientAppError(new Error('A stopped send failed.'));
    return kept;
  }
  return concluded(attempt, answer) ?? answer;
}

function concluded(
  attempt: Attempt,
  answer: ChatSendMessageResult | undefined | 'failed',
): ChatSendMessageResult | undefined {
  const { request } = attempt;
  const key = keyOf(request);
  const before = ended.get(key);
  sending.delete(attempt);
  if (!isOut(key)) ended.delete(key);
  if (answer !== 'failed' && answer?.ownerChanged) return undefined;
  const copy = copies.get(key);
  const pending = answer !== 'failed' && answer?.stoppedSave === 'pending';
  const taken =
    answer !== 'failed' && !pending && answer?.disposition !== undefined;
  if (taken) {
    if ((copy && !copy.returned) || before === 'uncertain') end(key, 'over');
    return undefined;
  }
  if (before === 'uncertain') throw new Error(STOPPED_SEND_UNSURE);
  if (copy?.returned || before || undecided.has(key)) return KEPT;
  if (answer === 'failed' && !attempt.stopped && !copy) return undefined;
  if (answer === 'failed' || pending) {
    if (keep(attempt) || senderLeft(attempt)) {
      undecided.add(key);
      void settle(key);
      return answer === 'failed'
        ? {
            ...KEPT,
            modelRoutingNotice: STOPPED_SEND_PENDING_NOTICE,
            stoppedSave: 'pending',
          }
        : undefined;
    }
    end(key, 'uncertain');
    throw new Error(STOPPED_SEND_UNSURE);
  }
  const sender = attempt.owner ?? copy?.owner;
  if (
    sender !== undefined &&
    answer?.refusedSend &&
    (senderLeft(attempt) || (copy && isOut(key)))
  ) {
    const stored = write({
      surface: rendererSurface(),
      request,
      owner: sender,
      returned: true,
      ...(!attempt.stopped && {
        refused: true,
        reason: answer.refusedSend.message,
      }),
    });
    if (stored || senderLeft(attempt)) {
      giveBack();
      return KEPT;
    }
  }
  if (copy && (answer?.refusedSend || !isOut(key))) end(key, 'sender');
  return undefined;
}

function keepStopped(attempt: Attempt): void {
  const key = keyOf(attempt.request);
  if (copies.get(key)?.returned || ended.has(key)) return;
  keep(attempt);
}

export function keepSendsBeingStopped(chat: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): void {
  for (const attempt of sending) {
    const { request } = attempt;
    if (
      request.projectId !== chat.projectId ||
      request.worktreeId !== chat.worktreeId ||
      request.chatId !== chat.chatId
    )
      continue;
    attempt.stopped = true;
    keepStopped(attempt);
  }
}

export function keepRefusedSend(
  request: ChatSendMessageRequest,
  reason?: string,
  retry?: {
    owner: string | undefined;
    references: ChatSendMessageRequest['fileReferences'];
  },
): boolean {
  if (
    (retry && (!retry.owner || retry.owner !== owner)) ||
    readRemoteControlContext().mode !== 'local' ||
    chatBackendFor(request) !== localChatBackend()
  )
    return false;
  const key = keyOf(request);
  if (copies.get(key)?.returned || ended.get(key) === 'over') return true;
  if (
    owner === undefined ||
    !write({
      surface: rendererSurface(),
      request,
      owner,
      returned: true,
      refused: true,
      ...(retry && { privateRetryReferences: retry.references ?? [] }),
      ...(reason && { reason }),
    })
  ) {
    remove(key);
    return false;
  }
  giveBack();
  return true;
}

const leavingDraft = new Map<string, number>();

export function holdReturnedSends(chatId: string): () => void {
  leavingDraft.set(chatId, (leavingDraft.get(chatId) ?? 0) + 1);
  let over = false;
  return (): void => {
    if (over) return;
    over = true;
    const left = (leavingDraft.get(chatId) ?? 1) - 1;
    if (left > 0) {
      leavingDraft.set(chatId, left);
      return;
    }
    leavingDraft.delete(chatId);
    if (returnedStoppedSends().some(({ request }) => request.chatId === chatId))
      giveBack();
  };
}

export const isDraftLeaving = (chatId: string): boolean =>
  leavingDraft.has(chatId);

export interface ReturnedSend {
  readonly owner?: string;
  readonly request: ChatSendMessageRequest;
  readonly refused: boolean;
  readonly privateRetryReferences?: StoppedSendCopy['privateRetryReferences'];
  readonly reason?: string;
  readonly held: boolean;
}

export const returnedStoppedSends = (): readonly ReturnedSend[] =>
  [...copies]
    .filter(([, copy]) => copy.returned && isOwners(copy))
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, { request, refused, reason, owner, privateRetryReferences }]) => ({
      owner,
      request,
      privateRetryReferences,
      refused: refused === true,
      ...(reason && { reason }),
      held: leavingDraft.has(request.chatId),
    }));

export function dropReturnedRetry(chatId: string, userMessageId: string): void {
  const retry = returnedStoppedSends().find(
    ({ privateRetryReferences, request }) =>
      privateRetryReferences &&
      request.chatId === chatId &&
      request.userMessageId === userMessageId,
  );
  if (retry) dropStoppedSend(retry.request);
}

export function resumeStoppedSends(onReturned: () => void): () => void {
  giveBack = onReturned;
  if (readRemoteControlContext().mode === 'local') {
    const stored: string[] = [];
    try {
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (key?.startsWith(PREFIX)) stored.push(key);
      }
      for (const key of stored) {
        if (copies.has(key)) continue;
        const copy = CopySchema.safeParse(
          JSON.parse(localStorage.getItem(key) ?? 'null'),
        );
        if (!copy.success) removeStoredCopy(key);
        else if (copy.data.surface === rendererSurface())
          copies.set(key, copy.data);
      }
    } catch (error) {
      reportClientAppError(error);
    }
    watchOwner();
    for (const key of copies.keys())
      if (undecided.has(key) || !isOut(key)) void settle(key);
  }
  onReturned();
  return (): void => {
    if (giveBack === onReturned) giveBack = (): void => undefined;
  };
}
