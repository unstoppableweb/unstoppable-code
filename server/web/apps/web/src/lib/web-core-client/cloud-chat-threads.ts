// ---------------------------------------------------------------------------
// Cloud chats read through the web core (CAN-6092).
//
// Each open cloud chat binds the shared `bindCloudChatThread` to the page's
// chat store: its transcript and live reply come from the web core, while the
// chat's status, queue, sends and side effects stay on the REST path until
// the later CAN-6092 slices and CAN-6105/CAN-6106 move them.
// ---------------------------------------------------------------------------

import {
  bindCloudChatThread,
  CloudChatStopUnavailableError,
  CoreCoworkRequestError,
  type CloudChatCompactionRead,
  type CloudChatMeter,
  type CloudChatQueue,
  type CloudChatConversation,
  type CloudChatSession,
  type CloudChatSettledTurn,
  type CloudChatAgentWork,
  type CloudChatThread,
  type CloudChatThreadTarget,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
  type ProjectCloudChatMessages,
  projectCloudChatTranscript,
} from '@canopy/app-state/core-cowork';
import type { ChatStoreState } from '@canopy/app-state';
import { projectAgentTaskTranscript } from '@canopy/agent-transcript/agent-tasks';
import { REMOTE_CONTROL_CHAT_UNBOUNDED_LIMITS } from '@canopy/agent-transcript/remote-control/persisted-chat-projection';
import { persistedMessageToRemoteControlWireMessage } from '@canopy/agent-transcript/remote-control/remote-control-wire-message';
import {
  isVisiblePersistedChatMessage,
  type PersistedChatMessage,
} from '@canopy/agent-transcript/types';
import {
  orderedSettingsHeldChanges,
  parseChatWatcherFiredInfo,
  type RemoteControlChatMessage,
  type RemoteControlTurnTimerAutoRoutedModel,
} from '@canopy/protocol/remote-control/shell';
import { parseAgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
  CoreChatTranscriptPageResultSchema,
  type CoreChatQueueEntry,
} from '@canopy/protocol/canopy-core';
import type {
  WebCoreQueue,
  WebCoreQueuedEntry,
} from '@/lib/cloud-client/conversation-host-binding';
import { withCloudDelegationCard } from '@/lib/cloud/cloud-delegation-parts';
import type { WebCoreConnection } from './web-core-connection';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';

/**
 * Hidden cloud chats kept streaming, so switching back needs no re-read.
 * Threads with a shown pane are pinned and never count against it.
 */
export const WEB_CORE_CLOUD_CHAT_THREAD_LIMIT = 8;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ROLES: ReadonlySet<unknown> = new Set(['user', 'assistant', 'system']);

/** The persisted message shape the web core serves; anything else is dropped. */
function isPersistedChatMessage(value: unknown): value is PersistedChatMessage {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    ROLES.has(value.role) &&
    typeof value.timestamp === 'number' &&
    Array.isArray(value.blocks) &&
    value.blocks.every(
      (block) => isRecord(block) && typeof block.type === 'string',
    )
  );
}

export const projectWebCoreCloudChatMessages: ProjectCloudChatMessages = (
  input,
) =>
  // A Delegate Task call that started a delegation shows its managed card,
  // as on the REST path (CAN-6303).
  projectWebCoreCloudChatRows(input).map((message) => {
    const parts = message.parts;
    if (parts === undefined) return message;
    const carded = parts.map(withCloudDelegationCard);
    return carded.every((part, index) => part === parts[index])
      ? message
      : { ...message, parts: carded };
  });

const projectWebCoreCloudChatRows: ProjectCloudChatMessages = ({
  chatKey,
  messages,
  tasks,
}) =>
  // Subagent rows nest into their spawn call's card, as on desktop, and never
  // show as main-agent replies (CAN-5976).
  projectAgentTaskTranscript({
    messages: messages.filter(isPersistedChatMessage),
    tasks,
    project: (rows) => {
      const persisted = rows.filter(isVisiblePersistedChatMessage);
      return persisted.map((message) =>
        persistedMessageToRemoteControlWireMessage(
          {
            scope: 'worktree',
            chatId: chatKey,
            message,
            relatedMessages: persisted,
          },
          undefined,
          // The page shows the whole transcript, as the REST path does.
          REMOTE_CONTROL_CHAT_UNBOUNDED_LIMITS,
        ),
      );
    },
  });

/**
 * An older page of a chat no thread holds yet (CAN-6924), read as
 * `core.chat.transcript.page` the way a thread reads one: its messages under
 * `target.key`, and the position before them while older ones are left.
 * `'v1'`: a conversation v1 chat, which reads no history on the web.
 */
export async function readWebCoreCloudChatHistory(
  connection: WebCoreConnection,
  target: CloudChatThreadTarget,
  before: number | undefined,
): Promise<
  { messages: RemoteControlChatMessage[]; before: number | null } | 'v1'
> {
  const { workspaceId, worktreeId, chatId } = target;
  const reply = await connection.invoker.request('core.chat.transcript.page', {
    scope: { workspaceId, worktreeId, chatId },
    ...(before === undefined ? {} : { before }),
  });
  if (!reply.ok) {
    const { details } = reply.error;
    if (isRecord(details) && details.reason === 'conversation_v1') return 'v1';
    throw new Error('Could not load older messages');
  }
  const page = CoreChatTranscriptPageResultSchema.safeParse(reply.value);
  if (!page.success) throw new Error('Invalid cloud chat history');
  return {
    // The bound thread's projection, so a reply keeps its step ids and its
    // artifact cards as the thread shows them.
    messages: projectCloudChatTranscript({
      chatKey: target.key,
      messages: page.data.messages,
      tasks: [],
      project: projectWebCoreCloudChatMessages,
    }).messages,
    before:
      page.data.before !== undefined && page.data.before > 0
        ? page.data.before
        : null,
  };
}

/**
 * The shared chat panel's first older-page cursor: the page snapshot already
 * shows the newest rows. REST reads it as an offset; the web core, which
 * pages by position, reads it as "older than the newest page".
 */
export const CLOUD_CHAT_HISTORY_FIRST_CURSOR = '50';
const CORE_CURSOR = 'core:';

/**
 * An older page of an unbound chat (CAN-6924). A `core:` cursor stays on the
 * web core, failing while it can't serve the chat so the pane keeps its
 * cursor; the panel's first cursor or none picks the web core when it serves
 * the chat; any other cursor is REST's. `undefined`: read it over REST.
 */
export async function readUnboundCloudChatHistory(
  connection: WebCoreConnection | null,
  target: CloudChatThreadTarget | null,
  cursor: string | null,
): Promise<
  | { messages: RemoteControlChatMessage[]; nextCursor: string | null }
  | 'v1'
  | undefined
> {
  const onCore = cursor?.startsWith(CORE_CURSOR) === true;
  if (!onCore && cursor !== null && cursor !== CLOUD_CHAT_HISTORY_FIRST_CURSOR)
    return undefined;
  const served =
    connection !== null &&
    target !== null &&
    connection.getSnapshot().state === 'online';
  if (!onCore && !served) return undefined;
  if (!served) throw new Error('Could not load older messages');
  let before: number | undefined;
  if (onCore) {
    before = Number(cursor?.slice(CORE_CURSOR.length));
    if (!Number.isSafeInteger(before) || before < 1)
      throw new Error('Invalid history cursor');
  }
  let page = await readWebCoreCloudChatHistory(connection, target, before);
  if (page === 'v1') return 'v1';
  const messages = page.messages;
  // The panel shows the newest rows already: its first click reads past them.
  if (cursor === CLOUD_CHAT_HISTORY_FIRST_CURSOR && page.before !== null) {
    page = await readWebCoreCloudChatHistory(connection, target, page.before);
    if (page === 'v1') return 'v1';
    const shown = new Set(messages.map((message) => message.messageId));
    messages.unshift(
      ...page.messages.filter((message) => !shown.has(message.messageId)),
    );
  }
  return {
    messages,
    nextCursor: page.before === null ? null : `${CORE_CURSOR}${page.before}`,
  };
}

interface ChatStoreHandle {
  getState(): ChatStoreState;
}

/** Bound threads, least recently opened first. */
const threads = new Map<
  string,
  { readonly thread: CloudChatThread; readonly store: ChatStoreHandle }
>();
/** The connection and generation the bound threads read through. */
let boundTo: {
  readonly connection: WebCoreConnection;
  readonly generation: number;
  readonly unsubscribe: () => void;
} | null = null;

let version = 0;
const listeners = new Set<() => void>();
function changed(): void {
  version += 1;
  // Threads bind while a pane renders: tell the other panes afterwards.
  queueMicrotask(() => {
    for (const listener of [...listeners]) listener();
  });
}

/** Re-renders a pane when a thread binds, is evicted or closes. */
export function subscribeWebCoreCloudChatThreads(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function webCoreCloudChatThreadsVersion(): number {
  return version;
}

/**
 * Ends every thread: the connection changed, reconnected or went offline. A
 * reset, so a running turn stays marked until the next thread reads it.
 */
export function closeAllWebCoreCloudChatThreads(): void {
  const open = [...threads.values()];
  threads.clear();
  boundTo?.unsubscribe();
  boundTo = null;
  for (const { thread } of open) thread.close('reset');
  if (open.length > 0) changed();
}

/**
 * Closes the threads of shared chats whose recipient scope went (CAN-6924):
 * the share left the listing, or a reconnect reached a server below
 * revision 6. Closing hands the transcript back before REST hydrates it.
 */
export function releaseUnscopedWebCoreCloudChatThreads(
  scoped: (chatKey: string) => boolean,
): void {
  let released = false;
  for (const [key, { thread }] of threads) {
    if (thread.target.recipient !== true || scoped(key)) continue;
    threads.delete(key);
    thread.close();
    released = true;
  }
  if (released) changed();
}

/** Recipients' chats a binding revoked over each connection (CAN-6924). */
const revokedRecipients = new WeakMap<WebCoreConnection, Set<string>>();

/**
 * Closes a recipient's thread whose share their binding revoked (CAN-6924),
 * and opens none for that chat over `connection` again, reconnects included:
 * the stale listing row still scopes it until the page reloads its listing.
 */
export function revokeWebCoreCloudChatThread(
  connection: WebCoreConnection,
  chatKey: string,
): void {
  const revoked = revokedRecipients.get(connection) ?? new Set<string>();
  revokedRecipients.set(connection, revoked.add(chatKey));
  const entry = threads.get(chatKey);
  if (entry?.thread.target.recipient !== true) return;
  threads.delete(chatKey);
  entry.thread.close();
  changed();
}

/**
 * Binds `chatKey`'s thread afresh over the connection it is on (CAN-6924): a
 * recipient's thread refused as not found reads nothing more, so a share the
 * recheck confirms needs a new one. Only while `refused` is still the chat's
 * thread: one a reconnect replaced stays as it is. Returns the new thread.
 */
export function rebindWebCoreCloudChatThread(
  chatKey: string,
  refused: object,
): CloudChatThread | null {
  const entry = threads.get(chatKey);
  if (entry === undefined || entry.thread !== refused || boundTo === null)
    return null;
  return retainWebCoreCloudChatThread(
    boundTo.connection,
    boundTo.generation,
    entry.thread.target,
    entry.store,
    true,
  );
}

/** `chatKey`'s bound thread, or null (CAN-6924). */
export function currentWebCoreCloudChatThread(
  chatKey: string,
): CloudChatThread | null {
  return threads.get(chatKey)?.thread ?? null;
}

/** `target`'s bound thread, without binding one: a hidden pane's view. */
export function peekWebCoreCloudChatThread(
  target: CloudChatThreadTarget,
  chatStore: ChatStoreHandle,
): CloudChatThread | null {
  const existing = threads.get(target.key);
  return existing !== undefined &&
    existing.store === chatStore &&
    existing.thread.target.workspaceId === target.workspaceId &&
    existing.thread.target.worktreeId === target.worktreeId
    ? existing.thread
    : null;
}

/**
 * The model Auto picked for a send, for the turn timer of the chat's thread
 * (by the chat's external id) to name, as REST's binding does (CAN-6092).
 */
export function noteWebCoreCloudChatAutoRouting(
  chatId: string,
  promptMessageId: string,
  routing: RemoteControlTurnTimerAutoRoutedModel,
): void {
  for (const { thread } of threads.values())
    if (thread.target.chatId === chatId)
      thread.noteAutoRouting(promptMessageId, routing);
}

/**
 * The thread for `target` over `connection`'s `generation`, bound once and
 * kept in a small LRU; null unless the connection is online (and, for a
 * recipient, serves chat-scoped events). A new generation
 * rebinds every thread, and `reread` (the store evicted the transcript)
 * rebinds this one, so each re-reads its authoritative transcript. Threads
 * close as soon as the connection leaves online or reconnects.
 */
export function retainWebCoreCloudChatThread(
  connection: WebCoreConnection,
  generation: number,
  target: CloudChatThreadTarget,
  chatStore: ChatStoreHandle,
  reread: boolean,
): CloudChatThread | null {
  if (connection.getSnapshot().state !== 'online') {
    closeAllWebCoreCloudChatThreads();
    return null;
  }
  if (boundTo?.connection !== connection || boundTo.generation !== generation)
    closeAllWebCoreCloudChatThreads();
  boundTo ??= {
    connection,
    generation,
    unsubscribe: connection.subscribe(() => {
      const now = connection.getSnapshot();
      if (now.state !== 'online' || now.generation !== generation)
        closeAllWebCoreCloudChatThreads();
    }),
  };
  const existing = reread
    ? null
    : peekWebCoreCloudChatThread(target, chatStore);
  if (existing !== null) {
    const entry = threads.get(target.key);
    threads.delete(target.key);
    if (entry !== undefined) threads.set(target.key, entry);
    return existing;
  }
  const previous = threads.get(target.key);
  previous?.thread.close();
  threads.delete(target.key);
  // A recipient's reads name their chat, which an older server refuses: none
  // opens there, and the page moves its binding to REST (CAN-6924).
  if (
    target.recipient === true &&
    ((connection.schemaRevision?.('core.chat.events') ?? 1) <
      CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION ||
      revokedRecipients.get(connection)?.has(target.key) === true)
  ) {
    if (previous !== undefined) changed();
    return null;
  }
  const thread = bindCloudChatThread({
    invoker: connection.invoker,
    target,
    chatStore,
    project: projectWebCoreCloudChatMessages,
    hostOwnsRuntime: true,
    readConversation: () => (conversationReaders.get(target.key) ?? 0) > 0,
    agentWorkEvents: () =>
      (connection.schemaRevision?.('core.chat.events') ?? 1) >=
      CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  });
  threads.set(target.key, { thread, store: chatStore });
  evictHidden();
  changed();
  return thread;
}

/**
 * Stop through `chatKey`'s thread (CAN-6092): it cancels the turn the web
 * core reports running, read now, at the click. Null without a thread. A
 * refusal (that turn no longer runs) is `stale`, which asks the user to try
 * again; `fallback` when the thread knows no running turn, so the binding's
 * interrupt or REST stops it instead.
 */
export function stopWebCoreCloudChatThread(
  chatKey: string,
): Promise<'stopped' | 'stale' | 'failed' | 'fallback'> | null {
  const thread = threads.get(chatKey)?.thread;
  if (thread === undefined) return null;
  return thread.stop().then(
    () => 'stopped' as const,
    (error: unknown) =>
      error instanceof CloudChatStopUnavailableError
        ? ('fallback' as const)
        : error instanceof CoreCoworkRequestError &&
            (error.payload.kind === 'failed_precondition' ||
              error.payload.kind === 'conflict')
          ? ('stale' as const)
          : ('failed' as const),
  );
}

/**
 * Calls `on` with what `read` takes from `chatKey`'s thread, now and as
 * `subscribe` reports it changing, following the thread across rebinds.
 * `gone` reports a thread that closed with none bound after it.
 */
function followThread(
  chatKey: string,
  subscribe: (thread: CloudChatThread, listener: () => void) => () => void,
  emit: (thread: CloudChatThread) => void,
  gone?: () => void,
): () => void {
  let thread: CloudChatThread | undefined;
  let detach = (): void => undefined;
  const follow = (): void => {
    const next = threads.get(chatKey)?.thread;
    if (next === thread) return;
    detach();
    const had = thread !== undefined;
    thread = next;
    detach = (): void => undefined;
    if (next === undefined) {
      if (had) gone?.();
      return;
    }
    detach = subscribe(next, () => emit(next));
    emit(next);
  };
  follow();
  const unsubscribe = subscribeWebCoreCloudChatThreads(follow);
  return () => {
    unsubscribe();
    detach();
  };
}

/**
 * Calls `onIds` with the message ids `chatKey`'s thread holds, now and as
 * they change, following the thread across rebinds (CAN-6509). Never called
 * while no thread is bound, so flag off it never fires.
 */
export function observeWebCoreCloudChatMessageIds(
  chatKey: string,
  onIds: (messageIds: ReadonlySet<string>) => void,
): () => void {
  return followThread(
    chatKey,
    (thread, listener) => thread.subscribeMessageIds(listener),
    (thread) => onIds(thread.getMessageIds()),
  );
}

/** A served entry read for display; null when it lacks a row's facts. */
function queuedEntryOf(entry: CoreChatQueueEntry): WebCoreQueuedEntry | null {
  const {
    clientRequestId,
    messageId,
    queueOrder,
    text,
    promptSource,
    hasAttachments,
  } = entry;
  if (
    clientRequestId === undefined ||
    messageId === undefined ||
    queueOrder === undefined ||
    text === undefined ||
    promptSource === undefined ||
    hasAttachments === undefined
  )
    return null;
  const agentSent =
    entry.agentSent === undefined ? null : parseAgentSentInfo(entry.agentSent);
  const watcherFired =
    entry.watcherFired === undefined
      ? undefined
      : parseChatWatcherFiredInfo(entry.watcherFired);
  return {
    turnId: entry.id,
    clientRequestId,
    messageId,
    queueOrder,
    ...(entry.revision === undefined ? {} : { revision: entry.revision }),
    enqueuedAtMs: entry.enqueuedAtMs,
    text,
    promptSource,
    ...(agentSent === null ? {} : { agentSent }),
    ...(watcherFired === undefined ? {} : { watcherFired }),
    hasAttachments,
    ...(entry.waitingReason === undefined
      ? {}
      : { waitingReason: entry.waitingReason }),
    ...(entry.restartHeldChanges === undefined
      ? {}
      : {
          restartHeldChanges: orderedSettingsHeldChanges(
            entry.restartHeldChanges,
          ),
        }),
    ...(entry.wake === true ? { wake: true as const } : {}),
  };
}

/** The thread's queue for the binding's view; null unless every entry reads. */
function webCoreQueueOf(queue: CloudChatQueue | null): WebCoreQueue | null {
  if (queue === null) return null;
  const entries: WebCoreQueuedEntry[] = [];
  for (const entry of queue.entries) {
    const read = queuedEntryOf(entry);
    if (read === null) return null;
    entries.push(read);
  }
  return {
    sessionId: queue.sessionId,
    stateVersion: queue.stateVersion,
    entries,
  };
}

/**
 * Calls `onQueue` with `chatKey`'s thread's queue, now and as it changes,
 * following the thread across rebinds, and with null once no thread holds
 * it (CAN-6509). Never called while no thread is bound, so flag off it never
 * fires.
 */
export function observeWebCoreCloudChatQueue(
  chatKey: string,
  onQueue: (queue: WebCoreQueue | null) => void,
): () => void {
  return followThread(
    chatKey,
    (thread, listener) => thread.subscribeQueue(listener),
    (thread) => onQueue(webCoreQueueOf(thread.getQueue())),
    () => onQueue(null),
  );
}

/** Chats whose v2 binding reads its conversation from the thread (CAN-6863). */
const conversationReaders = new Map<string, number>();

/**
 * While held, `chatKey`'s thread snapshot reads ask for its v2 conversation,
 * so its binding reads it there rather than over REST (CAN-6863). Returns the
 * release.
 */
export function holdWebCoreCloudChatConversation(chatKey: string): () => void {
  conversationReaders.set(chatKey, (conversationReaders.get(chatKey) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (conversationReaders.get(chatKey) ?? 1) - 1;
    if (left > 0) conversationReaders.set(chatKey, left);
    else conversationReaders.delete(chatKey);
  };
}

/** The conversation `chatKey`'s thread last read, while fresh; null without one. */
export function latestWebCoreCloudChatConversation(
  chatKey: string,
): CloudChatConversation | null {
  return threads.get(chatKey)?.thread.getConversation() ?? null;
}

/**
 * Reads `chatKey`'s snapshot through its thread and resolves with the
 * conversation; null without a thread, or when the read gave none.
 */
export function rereadWebCoreCloudChatConversation(
  chatKey: string,
): Promise<CloudChatConversation | null> {
  return (
    threads.get(chatKey)?.thread.readConversation() ?? Promise.resolve(null)
  );
}

/**
 * A page of `chatKey`'s v2 conversation over the web core (CAN-6924): the
 * snapshot without a cursor, an older history page with one, each the body
 * REST answers. `tooLarge` when one message is over the page's ceiling; null
 * without a thread, on a connection that serves no paging, or when the read
 * fails, and the binding reads it again later.
 */
/**
 * The page's chat scopes over its connection (CAN-6924), set as the page's
 * web core chats change: a chat a page load opens reads its conversation by
 * its own scope before its thread binds.
 */
let pageScopes: {
  readonly connection: WebCoreConnection;
  readonly scopeFor: (
    chatKey: string,
  ) => Pick<CloudChatThreadTarget, 'workspaceId' | 'worktreeId'> | null;
} | null = null;

/** Sets the page's chat scopes, or clears them (null). */
export function setWebCoreCloudChatScopes(next: typeof pageScopes): void {
  pageScopes = next;
}

export async function readWebCoreCloudChatConversationPage(
  chatKey: string,
  cursor?: string,
): Promise<{ readonly page: unknown } | { readonly tooLarge: true } | null> {
  const thread = threads.get(chatKey)?.thread;
  const scope = pageScopes?.scopeFor(chatKey) ?? null;
  const read =
    thread !== undefined && boundTo !== null
      ? { connection: boundTo.connection, target: thread.target }
      : pageScopes !== null && scope !== null
        ? {
            connection: pageScopes.connection,
            target: { ...scope, chatId: cloudExternalIdOf(chatKey) },
          }
        : null;
  const connection = read?.connection;
  if (
    read === null ||
    connection === undefined ||
    connection.getSnapshot().state !== 'online' ||
    connection.serves?.('core.chat.conversation.page') !== true
  )
    return null;
  const { workspaceId, worktreeId, chatId } = read.target;
  const reply = await connection.invoker.request(
    'core.chat.conversation.page',
    {
      scope: { workspaceId, worktreeId },
      chatId,
      ...(cursor === undefined ? {} : { cursor }),
    },
  );
  if (!reply.ok)
    return reply.error.code === 'core.chat.conversation.page.tooLarge'
      ? { tooLarge: true }
      : null;
  return typeof reply.value === 'object' &&
    reply.value !== null &&
    'page' in reply.value
    ? { page: reply.value.page }
    : null;
}

/** Reads the queue of the chat's thread (by its external id) again. */
export function refreshWebCoreCloudChatQueue(chatId: string): void {
  for (const { thread } of threads.values())
    if (thread.target.chatId === chatId) thread.refreshQueue();
}

/**
 * Subscribes to an event of `chatKey`'s thread, following the thread across
 * rebinds; never called while no thread is bound, so flag off it never fires.
 */
function followThreadEvents(
  chatKey: string,
  subscribe: (thread: CloudChatThread) => () => void,
): () => void {
  let thread: CloudChatThread | undefined;
  let detach = (): void => undefined;
  const follow = (): void => {
    const next = threads.get(chatKey)?.thread;
    if (next === thread) return;
    detach();
    thread = next;
    detach = next === undefined ? (): void => undefined : subscribe(next);
  };
  follow();
  const unsubscribe = subscribeWebCoreCloudChatThreads(follow);
  return () => {
    unsubscribe();
    detach();
  };
}

/** Calls `onTurn` with each turn `chatKey`'s thread sees stop running (CAN-6509). */
export function observeWebCoreCloudChatTurnSettled(
  chatKey: string,
  onTurn: (turn: CloudChatSettledTurn) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeTurnSettled(onTurn),
  );
}

/** Calls `onChange` each time `chatKey`'s running turn changes its files (CAN-6924). */
export function observeWebCoreCloudChatFilesChanged(
  chatKey: string,
  onChange: () => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeFilesChanged(onChange),
  );
}

/** Calls `onMeter` with each live answer's meter on `chatKey`'s thread (CAN-6509). */
export function observeWebCoreCloudChatMeters(
  chatKey: string,
  onMeter: (meter: CloudChatMeter) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeMeters(onMeter),
  );
}

/** Calls `onRead` with each newest-page read of `chatKey`'s thread (CAN-6509). */
export function observeWebCoreCloudChatCompactionReads(
  chatKey: string,
  onRead: (read: CloudChatCompactionRead) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeCompactionReads(onRead),
  );
}

/**
 * Calls `onRunning` with whether `chatKey`'s thread runs a turn, now and as it
 * changes, and false once no thread holds it, so the rail marks the chat
 * without REST frames (CAN-6509). Never called while no thread is bound, so
 * flag off it never fires.
 */
export function observeWebCoreCloudChatRunning(
  chatKey: string,
  onRunning: (running: boolean) => void,
): () => void {
  let reported = false;
  const report = (running: boolean): void => {
    if (running === reported) return;
    reported = running;
    onRunning(running);
  };
  return followThread(
    chatKey,
    (thread, listener) => thread.subscribeTurnRunning(listener),
    (thread) => report(thread.isTurnRunning()),
    () => report(false),
  );
}

/**
 * Calls `onChange` as the set of `chatKey`'s thread's unanswered questions
 * changes, so the question cards read again without REST's interaction
 * frames (CAN-6509). A thread that opens with none, or rereads the same, is
 * no change.
 */
export function observeWebCoreCloudChatQuestions(
  chatKey: string,
  onChange: () => void,
): () => void {
  let reported = JSON.stringify([]);
  const report = (
    questions: readonly { readonly requestId: string }[],
  ): void => {
    const key = JSON.stringify(questions.map(({ requestId }) => requestId));
    if (key === reported) return;
    reported = key;
    onChange();
  };
  return followThread(
    chatKey,
    (thread, listener) => thread.subscribeQuestions(listener),
    (thread) => report(thread.getQuestions()),
    () => report([]),
  );
}

/**
 * Calls `onSession` with the Core session and runtime `chatKey`'s thread
 * read, now and as they change, and null once no thread holds it, so the
 * host binds the chat's sends without REST discovery (CAN-6509). Never
 * called while no thread is bound, so flag off it never fires.
 */
export function observeWebCoreCloudChatSession(
  chatKey: string,
  onSession: (session: CloudChatSession | null) => void,
): () => void {
  // Unset, so a first read naming none, or an early close, still reports.
  let reported: CloudChatSession | null | undefined;
  const report = (session: CloudChatSession | null): void => {
    if (session === reported) return;
    reported = session;
    onSession(session);
  };
  return followThread(
    chatKey,
    (thread, listener) => thread.subscribeSession(listener),
    // Not read yet: nothing to report until the thread's first read answers.
    (thread) => {
      const session = thread.getSession();
      if (session !== undefined) report(session);
    },
    () => report(null),
  );
}

/**
 * Calls `onNotFound` with the thread's scope, and the thread, when
 * `chatKey`'s thread is refused as not found.
 */
export function observeWebCoreCloudChatNotFound(
  chatKey: string,
  onNotFound: (scope: string, thread: CloudChatThread) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeNotFound(() =>
      onNotFound(
        `${thread.target.workspaceId}/${thread.target.worktreeId}`,
        thread,
      ),
    ),
  );
}

/**
 * Calls `onChange` at most once per batch of the chat's thread: with no work
 * when its agent tasks changed or its agent work must be read again, else
 * with the agent work it carries, which the host reads only when it does not
 * show it (CAN-6746). Never on attach.
 */
export function observeWebCoreCloudChatAgentTasks(
  chatKey: string,
  onChange: (work?: CloudChatAgentWork) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeAgentWork((update) => {
      if (update.tasksChanged || update.reread) onChange();
      else if (update.work !== undefined) onChange(update.work);
    }),
  );
}

/** The approval stream's first reopen delay; it doubles up to the max. */
const APPROVAL_REOPEN_MS = 1_000;
const APPROVAL_REOPEN_MAX_MS = 30_000;
/** Refusals that no reopen will change. */
const APPROVAL_REFUSALS: ReadonlySet<string> = new Set([
  'unauthenticated',
  'permission_denied',
  'not_found',
  'capability_unavailable',
]);

/**
 * Calls `onChange` when the approval requests of `chatKey`'s chat may have
 * changed, while a thread holds it (CAN-6509): once its
 * `core.approval.request.events` stream opens (for what came before) and at
 * each request or settlement after. It follows the thread across rebinds and
 * resumes a dropped stream from its cursor. Never called while no thread is
 * bound, so flag off it never fires.
 */
export function observeWebCoreCloudChatApprovals(
  chatKey: string,
  onChange: () => void,
): () => void {
  let thread: CloudChatThread | undefined;
  let stop = (): void => undefined;
  const follow = (): void => {
    const next = threads.get(chatKey)?.thread;
    if (next === thread) return;
    stop();
    thread = next;
    const invoker = boundTo?.connection.invoker;
    stop =
      next === undefined || invoker === undefined
        ? (): void => undefined
        : followApprovals(invoker, next.target.chatId, onChange);
  };
  follow();
  const unsubscribe = subscribeWebCoreCloudChatThreads(follow);
  return () => {
    unsubscribe();
    stop();
  };
}

/** Follows one chat's approval events until stopped; returns the stop. */
function followApprovals(
  invoker: CoreCoworkInvoker,
  chatId: string,
  onChange: () => void,
): () => void {
  let stopped = false;
  let stream: CoreCoworkStream | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cursor: unknown = null;
  let delay = APPROVAL_REOPEN_MS;
  const kindOf = (error: unknown): unknown =>
    error instanceof CoreCoworkRequestError
      ? error.payload.kind
      : isRecord(error)
        ? error.kind
        : undefined;
  const refused = (error: unknown): boolean => {
    const kind = kindOf(error);
    return typeof kind === 'string' && APPROVAL_REFUSALS.has(kind);
  };
  // A cursor from another epoch, or one Core reset: re-list and follow from now.
  const forgetStaleCursor = (error: unknown): void => {
    if (kindOf(error) === 'failed_precondition') cursor = null;
  };
  const reopen = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void open();
    }, delay);
    delay = Math.min(delay * 2, APPROVAL_REOPEN_MAX_MS);
  };
  const open = async (): Promise<void> => {
    let opened: CoreCoworkStream;
    try {
      opened = await invoker.openStream('core.approval.request.events', {
        scope: { chatId },
        cursor,
      });
    } catch (error) {
      forgetStaleCursor(error);
      if (!refused(error)) reopen();
      return;
    }
    if (stopped) {
      void opened.close();
      return;
    }
    stream = opened;
    // A request or settlement may have gone by before the open.
    onChange();
    let again = true;
    try {
      for (;;) {
        const next = await opened.next();
        if (stopped || next.done) break;
        const frame = next.value;
        if (!isRecord(frame)) continue;
        if (frame.kind === 'item') {
          if (frame.cursor !== undefined) cursor = frame.cursor;
          delay = APPROVAL_REOPEN_MS;
          onChange();
          continue;
        }
        if (frame.kind === 'end') {
          forgetStaleCursor(frame.error);
          again = !refused(frame.error);
          break;
        }
      }
    } catch {
      // Reopened below.
    } finally {
      void opened.close();
      if (stream === opened) stream = null;
      if (again) reopen();
    }
  };
  void open();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    void stream?.close();
  };
}

/** Shown panes' chats, by pane count: their threads are never evicted. */
const pins = new Map<string, number>();
/** Chats whose binding waits for their thread, with no REST (CAN-7248): never evicted. */
const kept = new Set<string>();
const evictable = (key: string): boolean => !pins.has(key) && !kept.has(key);

/**
 * Closes the oldest hidden threads over the limit. As a reset: a turn the
 * thread saw run stays marked interrupted, so a hidden pane whose Explorer
 * shows again still counts it as running and rebinds it, and the next thread
 * settles it (CAN-10298).
 */
function evictHidden(): boolean {
  let hidden = [...threads.keys()].filter(evictable).length;
  let evicted = false;
  for (const [key, oldest] of threads) {
    if (hidden <= WEB_CORE_CLOUD_CHAT_THREAD_LIMIT) break;
    if (!evictable(key)) continue;
    oldest.thread.close('reset');
    threads.delete(key);
    hidden -= 1;
    evicted = true;
  }
  return evicted;
}

/** Keeps `chatKey`'s thread while a pane shows it; returns the release. */
export function pinWebCoreCloudChatThread(chatKey: string): () => void {
  const pinned = pins.has(chatKey);
  pins.set(chatKey, (pins.get(chatKey) ?? 0) + 1);
  // The shown set decides which chats keep a REST binding (CAN-6092).
  if (!pinned) {
    shown = new Set(pins.keys());
    changed();
  }
  return () => {
    const count = (pins.get(chatKey) ?? 1) - 1;
    if (count > 0) pins.set(chatKey, count);
    else pins.delete(chatKey);
    if (count <= 0) shown = new Set(pins.keys());
    if (evictHidden() || count <= 0) changed();
  };
}

/**
 * Marks `chatKey` as a chat whose binding waits for its web core thread, with
 * no REST stream (CAN-7248), even with no pane showing it (a send in flight,
 * the route chat): its thread is kept past the LRU. Returns the release.
 */
export function keepWebCoreCloudChatThread(chatKey: string): () => void {
  kept.add(chatKey);
  return () => {
    kept.delete(chatKey);
    if (evictHidden()) changed();
  };
}

let shown: ReadonlySet<string> = new Set();

/** The chats a pane shows; a new set on each change (`useSyncExternalStore`). */
export function shownWebCoreCloudChats(): ReadonlySet<string> {
  return shown;
}
