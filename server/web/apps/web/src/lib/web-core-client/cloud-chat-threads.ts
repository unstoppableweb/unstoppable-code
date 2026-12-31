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

export const WEB_CORE_CLOUD_CHAT_THREAD_LIMIT = 8;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ROLES: ReadonlySet<unknown> = new Set(['user', 'assistant', 'system']);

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
          REMOTE_CONTROL_CHAT_UNBOUNDED_LIMITS,
        ),
      );
    },
  });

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

export const CLOUD_CHAT_HISTORY_FIRST_CURSOR = '50';
const CORE_CURSOR = 'core:';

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

const threads = new Map<
  string,
  { readonly thread: CloudChatThread; readonly store: ChatStoreHandle }
>();
let boundTo: {
  readonly connection: WebCoreConnection;
  readonly generation: number;
  readonly unsubscribe: () => void;
} | null = null;

let version = 0;
const listeners = new Set<() => void>();
function changed(): void {
  version += 1;
  queueMicrotask(() => {
    for (const listener of [...listeners]) listener();
  });
}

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

export function closeAllWebCoreCloudChatThreads(): void {
  const open = [...threads.values()];
  threads.clear();
  boundTo?.unsubscribe();
  boundTo = null;
  for (const { thread } of open) thread.close('reset');
  if (open.length > 0) changed();
}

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

const revokedRecipients = new WeakMap<WebCoreConnection, Set<string>>();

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

export function currentWebCoreCloudChatThread(
  chatKey: string,
): CloudChatThread | null {
  return threads.get(chatKey)?.thread ?? null;
}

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

export function noteWebCoreCloudChatAutoRouting(
  chatId: string,
  promptMessageId: string,
  routing: RemoteControlTurnTimerAutoRoutedModel,
): void {
  for (const { thread } of threads.values())
    if (thread.target.chatId === chatId)
      thread.noteAutoRouting(promptMessageId, routing);
}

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

const conversationReaders = new Map<string, number>();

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

export function latestWebCoreCloudChatConversation(
  chatKey: string,
): CloudChatConversation | null {
  return threads.get(chatKey)?.thread.getConversation() ?? null;
}

export function rereadWebCoreCloudChatConversation(
  chatKey: string,
): Promise<CloudChatConversation | null> {
  return (
    threads.get(chatKey)?.thread.readConversation() ?? Promise.resolve(null)
  );
}

let pageScopes: {
  readonly connection: WebCoreConnection;
  readonly scopeFor: (
    chatKey: string,
  ) => Pick<CloudChatThreadTarget, 'workspaceId' | 'worktreeId'> | null;
} | null = null;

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

export function refreshWebCoreCloudChatQueue(chatId: string): void {
  for (const { thread } of threads.values())
    if (thread.target.chatId === chatId) thread.refreshQueue();
}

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

export function observeWebCoreCloudChatTurnSettled(
  chatKey: string,
  onTurn: (turn: CloudChatSettledTurn) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeTurnSettled(onTurn),
  );
}

export function observeWebCoreCloudChatFilesChanged(
  chatKey: string,
  onChange: () => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeFilesChanged(onChange),
  );
}

export function observeWebCoreCloudChatMeters(
  chatKey: string,
  onMeter: (meter: CloudChatMeter) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeMeters(onMeter),
  );
}

export function observeWebCoreCloudChatCompactionReads(
  chatKey: string,
  onRead: (read: CloudChatCompactionRead) => void,
): () => void {
  return followThreadEvents(chatKey, (thread) =>
    thread.subscribeCompactionReads(onRead),
  );
}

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

export function observeWebCoreCloudChatSession(
  chatKey: string,
  onSession: (session: CloudChatSession | null) => void,
): () => void {
  let reported: CloudChatSession | null | undefined;
  const report = (session: CloudChatSession | null): void => {
    if (session === reported) return;
    reported = session;
    onSession(session);
  };
  return followThread(
    chatKey,
    (thread, listener) => thread.subscribeSession(listener),
    (thread) => {
      const session = thread.getSession();
      if (session !== undefined) report(session);
    },
    () => report(null),
  );
}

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

const APPROVAL_REOPEN_MS = 1_000;
const APPROVAL_REOPEN_MAX_MS = 30_000;
const APPROVAL_REFUSALS: ReadonlySet<string> = new Set([
  'unauthenticated',
  'permission_denied',
  'not_found',
  'capability_unavailable',
]);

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

const pins = new Map<string, number>();
const kept = new Set<string>();
const evictable = (key: string): boolean => !pins.has(key) && !kept.has(key);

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

export function pinWebCoreCloudChatThread(chatKey: string): () => void {
  const pinned = pins.has(chatKey);
  pins.set(chatKey, (pins.get(chatKey) ?? 0) + 1);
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

export function keepWebCoreCloudChatThread(chatKey: string): () => void {
  kept.add(chatKey);
  return () => {
    kept.delete(chatKey);
    if (evictHidden()) changed();
  };
}

let shown: ReadonlySet<string> = new Set();

export function shownWebCoreCloudChats(): ReadonlySet<string> {
  return shown;
}
