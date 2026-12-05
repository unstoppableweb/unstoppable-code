// ---------------------------------------------------------------------------
// `core.chat.live.events` (CAN-5984): one cloud chat's provisional reply as
// Agentic Core streams it, for clients that read the web core.
//
// Live output is not the transcript: nothing here writes the cloud chat feed,
// and `core.chat.events` revisions never move for it. Each attach reads the
// chat's Core snapshot and, while a turn runs, reads Core's event stream from
// the snapshot's `streamResume`, which replays the turn's reply from its
// start. So every attach rebuilds the whole reply: it opens with one `turn`
// item carrying all of it, then `append` items (at most one per
// LIVE_FLUSH_MS) at the lengths the client holds, then a finished `turn`. A
// queued next turn follows in the same stream; when none runs it yields
// `idle` and completes, so a stream never outlives the turns it shows.
// Revision 3 also sends a `files` item, at most one per LIVE_FILES_MS, when
// the turn changes files or makes an artifact (CAN-6924).
//
// Cursors only order items: each run numbers them from the wall clock, above
// anything an earlier run sent, and a client never needs one to resume.
// Access is the chat's VIEW, checked on every run and before every attach;
// a shared chat's viewer is rechecked before each item, as their
// `core.chat.events` items are (CAN-6924). Revocation ends the connection's
// push stream, which aborts the run and its Core read.
// ---------------------------------------------------------------------------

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
/** The longest a change waits before it is sent. */
export const LIVE_FLUSH_MS = 100;
/**
 * The least time between two `files` items: each one makes the client read
 * its files and restart a mention search, which must get time to land.
 */
export const LIVE_FILES_MS = 2_000;
/** A reattach's replay counts as done once Core is quiet this long. */
export const LIVE_QUIET_MS = 50;
/** The opening item waits no longer than this for the replay to end. */
export const LIVE_OPEN_MS = 1_000;
/**
 * How long a root `error` frame waits for the turn's finish before the
 * snapshot is asked whether the turn still runs: Core may send the error
 * before its finish, or instead of one.
 */
export const LIVE_ERROR_SETTLE_MS = 5_000;
const MAX_IN_FLIGHT = 1024;
/** How long a snapshot may still name a turn this run saw finish. */
const FINISHED_RECHECK_MS = 500;
const FINISHED_RECHECKS = 10;

export interface LiveChatScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** The turn a chat's snapshot says is running. */
export interface LiveTurn {
  readonly turnId: string;
  /** Core's turn namespace, which the turn's stream frames carry. */
  readonly sourceKey: string;
  readonly promptMessageId: string | null;
  /** Core's stream position just after the turn's `message.start`. */
  readonly resume: string;
  /** When the turn started, as Core's turn names it. */
  readonly startedAt?: string;
}

export interface LiveChat {
  /** A shared chat viewer's access recheck, run before each item is sent. */
  readonly recheck?: () => Promise<boolean>;
  /** The running turn, or null when none runs. */
  turn(): Promise<LiveTurn | null>;
  /**
   * Core's event stream from `resume`, or null while Core is unavailable
   * (the pump resumes later). Typed refusals are terminal.
   */
  events(
    resume: string,
    signal: AbortSignal,
  ): Promise<ReadableStream<Uint8Array> | null>;
}

export interface LiveChatSources {
  /**
   * The chat when the caller may view it in `scope` (a typed not_found
   * otherwise), or null for a conversation v1 chat.
   */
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

/**
 * A final refusal ends the stream; anything else, a retryable one included
 * (Core answering 429 or 5xx), pauses it until the pump resumes it.
 */
function pauseUnlessRefused(error: unknown): void {
  if (error instanceof WebCoreError && error.payload.retry.kind === 'never')
    throw error;
  log.warn('web core live output unavailable', { error });
}

/** One execution of a turn: a replacement execution has another source. */
const executionOf = (turn: LiveTurn): string =>
  `${turn.turnId}\u0000${turn.sourceKey}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A protocol v2 finish's committed reply (`assistantMessageId` and the
 * canonical `message`), or null on a legacy finish.
 */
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
  // One files window back, so a fresh run's first files item goes out at once.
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

/** What the client holds of one turn's reply, and what it was last sent. */
interface Reply {
  readonly turn: LiveTurn;
  text: string;
  reasoning: string;
  sentText: number;
  sentReasoning: number;
  /** Whether the client holds the turn at all (a `turn` item went out). */
  opened: boolean;
  /** Whether a root `message.start` was seen, for the next one's separator. */
  started: boolean;
}

/**
 * How an attach ended: its execution finished, Core's stream closed (pause
 * and attach again), or a replacement execution of the turn began on the
 * stream (attach to it at once).
 */
type Settled = { readonly kind: 'finished' | 'reattach' | 'replaced' };

/** One of the running turn's tool calls, as a revision 2 `tool` item has it. */
interface LiveTool {
  readonly toolName: string;
  readonly input: string;
  readonly textOffset: number;
  readonly result?: { readonly output: string; readonly isError: boolean };
}

const TICK: unique symbol = Symbol('tick');

/**
 * Per pump (one signal across its runs): when the last files item went out,
 * and whether a file change or artifact waits for the next one, so a pending
 * change survives a replacement execution, whose stream does not replay it.
 */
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
  // Core replays the turn on every attach, so a change sent just before a
  // pause must not go out again inside the window. The pump resumes a paused
  // run with the same signal, which keeps the last files item's time. A new
  // pump starts from the acknowledged cursor and takes its item's send time
  // (each cursor is one, in microseconds); a skewed clock can only delay a
  // send.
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
      // Every attach checks access again; a viewer's items, each time.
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
      // The snapshot has not caught up with the finish this run saw: never
      // replay a finished turn.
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
          // A typed refusal ends the stream; otherwise keep reading.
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
      // Core closed mid-turn (its own lifetime): pause, so the pump's
      // backoff resumes this run and the next attach rebuilds the reply.
      if (signal.aborted || settled.kind === 'reattach') return;
      // The turn-end refresh covers a change still pending at its end.
      if (settled.kind === 'finished') files.changed = false;
      // A replaced execution writes no more either.
      finished.add(executionOf(turn));
    } finally {
      // The Core read ends before anything else is sent, so a subscription
      // its client released holds no Core stream once its turn ends.
      signal.removeEventListener('abort', abort);
      attach.abort();
    }
  }
}

/**
 * Resolves with `pending`'s result, or with TICK after `ms` (never when
 * null) or once `signal` aborts; the timer never outlives the race.
 */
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

/**
 * Reads one attach of Core's stream into items until the turn settles, the
 * stream ends (reattach), or `signal` aborts. The opening `turn` waits for
 * the replay burst to go quiet, so a reattach sends the reply whole instead
 * of shrinking it to its first replayed delta.
 */
async function* follow(
  reply: Reply,
  body: ReadableStream<Uint8Array>,
  chatId: string,
  signal: AbortSignal,
  item: (body: CoreChatLiveEventsItem) => WebCoreStreamFrame,
  /** Ends the Core read; called before a turn's last item goes out. */
  release: () => void,
  /** Whether the chat's snapshot still names this turn as running. */
  running: () => Promise<boolean>,
  /** The revision the client asked for: 2 adds the turn's start and its tools, 3 files items. */
  revision: number,
  /** The pump's files window, kept across attaches and replacements. */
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
    // Set after the pump delivered it: it asks for the next frame only then.
    files.sentAt = Date.now();
  }
  /** The turn's own tool calls by id, in the order they came (revision 2). */
  const tools = new Map<string, LiveTool>();
  /** Results that came before their call. */
  const early = new Map<string, NonNullable<LiveTool['result']>>();
  /** Tools changed since they were last sent. */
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
  /** When Core sent a root `error` with no finish yet. */
  let erroredAt: number | null = null;
  /** When the next item is due, or null while nothing waits to be sent. */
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
          // Asked again every LIVE_ERROR_SETTLE_MS until a finish arrives.
          erroredAt = Date.now();
          if (!(await running())) {
            // The turn failed with no finish: what it wrote is final.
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
      // Any file change or artifact, a subagent's too: the wire parser keeps
      // only the harness kinds a chat shows, so read the raw kind.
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
        // Agent task frames are not this reply.
        if (wire.taskId !== undefined) continue;
        if (wire.sourceKey !== undefined && wire.sourceKey !== turn.sourceKey) {
          // Another execution began on this stream (the next turn, or a
          // replacement of this one): read the snapshot again and follow it.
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
          // The committed reply is authoritative; the legacy fields stand in.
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
          // A subagent's tools are its task's, and another execution's are
          // not this reply's. A call with no id cannot be kept apart.
          // shortcut: id-less calls show once the reply commits; send them
          // keyed by position if Core ever streams them.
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
          // Core may send a turn's error before its finish (which stays
          // authoritative) or instead of one: wait, then ask the snapshot.
          erroredAt ??= Date.now();
          break;
        default:
          break;
      }
      if (reply.opened && dirty() && Date.now() - lastSentAt >= LIVE_FLUSH_MS)
        yield flush();
      if (reply.opened && unsent.size > 0) {
        // A card goes after the text before it.
        if (dirty()) yield flush();
        yield* sendTools();
      }
      yield* sendFiles();
    }
    return { kind: 'reattach' };
  } finally {
    // Not awaited: a read in flight settles only once the caller aborts the
    // Core fetch, which it does right after this.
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

/**
 * Cloud chats, read as `core.chat.events` reads them: by their owner or a
 * recipient.
 */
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
    // Items reach the client only over the connection's push stream.
    isRealtimeStreamEnabled,
  ),
};
