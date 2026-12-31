import 'server-only';
import {
  CORE_CHAT_LIVE_STREAM_DEFINITIONS,
  type CanopyStreamCursor,
  type CoreChatLiveEventsItem,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import { textOfConversationContent } from '@/lib/cloud/conversation-content';
import { parseWireFrame } from '@/lib/cloud/core-wire';
import { loggerFor } from '@/lib/logger';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { jsonObject, sseFrames } from '@/lib/web-core/events';
import {
  defineWebCoreStream,
  refuse,
  WebCoreError,
  type WebCoreDomainOperation,
  type WebCoreStreamFrame,
  type WebCoreStreamStart,
} from '@/lib/web-core/operations';

const LIVE = CORE_CHAT_LIVE_STREAM_DEFINITIONS['core.chat.live.events'];
type LiveParams = z.output<typeof LIVE.params>;

const log = loggerFor('web-core');

export const CHAT_LIVE_CURSOR_EPOCH = 'web-core-chat-live-1';
export const LIVE_FLUSH_MS = 100;
export const LIVE_FILES_MS = 2_000;
export const LIVE_QUIET_MS = 50;
export const LIVE_OPEN_MS = 1_000;
export const LIVE_ERROR_SETTLE_MS = 5_000;
const MAX_IN_FLIGHT = 1024;
const FINISHED_RECHECK_MS = 500;
const FINISHED_RECHECKS = 10;

export interface LiveChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface LiveTurn {
  readonly turnId: string;
  readonly sourceKey: string;
  readonly promptMessageId: string | null;
  readonly resume: string;
  readonly startedAt?: string;
}

export interface LiveChat {
  readonly recheck?: () => Promise<boolean>;
  turn(): Promise<LiveTurn | null>;
  events(
    resume: string,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array> | null>;
}

export interface LiveChatSources {
  chat(session: WebCoreSession, scope: LiveChatScope): Promise<LiveChat | null>;
}

const chatNotFound = (): WebCoreError =>
  refuse('not_found', 'The chat was not found.', {
    code: 'core.chat.notFound',
  });

const conversationV1 = (): WebCoreError =>
  refuse(
    'capability_unavailable',
    'Conversation v1 chats have no live output.',
    { details: { reason: 'conversation_v1' } },
  );

function pauseUnlessRefused(error: unknown): void {
  if (error instanceof WebCoreError && error.payload.retry.kind === 'never')
    throw error;
  log.warn('web core live output unavailable', { error });
}

const executionOf = (turn: LiveTurn): string =>
  `${turn.turnId}\u0000${turn.sourceKey}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function committedReply(
  data: unknown,
): { id: string; text: string; reasoning?: string } | null {
  if (!isRecord(data)) return null;
  const { assistantMessageId: id, message } = data;
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > 512 ||
    !isRecord(message) ||
    message.id !== id ||
    message.role !== 'ASSISTANT'
  )
    return null;
  const { thinking } = message;
  const reasoning =
    isRecord(thinking) &&
    thinking.reasoningTextAvailable === true &&
    typeof thinking.reasoningText === 'string' &&
    thinking.reasoningText.length > 0
      ? thinking.reasoningText
      : undefined;
  return {
    id,
    text: textOfConversationContent(message.content),
    ...(reasoning === undefined ? {} : { reasoning }),
  };
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

async function open(
  sources: LiveChatSources,
  session: WebCoreSession,
  params: LiveParams,
): Promise<WebCoreStreamStart> {
  if ((await sources.chat(session, params.scope)) === null)
    throw conversationV1();
  const cursor = params.cursor ?? null;
  const accepted =
    cursor !== null &&
    cursor.daemonEpoch === CHAT_LIVE_CURSOR_EPOCH &&
    Number.isSafeInteger(cursor.sequence)
      ? cursor
      : null;
  return {
    from: {
      daemonEpoch: CHAT_LIVE_CURSOR_EPOCH,
      sequence: Math.max(
        accepted?.sequence ?? 0,
        (Date.now() - LIVE_FILES_MS) * 1000,
      ),
    },
    acceptedCursor: accepted,
    maxInFlight: MAX_IN_FLIGHT,
  };
}

interface Reply {
  readonly turn: LiveTurn;
  text: string;
  reasoning: string;
  sentText: number;
  sentReasoning: number;
  opened: boolean;
  started: boolean;
}

type Settled = { readonly kind: 'finished' | 'reattach' | 'replaced' };

interface LiveTool {
  readonly toolName: string;
  readonly input: string;
  readonly textOffset: number;
  readonly result?: { readonly output: string; readonly isError: boolean };
}

const TICK: unique symbol = Symbol('tick');

interface FilesWindow {
  sentAt: number;
  changed: boolean;
}
const filesSent = new WeakMap<AbortSignal, FilesWindow>();

async function* frames(
  sources: LiveChatSources,
  context: {
    readonly session: WebCoreSession;
    readonly params: unknown;
    readonly from: CanopyStreamCursor;
    readonly signal: AbortSignal;
  },
): AsyncGenerator<WebCoreStreamFrame> {
  const stored = LIVE.params.safeParse(context.params);
  if (!stored.success)
    throw refuse('internal', 'The subscription params are unreadable.');
  const { scope } = stored.data;
  const revision = stored.data.revision ?? 1;
  const { signal } = context;
  const files = filesSent.get(signal) ?? {
    sentAt: Math.min(context.from.sequence / 1000, Date.now()),
    changed: false,
  };
  filesSent.set(signal, files);
  let sequence = context.from.sequence;
  let ready: (() => Promise<void>) | undefined;
  const item = (body: CoreChatLiveEventsItem): WebCoreStreamFrame => {
    sequence = Math.max(sequence + 1, Date.now() * 1000);
    const occurredAt = new Date().toISOString();
    return {
      kind: 'item',
      cursor: { daemonEpoch: CHAT_LIVE_CURSOR_EPOCH, sequence },
      itemId: `live:${String(sequence)}`,
      occurredAt,
      ...(ready === undefined ? {} : { ready }),
      item: body,
    };
  };
  const finished = new Set<string>();
  let rechecks = 0;
  while (!signal.aborted) {
    let chat: LiveChat | null;
    let turn: LiveTurn | null;
    try {
      chat = await sources.chat(context.session, scope);
      if (chat === null) throw conversationV1();
      const { recheck } = chat;
      ready =
        recheck === undefined
          ? undefined
          : async (): Promise<void> => {
              if (!(await recheck())) throw chatNotFound();
            };
      turn = await chat.turn();
    } catch (error) {
      pauseUnlessRefused(error);
      return;
    }
    if (signal.aborted) return;
    if (turn !== null && finished.has(executionOf(turn))) {
      if (rechecks < FINISHED_RECHECKS) {
        rechecks += 1;
        await pause(FINISHED_RECHECK_MS, signal);
        continue;
      }
      turn = null;
    }
    rechecks = 0;
    if (turn === null) {
      yield item({ kind: 'idle', chatId: scope.chatId });
      yield { kind: 'end', outcome: 'completed', error: null };
      return;
    }
    const attach = new AbortController();
    const abort = (): void => attach.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      let body: ReadableStream<Uint8Array> | null;
      try {
        body = await chat.events(turn.resume, attach.signal);
      } catch (error) {
        pauseUnlessRefused(error);
        return;
      }
      if (body === null) return;
      const reply: Reply = {
        turn,
        text: '',
        reasoning: '',
        sentText: 0,
        sentReasoning: 0,
        opened: false,
        started: false,
      };
      const source = chat;
      const running = async (): Promise<boolean> => {
        try {
          return (await source.turn())?.turnId === reply.turn.turnId;
        } catch (error) {
          pauseUnlessRefused(error);
          return true;
        }
      };
      const settled = yield* follow(
        reply,
        body,
        scope.chatId,
        signal,
        item,
        abort,
        running,
        revision,
        files,
      );
      if (signal.aborted || settled.kind === 'reattach') return;
      if (settled.kind === 'finished') files.changed = false;
      finished.add(executionOf(turn));
    } finally {
      signal.removeEventListener('abort', abort);
      attach.abort();
    }
  }
}

async function within<T>(
  pending: Promise<T>,
  ms: number | null,
  signal: AbortSignal,
): Promise<T | typeof TICK> {
  const stop = new AbortController();
  const relay = (): void => stop.abort();
  signal.addEventListener('abort', relay, { once: true });
  try {
    return await Promise.race([
      pending,
      new Promise<typeof TICK>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          resolve(TICK);
        };
        const timer = ms === null ? undefined : setTimeout(done, ms);
        stop.signal.addEventListener('abort', done, { once: true });
        if (signal.aborted) done();
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', relay);
    stop.abort();
  }
}

async function* follow(
  reply: Reply,
  body: ReadableStream<Uint8Array>,
  chatId: string,
  signal: AbortSignal,
  item: (body: CoreChatLiveEventsItem) => WebCoreStreamFrame,
  release: () => void,
  running: () => Promise<boolean>,
  revision: number,
  files: FilesWindow,
): AsyncGenerator<WebCoreStreamFrame, Settled> {
  const { turn } = reply;
  const revised = revision >= 2;
  const filesAt = (): number | null =>
    reply.opened && files.changed ? files.sentAt + LIVE_FILES_MS : null;
  function* sendFiles(): Generator<WebCoreStreamFrame> {
    const at = filesAt();
    if (at === null || Date.now() < at) return;
    files.changed = false;
    yield item({ kind: 'files', chatId });
    files.sentAt = Date.now();
  }
  const tools = new Map<string, LiveTool>();
  const early = new Map<string, NonNullable<LiveTool['result']>>();
  const unsent = new Set<string>();
  function* sendTools(): Generator<WebCoreStreamFrame> {
    for (const toolUseId of unsent) {
      const tool = tools.get(toolUseId);
      if (tool !== undefined)
        yield item({
          kind: 'tool',
          chatId,
          turnId: turn.turnId,
          toolUseId,
          ...tool,
        });
    }
    unsent.clear();
  }
  const whole = (
    state: 'streaming' | 'finished',
    finishReason?: string,
    messageId?: string,
  ): WebCoreStreamFrame => {
    reply.opened = true;
    reply.sentText = reply.text.length;
    reply.sentReasoning = reply.reasoning.length;
    return item({
      kind: 'turn',
      chatId,
      turnId: turn.turnId,
      promptMessageId: turn.promptMessageId,
      text: reply.text,
      reasoning: reply.reasoning,
      state,
      ...(finishReason === undefined ? {} : { finishReason }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(revised && turn.startedAt !== undefined
        ? { startedAt: turn.startedAt }
        : {}),
    });
  };
  const flush = (): WebCoreStreamFrame => {
    lastSentAt = Date.now();
    if (!reply.opened) return whole('streaming');
    const appended = item({
      kind: 'append',
      chatId,
      turnId: turn.turnId,
      textOffset: reply.sentText,
      text: reply.text.slice(reply.sentText),
      reasoningOffset: reply.sentReasoning,
      reasoning: reply.reasoning.slice(reply.sentReasoning),
    });
    reply.sentText = reply.text.length;
    reply.sentReasoning = reply.reasoning.length;
    return appended;
  };
  const dirty = (): boolean =>
    reply.text.length > reply.sentText ||
    reply.reasoning.length > reply.sentReasoning;
  const attachedAt = Date.now();
  let lastFrameAt = attachedAt;
  let lastSentAt = 0;
  let erroredAt: number | null = null;
  const flushAt = (): number | null => {
    if (!reply.opened)
      return Math.min(lastFrameAt + LIVE_QUIET_MS, attachedAt + LIVE_OPEN_MS);
    return dirty() ? lastSentAt + LIVE_FLUSH_MS : null;
  };
  const checkAt = (): number | null =>
    erroredAt === null ? null : erroredAt + LIVE_ERROR_SETTLE_MS;
  const due = (): number | null => {
    const times = [flushAt(), checkAt(), filesAt()].filter((at) => at !== null);
    return times.length > 0 ? Math.min(...times) : null;
  };
  const iterator = sseFrames(body);
  let pending: ReturnType<typeof iterator.next> | null = null;
  try {
    while (!signal.aborted) {
      pending ??= iterator.next();
      const at = due();
      const next = await within(
        pending,
        at === null ? null : Math.max(0, at - Date.now()),
        signal,
      );
      if (signal.aborted) return { kind: 'reattach' };
      if (next === TICK) {
        const check = checkAt();
        if (check !== null && Date.now() >= check) {
          erroredAt = Date.now();
          if (!(await running())) {
            release();
            yield whole('finished', 'error');
            yield* sendTools();
            return { kind: 'finished' };
          }
        }
        const flushDue = flushAt();
        if (flushDue !== null && Date.now() >= flushDue) yield flush();
        if (reply.opened) yield* sendTools();
        yield* sendFiles();
        continue;
      }
      pending = null;
      if (next.done) return { kind: 'reattach' };
      lastFrameAt = Date.now();
      const frame = next.value;
      if (frame.event === 'conversation.recovery_required')
        return { kind: 'reattach' };
      const data = jsonObject(frame.data) ?? undefined;
      if (
        revision >= 3 &&
        (frame.event === 'artifact.created' ||
          (frame.event === 'harness.event' &&
            (data?.kind === 'fileChange' || data?.kind === 'file-change')))
      )
        files.changed = true;
      const wire = parseWireFrame(frame.event ?? '', data);
      if (
        wire.type === 'message.start' ||
        wire.type === 'message.delta' ||
        wire.type === 'message.reasoning' ||
        wire.type === 'message.finish'
      ) {
        if (wire.taskId !== undefined) continue;
        if (wire.sourceKey !== undefined && wire.sourceKey !== turn.sourceKey) {
          if (wire.type !== 'message.start') continue;
          release();
          yield whole('finished');
          yield* sendTools();
          return { kind: 'replaced' };
        }
      }
      switch (wire.type) {
        case 'message.start':
          if (wire.role !== 'assistant') break;
          if (reply.started && reply.text.length > 0) reply.text += '\n\n';
          reply.started = true;
          break;
        case 'message.delta':
          reply.started = true;
          reply.text += wire.textDelta;
          break;
        case 'message.reasoning':
          reply.reasoning += wire.reasoningDelta;
          break;
        case 'message.finish': {
          const committed = committedReply(data);
          const text =
            committed !== null && committed.text.length > 0
              ? committed.text
              : wire.finalText;
          const reasoning = committed?.reasoning ?? wire.reasoningText;
          if (text !== undefined) reply.text = text;
          if (reasoning !== undefined) reply.reasoning = reasoning;
          const finishReason = (
            wire.finishReason ?? (erroredAt === null ? undefined : 'error')
          )?.slice(0, 64);
          release();
          yield whole('finished', finishReason, committed?.id);
          yield* sendTools();
          return { kind: 'finished' };
        }
        case 'tool.call':
        case 'tool.result': {
          if (!revised) break;
          const part = wire.type === 'tool.call' ? wire.call : wire.result;
          const id = part.toolCallId;
          if (
            part.taskId !== undefined ||
            (part.sourceKey ?? turn.sourceKey) !== turn.sourceKey ||
            id === undefined ||
            id.length > 512
          )
            break;
          const known = tools.get(id);
          if (wire.type === 'tool.call') {
            if (known !== undefined) break;
            const result = early.get(id);
            early.delete(id);
            tools.set(id, {
              toolName: wire.call.toolName.slice(0, 512) || 'tool',
              input: wire.call.input,
              textOffset: reply.text.length,
              ...(result === undefined ? {} : { result }),
            });
          } else {
            const result = {
              output: wire.result.output,
              isError: wire.result.isError,
            };
            if (known === undefined) {
              early.set(id, result);
              break;
            }
            if (
              known.result?.output === result.output &&
              known.result.isError === result.isError
            )
              break;
            tools.set(id, { ...known, result });
          }
          unsent.add(id);
          break;
        }
        case 'error':
          erroredAt ??= Date.now();
          break;
        default:
          break;
      }
      if (reply.opened && dirty() && Date.now() - lastSentAt >= LIVE_FLUSH_MS)
        yield flush();
      if (reply.opened && unsent.size > 0) {
        if (dirty()) yield flush();
        yield* sendTools();
      }
      yield* sendFiles();
    }
    return { kind: 'reattach' };
  } finally {
    pending?.catch(() => undefined);
    void iterator.return(undefined).catch(() => undefined);
  }
}

export const WEB_CORE_CHAT_LIVE_HANDLERS = { open, frames };

function readTurn(
  activeExecution: unknown,
  resume: string,
  turns: unknown,
): LiveTurn | null {
  if (typeof activeExecution !== 'object' || activeExecution === null)
    return null;
  const turnId: unknown = Reflect.get(activeExecution, 'turnId');
  const sourceKey: unknown = Reflect.get(activeExecution, 'sourceKey');
  const prompt: unknown = Reflect.get(activeExecution, 'userMessageId');
  if (
    typeof turnId !== 'string' ||
    turnId.length === 0 ||
    turnId.length > 512 ||
    typeof sourceKey !== 'string' ||
    sourceKey.length === 0
  )
    return null;
  const listed: readonly unknown[] = Array.isArray(turns) ? turns : [];
  const own = listed.find((each) => isRecord(each) && each.turnId === turnId);
  const startedAt = isRecord(own) ? own.startedAt : undefined;
  return {
    turnId,
    sourceKey,
    promptMessageId:
      typeof prompt === 'string' && prompt.length > 0 && prompt.length <= 512
        ? prompt
        : null,
    resume,
    ...(typeof startedAt === 'string' && Number.isFinite(Date.parse(startedAt))
      ? { startedAt: new Date(startedAt).toISOString() }
      : {}),
  };
}

export const CLOUD_CHAT_LIVE: LiveChatSources = {
  async chat(session, scope) {
    const [
      { chatInScope, translated },
      { CoreApiError, getCoreFacade },
      { loadOwnedConversationSnapshot },
      { conversationRouteError },
      { isCloudAgentTasksEnabledForChat },
      { chatViewerRecheck },
    ] = await Promise.all([
      import('@/lib/web-core/chat'),
      import('@/lib/agentic-core/core-facade'),
      import('@/lib/cloud/cloud-conversation-service'),
      import('@/lib/cloud/conversation-route-error'),
      import('@/lib/feature-flags/cloud-agent-tasks'),
      import('@/lib/web-core/events'),
    ]);
    const { chat, actor } = await chatInScope(
      session,
      scope,
      scope.chatId,
      'VIEW',
    );
    if (chat.protocolVersion !== 2) return null;
    const agentTasks = await isCloudAgentTasksEnabledForChat(chat);
    const recheck = await chatViewerRecheck(session, actor);
    return {
      ...(recheck === null ? {} : { recheck }),
      async turn() {
        const { snapshot } = await loadOwnedConversationSnapshot(chat, {
          limit: 1,
          activity: false,
        }).catch((error: unknown) =>
          translated(error, false, conversationRouteError),
        );
        return readTurn(
          snapshot.activeExecution,
          snapshot.streamResume,
          snapshot.turns,
        );
      },
      async events(resume, signal) {
        try {
          const response = await getCoreFacade().streamEvents(
            chat.accountId,
            chat.coreAgentSessionId,
            { lastEventId: resume, signal, agentTasks },
          );
          return response.body;
        } catch (error) {
          if (!(error instanceof CoreApiError)) return null;
          if (error.status === 404) throw chatNotFound();
          if (error.status === 429 || error.status >= 500) return null;
          throw refuse('internal', 'The chat event stream was refused.');
        }
      },
    };
  },
};

export const WEB_CORE_CHAT_LIVE_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.chat.live.events': defineWebCoreStream(
    'core.chat.live.events',
    LIVE,
    ({ session, params }) => open(CLOUD_CHAT_LIVE, session, params),
    (context) => frames(CLOUD_CHAT_LIVE, context),
    isRealtimeStreamEnabled,
  ),
};
