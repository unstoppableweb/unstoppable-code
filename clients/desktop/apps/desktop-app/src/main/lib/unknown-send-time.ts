import { createHash } from 'node:crypto';
import { basename } from 'node:path/posix';
import {
  IPC_CHANNELS,
  isStoppedSendRequest,
  type ChatCancelIpcRequest,
  type ChatRestoreArchiveRequest,
  type ChatRestoreArchiveResponse,
  type ChatSendMessageRequest,
  type ChatSendMessageResult,
  type WindowChatSendRequest,
  type StandaloneArchiveResumeRequest,
  type StandaloneArchiveResumeResponse,
} from '@canopy/desktop-shared/types';
import type { HostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import { canonicalDaemonChatScope } from './cowork-migration-map';
import { observeWebContentsSends } from './web-contents-send';

interface ChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}
export type SendTimeReader = (
  target: ChatTarget,
  options: { readonly timeoutMs?: number; readonly askOnce: true },
) => Promise<HostedTurnSettings>;

interface Question {
  readonly clientId: string;
  readonly read: SendTimeReader;
  readonly refused?: { readonly message: string; readonly at: number };
}

const READ_TIMEOUT_MS = 5_000;
const ANSWER_AFTER_MS = 3_000;
const MAX_QUESTIONS = 1_000;
const MAX_RELAYED = 200;

const FOUND =
  'This chat has a scheduled time that this window couldn’t load. Send again to send now, or schedule the message.';
const UNREADABLE =
  'This chat may have a scheduled time that couldn’t be read. Send again to send now, or schedule the message.';
const STOPPED = 'You stopped this message before it was sent.';

const questions = new Map<string, Question>();
const overflowed = new Map<string, SendTimeReader>();
const checking = new Set<{
  readonly chat: string;
  readonly messageId: string;
  stopped: boolean;
}>();
const relayed = new Set<string>();

function chatKeyOf(chat: ChatTarget): string {
  const { projectId, worktreeId } = canonicalDaemonChatScope({
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
  });
  return JSON.stringify([projectId, worktreeId, chat.chatId]);
}
const keyOf = (clientId: string, chat: ChatTarget): string =>
  `${clientId} ${chatKeyOf(chat)}`;
const clientIdOf = (webContentsId: number): string =>
  `electron-web-contents:${String(webContentsId)}`;

function openQuestion(key: string, question: Question): void {
  questions.set(key, question);
  for (const [oldest, { clientId, read }] of questions) {
    if (questions.size <= MAX_QUESTIONS) return;
    questions.delete(oldest);
    overflowed.set(clientId, read);
  }
}

function sendTimeIn(read: HostedTurnSettings): 'stored' | 'none' | 'unknown' {
  if (read.status === 'missing') return 'none';
  if (read.status === 'unread')
    return read.kind === 'capability_unavailable' ? 'none' : 'unknown';
  if (read.stored.scheduledSendDraft !== undefined) return 'stored';
  return read.unreadable.includes('scheduledSendDraft') ? 'unknown' : 'none';
}

export function noteWindowSendTime(
  clientId: string,
  chat: ChatTarget,
  read: HostedTurnSettings | undefined,
  reader: SendTimeReader,
): void {
  const key = keyOf(clientId, chat);
  const time = read === undefined ? 'unknown' : sendTimeIn(read);
  if (time === 'none') questions.delete(key);
  else if (time === 'unknown' && !questions.has(key))
    openQuestion(key, { clientId, read: reader });
}

const relayKey = (webContentsId: unknown, messageId: unknown): string =>
  JSON.stringify([webContentsId, messageId]);

let watchingRelays = false;
function watchRelays(): void {
  if (watchingRelays) return;
  watchingRelays = true;
  observeWebContentsSends((target, channel, [message]) => {
    if (
      channel !== IPC_CHANNELS.claudeTerminalScheduledPrompt ||
      typeof message !== 'object' ||
      message === null
    )
      return;
    relayed.add(
      relayKey(
        Reflect.get(target, 'id'),
        Reflect.get(message, 'userMessageId'),
      ),
    );
    for (const oldest of relayed) {
      if (relayed.size <= MAX_RELAYED) return;
      relayed.delete(oldest);
    }
  });
}

interface Sender {
  readonly id: number;
  once?(event: 'destroyed', listener: () => void): unknown;
}

const watchedWindows = new WeakSet<Sender>();
function watchWindow(sender: Sender | undefined): void {
  if (!sender?.once || watchedWindows.has(sender)) return;
  watchedWindows.add(sender);
  const clientId = clientIdOf(sender.id);
  sender.once('destroyed', () => {
    overflowed.delete(clientId);
    for (const [key, question] of questions)
      if (question.clientId === clientId) questions.delete(key);
  });
}

function isComposerSend(
  request: ChatSendMessageRequest,
  sender: Sender,
): boolean {
  return (
    !isStoppedSendRequest(request) &&
    request.inputMode !== undefined &&
    request.initiationSource === undefined &&
    request.watcherFired === undefined &&
    !/^(?:msg|failed-turn-retry)-/u.test(request.userMessageId) &&
    !relayed.has(relayKey(sender.id, request.userMessageId))
  );
}

function messageOf(request: ChatSendMessageRequest): string {
  const files = (request.attachmentPaths ?? []).map((path) =>
    basename(path.replace(/\\/gu, '/')).replace(/-\d+(?=\.[^.]*$|$)/u, ''),
  );
  const references = (request.fileReferences ?? []).map(
    ({ absolutePath }) => absolutePath,
  );
  return createHash('sha256')
    .update(JSON.stringify([request.text, files, references]))
    .digest('hex');
}

const refusal = (message: string): ChatSendMessageResult => ({
  refusedSend: { code: 'background_service_unavailable', message },
});

async function ask(
  key: string,
  request: WindowChatSendRequest,
  { clientId, read }: Question,
  sender: Sender,
  ownFrame: () => boolean,
): Promise<ChatSendMessageResult | undefined> {
  const pressedAt = Date.now();
  const { projectId, worktreeId, chatId } = request;
  const target = { projectId, worktreeId, chatId };
  const check = {
    chat: chatKeyOf(target),
    messageId: request.userMessageId,
    stopped: false,
  };
  checking.add(check);
  let time: ReturnType<typeof sendTimeIn>;
  try {
    time = sendTimeIn(
      await read(target, { timeoutMs: READ_TIMEOUT_MS, askOnce: true }),
    );
  } finally {
    checking.delete(check);
  }
  if (time === 'none') questions.delete(key);
  if (!check.stopped && time === 'none') return undefined;
  const { assertNoComposerAttempt, beginComposerPress } =
    await import('../canopy-runtime/local-composer-press');
  const question = questions.get(key);
  try {
    if (isRemoteBridgeSender(sender)) assertNoComposerAttempt(request);
    else {
      const press = beginComposerPress(
        request,
        ownFrame() ? request.composerRunId : undefined,
      );
      try {
        press.assertFresh();
      } finally {
        press.finish();
      }
    }
  } catch (error) {
    if (question?.refused) questions.set(key, { clientId, read });
    throw error;
  }
  if (check.stopped) return refusal(STOPPED);
  const message = messageOf(request);
  const answers =
    question?.refused?.message === message &&
    pressedAt - question.refused.at >= ANSWER_AFTER_MS;
  if (question)
    questions.set(key, {
      clientId,
      read,
      ...(!answers && { refused: { message, at: Date.now() } }),
    });
  return answers ? undefined : refusal(time === 'stored' ? FOUND : UNREADABLE);
}

function stopChecks(
  stop: (ChatTarget & { expectedUserMessageId?: string }) | undefined,
): void {
  if (checking.size === 0 || !stop) return;
  const chat = chatKeyOf(stop);
  for (const check of checking)
    if (
      check.chat === chat &&
      (stop.expectedUserMessageId === undefined ||
        stop.expectedUserMessageId === check.messageId)
    )
      check.stopped = true;
}

export function refuseUnknownSendTime(
  channel: string,
  { sender }: { readonly sender: Sender },
  [request]: readonly unknown[],
  ownFrame: () => boolean = () => false,
): Promise<ChatSendMessageResult | undefined> | undefined {
  switch (channel) {
    case IPC_CHANNELS.chatGetState:
    case IPC_CHANNELS.chatLoadTabs:
      watchRelays();
      watchWindow(sender);
      return undefined;
    case IPC_CHANNELS.chatCancel:
      stopChecks(request as ChatCancelIpcRequest | undefined);
      return undefined;
    case IPC_CHANNELS.chatSendMessage: {
      const send = request as WindowChatSendRequest | undefined;
      if (
        (questions.size === 0 && overflowed.size === 0) ||
        typeof send?.userMessageId !== 'string' ||
        !isComposerSend(send, sender)
      )
        return undefined;
      const clientId = clientIdOf(sender.id);
      const key = keyOf(clientId, send);
      const lost = overflowed.get(clientId);
      if (lost && !questions.has(key))
        openQuestion(key, { clientId, read: lost });
      const question = questions.get(key);
      return question && ask(key, send, question, sender, ownFrame);
    }
    default:
      return undefined;
  }
}

const readOnDaemon: SendTimeReader = async (chat, options) => {
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  return readHostedTurnSettings(chat, options);
};

async function restoreWithSendTime(
  sender: Sender,
  { projectId, worktreeId, chatId }: ChatRestoreArchiveRequest,
  run: () => Promise<ChatRestoreArchiveResponse>,
): Promise<ChatRestoreArchiveResponse> {
  const chat = { projectId, worktreeId, chatId };
  const clientId = clientIdOf(sender.id);
  const key = keyOf(clientId, chat);
  const opened = !questions.has(key);
  if (opened) openQuestion(key, { clientId, read: readOnDaemon });
  const readTime = (): Promise<HostedTurnSettings> =>
    readOnDaemon(chat, { timeoutMs: READ_TIMEOUT_MS, askOnce: true });
  let reply: ChatRestoreArchiveResponse;
  try {
    reply = await run();
  } catch (error) {
    if (opened)
      void readTime().then(
        ({ status }) => {
          if (status === 'missing') questions.delete(key);
        },
        () => undefined,
      );
    throw error;
  }
  const read = await readTime();
  if (sendTimeIn(read) === 'unknown') return reply;
  questions.delete(key);
  return read.status === 'read' && read.stored.scheduledSendDraft
    ? {
        ...reply,
        tab: {
          ...reply.tab,
          scheduledSendDraft: read.stored.scheduledSendDraft,
        },
      }
    : reply;
}

async function resumeWithQuestion(
  sender: Sender,
  { projectId, destinationEntryId }: StandaloneArchiveResumeRequest,
  run: () => Promise<StandaloneArchiveResumeResponse>,
): Promise<StandaloneArchiveResumeResponse> {
  const reply = await run();
  if (destinationEntryId !== undefined)
    noteWindowSendTime(
      clientIdOf(sender.id),
      { projectId, worktreeId: destinationEntryId, chatId: reply.tab.id },
      undefined,
      readOnDaemon,
    );
  return reply;
}

export function runWithReturnedSendTime(
  channel: string,
  { sender }: { readonly sender: Sender },
  [request]: readonly unknown[],
  run: () => unknown,
): unknown {
  if (
    (channel !== IPC_CHANNELS.chatRestoreArchive &&
      channel !== IPC_CHANNELS.standaloneChatResumeArchive) ||
    isChatStateConstructionAdmitted() ||
    isRemoteBridgeSender(sender)
  )
    return run();
  watchWindow(sender);
  return channel === IPC_CHANNELS.chatRestoreArchive
    ? restoreWithSendTime(
        sender,
        request as ChatRestoreArchiveRequest,
        async () => (await run()) as ChatRestoreArchiveResponse,
      )
    : resumeWithQuestion(
        sender,
        request as StandaloneArchiveResumeRequest,
        async () => (await run()) as StandaloneArchiveResumeResponse,
      );
}
