/** Every database access the live stream makes; it must make none. */
const mockDatabaseReads: string[] = [];
let mockFeedLoaded = false;
jest.mock('@/lib/prisma', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key) => {
        mockDatabaseReads.push(String(key));
        return undefined;
      },
    },
  ),
}));
jest.mock('@/lib/web-core/chat-feed', () => {
  mockFeedLoaded = true;
  return {};
});

const mockChatInScope = jest.fn();
const mockSnapshot = jest.fn();
const mockStreamEvents = jest.fn();
jest.mock('@/lib/web-core/chat', () => ({
  chatInScope: (...args: unknown[]) => mockChatInScope(...args),
  translated: async (error: unknown) => {
    throw error;
  },
}));
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({
  loadOwnedConversationSnapshot: (...args: unknown[]) => mockSnapshot(...args),
}));
jest.mock('@/lib/cloud/conversation-route-error', () => ({
  conversationRouteError: () => null,
}));
jest.mock('@/lib/feature-flags/cloud-agent-tasks', () => ({
  isCloudAgentTasksEnabledForChat: async () => false,
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class CoreApiError extends Error {
    constructor(readonly status: number) {
      super(`Core answered ${String(status)}`);
    }
  },
  getCoreFacade: () => ({
    streamEvents: (...args: unknown[]) => mockStreamEvents(...args),
  }),
}));

import { CORE_CHAT_LIVE_STREAM_DEFINITIONS } from '@canopy/protocol/canopy-core';
import {
  CHAT_LIVE_CURSOR_EPOCH,
  CLOUD_CHAT_LIVE,
  LIVE_FLUSH_MS,
  WEB_CORE_CHAT_LIVE_HANDLERS,
  type LiveChatSources,
  type LiveTurn,
} from '../chat-live';
import { refuse, type WebCoreStreamFrame } from '../operations';
import { outcome, webCoreTestSession } from './outcome';

const { open, frames } = WEB_CORE_CHAT_LIVE_HANDLERS;
const LIVE = CORE_CHAT_LIVE_STREAM_DEFINITIONS['core.chat.live.events'];
const SESSION = webCoreTestSession(1);
const SCOPE = { workspaceId: 'ws-1', worktreeId: 'task-1', chatId: 'chat-1' };
const SOURCE_KEY = 'conversation-turn:turn-1';
const TURN: LiveTurn = {
  turnId: 'turn-1',
  sourceKey: SOURCE_KEY,
  promptMessageId: 'prompt-1',
  resume: `stream:7:${encodeURIComponent(SOURCE_KEY)}:0`,
};

/** A Core event stream the test writes frames into. */
function coreStream() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(created) {
      controller = created;
    },
  });
  return {
    body,
    close(): void {
      controller?.close();
    },
    send(event: string, data: Record<string, unknown>): void {
      controller?.enqueue(
        encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
      );
    },
  };
}

/** A chat whose snapshot answers `turns` in order (the last one repeats). */
function fakeChat(
  turns: readonly (LiveTurn | null)[],
  streams: ReturnType<typeof coreStream>[],
) {
  const remaining = [...turns];
  const attaches: { resume: string; signal: AbortSignal }[] = [];
  const sources: LiveChatSources = {
    chat: async () => ({
      turn: async () =>
        (remaining.length > 1 ? remaining.shift() : remaining[0]) ?? null,
      events: async (resume, signal) => {
        attaches.push({ resume, signal });
        return streams.shift()?.body ?? null;
      },
    }),
  };
  return { sources, attaches };
}

function run(
  sources: LiveChatSources,
  signal: AbortSignal,
  from = { daemonEpoch: CHAT_LIVE_CURSOR_EPOCH, sequence: 0 },
) {
  return frames(sources, {
    session: SESSION,
    params: { scope: SCOPE },
    from,
    signal,
  });
}

/** The next frame once `ms` of fake time has passed. */
async function after(
  run: AsyncGenerator<WebCoreStreamFrame>,
  ms: number,
  write?: () => void,
): Promise<IteratorResult<WebCoreStreamFrame>> {
  const next = run.next();
  await jest.advanceTimersByTimeAsync(0);
  write?.();
  await jest.advanceTimersByTimeAsync(ms);
  return next;
}

function itemOf(result: IteratorResult<WebCoreStreamFrame>) {
  if (result.done || result.value.kind !== 'item')
    throw new Error('Expected an item.');
  return {
    cursor: result.value.cursor,
    item: LIVE.item.parse(result.value.item),
  };
}

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
  });
  jest.setSystemTime(new Date('2026-11-07T18:00:00Z'));
  mockDatabaseReads.length = 0;
  mockFeedLoaded = false;
  mockChatInScope.mockReset();
  mockSnapshot.mockReset();
  mockStreamEvents.mockReset();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('core.chat.live.events (CAN-5984)', () => {
  it('text and reasoning stream live as coalesced appends', async () => {
    const core = coreStream();
    const { sources, attaches } = fakeChat([TURN, null], [core]);
    const live = run(sources, new AbortController().signal);

    const opening = itemOf(
      await after(live, 60, () => {
        core.send('message.reasoning', {
          sourceKey: SOURCE_KEY,
          reasoningDelta: 'Thinking',
        });
        core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Hel' });
      }),
    );
    expect(attaches[0]?.resume).toBe(TURN.resume);
    expect(opening.item).toEqual({
      kind: 'turn',
      chatId: 'chat-1',
      turnId: 'turn-1',
      promptMessageId: 'prompt-1',
      text: 'Hel',
      reasoning: 'Thinking',
      state: 'streaming',
    });

    // Two deltas inside one flush window are one item.
    const appended = itemOf(
      await after(live, 100, () => {
        core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'lo' });
        core.send('message.delta', {
          sourceKey: SOURCE_KEY,
          textDelta: ' world',
        });
        // Another agent's or another turn's output is not this reply.
        core.send('message.delta', {
          sourceKey: SOURCE_KEY,
          taskId: 'task-9',
          textDelta: 'subagent',
        });
      }),
    );
    expect(appended.item).toEqual({
      kind: 'append',
      chatId: 'chat-1',
      turnId: 'turn-1',
      textOffset: 3,
      text: 'lo world',
      reasoningOffset: 8,
      reasoning: '',
    });
    expect(appended.cursor.sequence).toBeGreaterThan(opening.cursor.sequence);

    const finished = itemOf(
      await after(live, 0, () =>
        core.send('message.finish', {
          sourceKey: SOURCE_KEY,
          finishReason: 'stop',
          finalMessage: { role: 'assistant', content: 'Hello world!' },
        }),
      ),
    );
    expect(finished.item).toMatchObject({
      kind: 'turn',
      text: 'Hello world!',
      reasoning: 'Thinking',
      state: 'finished',
      finishReason: 'stop',
    });
    // The Core read ends with the turn.
    expect(attaches[0]?.signal.aborted).toBe(true);

    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'idle',
      chatId: 'chat-1',
    });
    expect((await after(live, 0)).value).toEqual({
      kind: 'end',
      outcome: 'completed',
      error: null,
    });
    expect((await after(live, 0)).done).toBe(true);
  });

  it('a reopened run rebuilds the reply in progress with one turn item above every earlier cursor', async () => {
    const first = coreStream();
    const dropped = new AbortController();
    const firstRun = run(fakeChat([TURN], [first]).sources, dropped.signal);
    const sent = [
      itemOf(
        await after(firstRun, 60, () =>
          first.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: 'Hello',
          }),
        ),
      ),
    ];
    sent.push(
      itemOf(
        await after(firstRun, 100, () =>
          first.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: ' world',
          }),
        ),
      ),
    );
    // The push stream drops; the client acknowledged only the first item.
    dropped.abort();
    await firstRun.return(undefined);

    const replay = coreStream();
    const { sources, attaches } = fakeChat([TURN], [replay]);
    const reopened = run(
      sources,
      new AbortController().signal,
      sent[0]?.cursor,
    );
    const rebuilt = itemOf(
      await after(reopened, 60, () => {
        // Core replays the turn from its start, then goes on live.
        replay.send('message.delta', {
          sourceKey: SOURCE_KEY,
          textDelta: 'Hello',
        });
        replay.send('message.delta', {
          sourceKey: SOURCE_KEY,
          textDelta: ' world',
        });
        replay.send('message.delta', {
          sourceKey: SOURCE_KEY,
          textDelta: ', again',
        });
      }),
    );
    expect(attaches[0]?.resume).toBe(TURN.resume);
    expect(rebuilt.item).toMatchObject({
      kind: 'turn',
      text: 'Hello world, again',
      state: 'streaming',
    });
    for (const earlier of sent)
      expect(rebuilt.cursor.sequence).toBeGreaterThan(earlier.cursor.sequence);
    await reopened.return(undefined);
  });

  it('Core closing mid-turn pauses the run without ending it, so the pump resumes it', async () => {
    const core = coreStream();
    const { sources, attaches } = fakeChat([TURN], [core]);
    const live = run(sources, new AbortController().signal);
    await after(live, 60, () =>
      core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Hi' }),
    );
    // A paused source returns with no end frame; the pump runs it again.
    expect((await after(live, 0, () => core.close())).done).toBe(true);
    expect(attaches).toHaveLength(1);
  });

  it('an error before the finish keeps reading, and the finish text wins', async () => {
    const core = coreStream();
    const { sources, attaches } = fakeChat([TURN, null], [core]);
    const live = run(sources, new AbortController().signal);
    await after(live, 60, () =>
      core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Par' }),
    );
    const finished = itemOf(
      await after(live, 100, () => {
        core.send('error', { errorCode: 'HARNESS_ERROR', message: 'Oops' });
        core.send('message.delta', {
          sourceKey: SOURCE_KEY,
          textDelta: 'tial',
        });
        core.send('message.finish', {
          sourceKey: SOURCE_KEY,
          finishReason: 'error',
          finalMessage: { role: 'assistant', content: 'Partial answer' },
        });
      }),
    );
    expect(finished.item).toMatchObject({
      kind: 'turn',
      text: 'Partial answer',
      state: 'finished',
      finishReason: 'error',
    });
    expect(attaches).toHaveLength(1);
    await live.return(undefined);
  });

  it('an error with no finish ends the turn once the snapshot stops naming it', async () => {
    const core = coreStream();
    // Attach, then the first check after the error still runs, the next not.
    const { sources } = fakeChat([TURN, TURN, null], [core]);
    const live = run(sources, new AbortController().signal);
    await after(live, 60, () =>
      core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Hi' }),
    );
    const next = live.next();
    await jest.advanceTimersByTimeAsync(0);
    core.send('error', { errorCode: 'AGENT_TURN_FAILED' });
    await jest.advanceTimersByTimeAsync(5_000);
    core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: '!' });
    await jest.advanceTimersByTimeAsync(5_100);
    const appended = itemOf(await next);
    expect(appended.item).toMatchObject({ kind: 'append', text: '!' });
    const failed = itemOf(await after(live, 5_000));
    expect(failed.item).toMatchObject({
      kind: 'turn',
      text: 'Hi!',
      state: 'finished',
      finishReason: 'error',
    });
    expect(itemOf(await after(live, 0)).item.kind).toBe('idle');
  });

  it("a v2 finish carries the committed message's id and its text", async () => {
    const core = coreStream();
    const { sources } = fakeChat([TURN, null], [core]);
    const live = run(sources, new AbortController().signal);
    await after(live, 60, () =>
      core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Hel' }),
    );
    const finished = itemOf(
      await after(live, 0, () =>
        core.send('message.finish', {
          sourceKey: SOURCE_KEY,
          turnId: 'turn-1',
          finishReason: 'stop',
          finalMessage: { role: 'assistant', content: 'legacy text' },
          assistantMessageId: 'reply-1',
          message: {
            id: 'reply-1',
            role: 'ASSISTANT',
            content: [{ type: 'text', text: 'Hello, committed.' }],
            thinking: { reasoningTextAvailable: true, reasoningText: 'Why.' },
          },
        }),
      ),
    );
    expect(finished.item).toMatchObject({
      kind: 'turn',
      text: 'Hello, committed.',
      reasoning: 'Why.',
      state: 'finished',
      messageId: 'reply-1',
    });
    await live.return(undefined);
  });

  it('a replacement execution of the turn is followed, not taken for its end', async () => {
    const first = coreStream();
    const second = coreStream();
    const REPLACEMENT: LiveTurn = {
      ...TURN,
      sourceKey: 'conversation-turn:turn-1:2',
      resume: 'stream:9:conversation-turn%3Aturn-1%3A2:0',
    };
    const { sources, attaches } = fakeChat(
      [TURN, REPLACEMENT, null],
      [first, second],
    );
    const live = run(sources, new AbortController().signal);
    await after(live, 60, () =>
      first.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Old' }),
    );
    const replaced = itemOf(
      await after(live, 0, () =>
        first.send('message.start', {
          sourceKey: REPLACEMENT.sourceKey,
          role: 'assistant',
        }),
      ),
    );
    expect(replaced.item).toMatchObject({ kind: 'turn', state: 'finished' });
    const followed = itemOf(
      await after(live, 60, () =>
        second.send('message.delta', {
          sourceKey: REPLACEMENT.sourceKey,
          textDelta: 'New',
        }),
      ),
    );
    expect(attaches.map((each) => each.resume)).toEqual([
      TURN.resume,
      REPLACEMENT.resume,
    ]);
    expect(followed.item).toMatchObject({
      kind: 'turn',
      turnId: 'turn-1',
      text: 'New',
      state: 'streaming',
    });
    await live.return(undefined);
  });

  it('a retryable snapshot failure pauses the run; a final refusal ends it', async () => {
    const failing = (retry: 'same_request' | 'never'): LiveChatSources => ({
      chat: async () => ({
        turn: async () => {
          throw refuse('unavailable', 'Core is busy.', {
            retry: { kind: retry },
          });
        },
        events: async () => null,
      }),
    });
    const paused = await run(
      failing('same_request'),
      new AbortController().signal,
    ).next();
    expect(paused.done).toBe(true);
    const ended = await outcome(
      run(failing('never'), new AbortController().signal).next(),
    );
    expect(ended).toMatchObject({ ok: false, error: { kind: 'unavailable' } });
  });

  it('a turn that ended yields idle and completes without reading Core', async () => {
    const { sources, attaches } = fakeChat([null], []);
    const live = run(sources, new AbortController().signal);
    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'idle',
      chatId: 'chat-1',
    });
    expect((await after(live, 0)).value).toMatchObject({
      outcome: 'completed',
    });
    expect(attaches).toHaveLength(0);
  });

  it('a finished turn is not replayed while the snapshot lags', async () => {
    const core = coreStream();
    // The snapshot still names the finished turn twice before it catches up.
    const { sources, attaches } = fakeChat([TURN, TURN, TURN, null], [core]);
    const live = run(sources, new AbortController().signal);
    const finished = itemOf(
      await after(live, 0, () =>
        core.send('message.finish', {
          sourceKey: SOURCE_KEY,
          finalMessage: { role: 'assistant', content: 'Done.' },
        }),
      ),
    );
    expect(finished.item).toMatchObject({ kind: 'turn', state: 'finished' });
    expect(itemOf(await after(live, 1_500)).item.kind).toBe('idle');
    expect(attaches).toHaveLength(1);
  });

  it('streaming a turn writes no feed batch and leaves the task revision unchanged', async () => {
    const core = coreStream();
    const { sources } = fakeChat([TURN, null], [core]);
    const live = run(sources, new AbortController().signal);
    await after(live, 60, () =>
      core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Hi' }),
    );
    await after(live, 0, () =>
      core.send('message.finish', { sourceKey: SOURCE_KEY }),
    );
    while (!(await after(live, 0)).done);
    expect(mockDatabaseReads).toEqual([]);
    expect(mockFeedLoaded).toBe(false);
  });

  it('an aborted push stream cancels the Core read', async () => {
    const core = coreStream();
    const { sources, attaches } = fakeChat([TURN], [core]);
    const pushStream = new AbortController();
    const live = run(sources, pushStream.signal);
    await after(live, 60, () =>
      core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Hi' }),
    );
    const next = live.next();
    await jest.advanceTimersByTimeAsync(0);
    pushStream.abort();
    await jest.advanceTimersByTimeAsync(0);
    expect((await next).done).toBe(true);
    expect(attaches[0]?.signal.aborted).toBe(true);
  });

  describe('cloud chats', () => {
    const chat = {
      chatId: 'chat-1',
      accountId: 'account-1',
      coreAgentSessionId: 'session-1',
      protocolVersion: 2,
    };

    it("another user's chat is refused not_found before Core is read", async () => {
      mockChatInScope.mockRejectedValue(
        refuse('not_found', 'The chat was not found.'),
      );
      const opened = await outcome(
        open(CLOUD_CHAT_LIVE, SESSION, { scope: SCOPE }),
      );
      expect(opened).toMatchObject({ ok: false, error: { kind: 'not_found' } });
      const resumed = await outcome(
        run(CLOUD_CHAT_LIVE, new AbortController().signal).next(),
      );
      expect(resumed).toMatchObject({
        ok: false,
        error: { kind: 'not_found' },
      });
      expect(mockChatInScope).toHaveBeenCalledWith(
        SESSION,
        SCOPE,
        'chat-1',
        'VIEW',
      );
      expect(mockSnapshot).not.toHaveBeenCalled();
      expect(mockStreamEvents).not.toHaveBeenCalled();
    });

    it("the owner's items carry no recheck", async () => {
      mockChatInScope.mockResolvedValue({ chat, actor: { isOwner: true } });
      mockSnapshot.mockResolvedValue({
        snapshot: {
          streamResume: TURN.resume,
          activeExecution: {
            turnId: 'turn-1',
            sourceKey: SOURCE_KEY,
            userMessageId: 'prompt-1',
          },
        },
      });
      const core = coreStream();
      mockStreamEvents.mockResolvedValue(new Response(core.body));
      const live = run(CLOUD_CHAT_LIVE, new AbortController().signal);
      const opening = await after(live, 60, () =>
        core.send('message.delta', { sourceKey: SOURCE_KEY, textDelta: 'Hi' }),
      );
      expect(opening.value).toMatchObject({ kind: 'item' });
      expect(opening.value).not.toHaveProperty('ready');
      await live.return(undefined);
    });

    it("the owner's running turn attaches at the snapshot's stream resume", async () => {
      mockChatInScope.mockResolvedValue({ chat, actor: { isOwner: true } });
      mockSnapshot.mockResolvedValue({
        snapshot: {
          streamResume: TURN.resume,
          activeExecution: {
            turnId: 'turn-1',
            sourceKey: SOURCE_KEY,
            userMessageId: 'prompt-1',
          },
        },
      });
      const core = coreStream();
      mockStreamEvents.mockResolvedValue(new Response(core.body));
      const opened = await outcome(
        open(CLOUD_CHAT_LIVE, SESSION, { scope: SCOPE }),
      );
      expect(opened).toMatchObject({
        ok: true,
        result: { acceptedCursor: null, maxInFlight: 1024 },
      });
      const live = run(CLOUD_CHAT_LIVE, new AbortController().signal);
      const opening = itemOf(
        await after(live, 60, () =>
          core.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: 'Hi',
          }),
        ),
      );
      expect(opening.item).toMatchObject({
        kind: 'turn',
        turnId: 'turn-1',
        promptMessageId: 'prompt-1',
        text: 'Hi',
      });
      expect(mockStreamEvents).toHaveBeenCalledWith(
        'account-1',
        'session-1',
        expect.objectContaining({ lastEventId: TURN.resume }),
      );
      await live.return(undefined);
    });
  });
});

describe('core.chat.live.events revision 2 (CAN-6116)', () => {
  const STARTED_AT = '2026-11-07T17:59:30.000Z';
  const STARTED: LiveTurn = { ...TURN, startedAt: STARTED_AT };
  const FINISH = {
    sourceKey: SOURCE_KEY,
    finishReason: 'stop',
    finalMessage: { role: 'assistant', content: 'Looking. Next.' },
  };

  function opened(sources: LiveChatSources, revision?: 2) {
    return frames(sources, {
      session: SESSION,
      params: { scope: SCOPE, ...(revision === undefined ? {} : { revision }) },
      from: { daemonEpoch: CHAT_LIVE_CURSOR_EPOCH, sequence: 0 },
      signal: new AbortController().signal,
    });
  }

  /** Text, then a tool call and its result, and a subagent's call. */
  function startTurn(core: ReturnType<typeof coreStream>): void {
    core.send('message.delta', {
      sourceKey: SOURCE_KEY,
      textDelta: 'Looking.',
    });
    core.send('tool.call', {
      sourceKey: SOURCE_KEY,
      toolCallId: 'call-1',
      toolName: 'Read',
      args: 'a.ts',
    });
    core.send('tool.call', {
      sourceKey: SOURCE_KEY,
      taskId: 'task-9',
      toolCallId: 'call-9',
      toolName: 'Read',
      args: 'b.ts',
    });
    core.send('tool.result', {
      sourceKey: SOURCE_KEY,
      toolCallId: 'call-1',
      toolName: 'Read',
      result: 'contents',
    });
  }

  async function ends(live: AsyncGenerator<WebCoreStreamFrame>): Promise<void> {
    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'idle',
      chatId: 'chat-1',
    });
    expect((await after(live, 0)).value).toMatchObject({ kind: 'end' });
    expect((await after(live, 0)).done).toBe(true);
  }

  it('a client that does not ask for revision 2 gets exactly the revision 1 frames', async () => {
    const core = coreStream();
    const live = opened(fakeChat([STARTED, null], [core]).sources);
    expect(itemOf(await after(live, 60, () => startTurn(core))).item).toEqual({
      kind: 'turn',
      chatId: 'chat-1',
      turnId: 'turn-1',
      promptMessageId: 'prompt-1',
      text: 'Looking.',
      reasoning: '',
      state: 'streaming',
    });
    const finished = itemOf(
      await after(live, 0, () => {
        core.send('message.delta', {
          sourceKey: SOURCE_KEY,
          textDelta: ' Next.',
        });
        core.send('tool.call', {
          sourceKey: SOURCE_KEY,
          toolCallId: 'call-2',
          toolName: 'Bash',
          args: 'ls',
        });
        core.send('message.finish', FINISH);
      }),
    );
    // No tool item and no start time: the tool frames never show.
    expect(finished.item).toEqual({
      kind: 'turn',
      chatId: 'chat-1',
      turnId: 'turn-1',
      promptMessageId: 'prompt-1',
      text: 'Looking. Next.',
      reasoning: '',
      state: 'finished',
      finishReason: 'stop',
    });
    await ends(live);
  });

  it("an opted-in client gets the turn's start and its own tool calls, each after the text before it", async () => {
    const core = coreStream();
    const live = opened(fakeChat([STARTED, null], [core]).sources, 2);
    expect(
      itemOf(await after(live, 60, () => startTurn(core))).item,
    ).toMatchObject({
      kind: 'turn',
      text: 'Looking.',
      state: 'streaming',
      startedAt: STARTED_AT,
    });
    // The call and its result, as one card; the subagent's call is not here.
    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'tool',
      chatId: 'chat-1',
      turnId: 'turn-1',
      toolUseId: 'call-1',
      toolName: 'Read',
      input: 'a.ts',
      textOffset: 8,
      result: { output: 'contents', isError: false },
    });

    // A call's text goes out first, then the call at its length.
    expect(
      itemOf(
        await after(live, 0, () => {
          core.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: ' Next.',
          });
          core.send('tool.call', {
            sourceKey: SOURCE_KEY,
            toolCallId: 'call-2',
            toolName: 'Bash',
            args: 'ls',
          });
        }),
      ).item,
    ).toMatchObject({ kind: 'append', textOffset: 8, text: ' Next.' });
    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'tool',
      chatId: 'chat-1',
      turnId: 'turn-1',
      toolUseId: 'call-2',
      toolName: 'Bash',
      input: 'ls',
      textOffset: 14,
    });

    // Its result sends the card again; a repeated result sends nothing.
    expect(
      itemOf(
        await after(live, 0, () => {
          core.send('tool.result', {
            sourceKey: SOURCE_KEY,
            toolCallId: 'call-2',
            toolName: 'Bash',
            result: 'a.ts',
          });
          core.send('tool.result', {
            sourceKey: SOURCE_KEY,
            toolCallId: 'call-2',
            toolName: 'Bash',
            result: 'a.ts',
          });
          core.send('message.finish', FINISH);
        }),
      ).item,
    ).toMatchObject({
      kind: 'tool',
      toolUseId: 'call-2',
      result: { output: 'a.ts', isError: false },
    });
    expect(itemOf(await after(live, 0)).item).toMatchObject({
      kind: 'turn',
      text: 'Looking. Next.',
      state: 'finished',
      startedAt: STARTED_AT,
    });
    await ends(live);
  });

  it('a tool call carrying a credential streams without the token (CAN-9881)', async () => {
    const token = `ghp_${'A1b2C3d4E5'.repeat(3)}xY9z8W`;
    const command = `curl -sf -H "Authorization: Bearer ${token}" https://api.example.test && echo ${token}`;
    const core = coreStream();
    const live = opened(fakeChat([STARTED, null], [core]).sources, 2);
    expect(
      itemOf(
        await after(live, 60, () => {
          core.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: 'Calling.',
          });
          core.send('tool.call', {
            sourceKey: SOURCE_KEY,
            toolCallId: 'call-secret',
            toolName: 'Bash',
            args: { command, description: 'Call the API' },
          });
        }),
      ).item,
    ).toMatchObject({ kind: 'turn', text: 'Calling.' });
    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'tool',
      chatId: 'chat-1',
      turnId: 'turn-1',
      toolUseId: 'call-secret',
      toolName: 'Bash',
      input: JSON.stringify({
        command: 'curl -sf -H "Authorization: <redacted>',
        description: 'Call the API',
      }),
      textOffset: 8,
    });
    core.send('message.finish', FINISH);
    expect(itemOf(await after(live, 0)).item).toMatchObject({
      kind: 'turn',
      state: 'finished',
    });
    await ends(live);
  });

  it("a cloud chat's turn start comes from its snapshot's turn", async () => {
    mockChatInScope.mockResolvedValue({
      chat: {
        chatId: 'chat-1',
        accountId: 'account-1',
        coreAgentSessionId: 'session-1',
        protocolVersion: 2,
      },
      actor: { isOwner: true },
    });
    mockSnapshot.mockResolvedValue({
      snapshot: {
        streamResume: TURN.resume,
        activeExecution: {
          turnId: 'turn-1',
          sourceKey: SOURCE_KEY,
          userMessageId: 'prompt-1',
        },
        turns: [
          { turnId: 'turn-0', startedAt: '2026-11-07T17:00:00Z' },
          { turnId: 'turn-1', startedAt: '2026-11-07T17:59:30Z' },
        ],
      },
    });
    const core = coreStream();
    mockStreamEvents.mockResolvedValue(new Response(core.body));
    const live = opened(CLOUD_CHAT_LIVE, 2);
    expect(
      itemOf(
        await after(live, 60, () =>
          core.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: 'Hi',
          }),
        ),
      ).item,
    ).toMatchObject({ kind: 'turn', startedAt: STARTED_AT });
    await live.return(undefined);
  });
});

describe('core.chat.live.events revision 3 (CAN-6924)', () => {
  /**
   * A run from `from`, as the pump resumes it: from the last item it sent,
   * with its own signal; a new pump has a new signal.
   */
  function resumed(
    sources: LiveChatSources,
    revision: 2 | 3,
    from: Parameters<typeof frames>[1]['from'],
    signal = new AbortController().signal,
  ) {
    return frames(sources, {
      session: SESSION,
      params: { scope: SCOPE, revision },
      from,
      signal,
    });
  }

  /** A subscription's first run, from the cursor `open` gives the pump. */
  async function opened(
    sources: LiveChatSources,
    revision: 2 | 3,
    signal?: AbortSignal,
  ) {
    const start = await open(sources, SESSION, { scope: SCOPE, revision });
    return resumed(sources, revision, start.from, signal);
  }

  /** Two file changes, a subagent's, and an artifact, as Core streams them. */
  function changeFiles(core: ReturnType<typeof coreStream>): void {
    core.send('harness.event', {
      sourceKey: SOURCE_KEY,
      kind: 'fileChange',
      event: 'modify',
      path: 'a.ts',
    });
    core.send('harness.event', {
      sourceKey: SOURCE_KEY,
      kind: 'fileChange',
      event: 'create',
      path: 'b.ts',
    });
    core.send('harness.event', {
      sourceKey: SOURCE_KEY,
      taskId: 'task-9',
      kind: 'fileChange',
      event: 'delete',
      path: 'c.ts',
    });
    core.send('artifact.created', {
      sourceKey: SOURCE_KEY,
      toolCallId: 'call-1',
      toolName: 'Write',
      artifactIndex: 0,
      kind: 'document',
      payload: {},
    });
  }

  const FINISH = {
    sourceKey: SOURCE_KEY,
    finishReason: 'stop',
    finalMessage: { role: 'assistant', content: 'Editing.' },
  };

  /** When an item frame was sent, in fake time. */
  const sentAt = (result: IteratorResult<WebCoreStreamFrame>): number => {
    if (result.done || result.value.kind !== 'item')
      throw new Error('Expected an item.');
    return Date.parse(result.value.occurredAt);
  };

  it('an opted-in client hears file changes and artifacts as files items, at most one per 2 s', async () => {
    const core = coreStream();
    const live = await opened(fakeChat([TURN, null], [core]).sources, 3);
    expect(
      itemOf(
        await after(live, 60, () =>
          core.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: 'Editing.',
          }),
        ),
      ).item,
    ).toMatchObject({ kind: 'turn', state: 'streaming' });
    // The first change goes out at once; the rest of the burst waits out the
    // window, so a Files read or mention search can settle, and goes as one.
    const first = await after(live, 0, () => changeFiles(core));
    expect(itemOf(first).item).toEqual({ kind: 'files', chatId: 'chat-1' });
    const trailing = await after(live, 2_000);
    expect(itemOf(trailing).item).toEqual({ kind: 'files', chatId: 'chat-1' });
    expect(sentAt(trailing) - sentAt(first)).toBe(2_000);
    // Another harness event is not a file change.
    expect(
      itemOf(
        await after(live, 0, () => {
          core.send('harness.event', {
            sourceKey: SOURCE_KEY,
            kind: 'status',
            status: 'working',
          });
          core.send('message.finish', FINISH);
        }),
      ).item,
    ).toMatchObject({ kind: 'turn', state: 'finished' });
    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'idle',
      chatId: 'chat-1',
    });
  });

  const DELTA = { sourceKey: SOURCE_KEY, textDelta: 'Editing.' };
  const FILE_CHANGE = {
    sourceKey: SOURCE_KEY,
    kind: 'fileChange',
    event: 'modify',
    path: 'a.ts',
  };

  it('a file change pending when the execution is replaced still sends a files item', async () => {
    const first = coreStream();
    const second = coreStream();
    const REPLACEMENT: LiveTurn = {
      ...TURN,
      sourceKey: 'conversation-turn:turn-1:2',
      resume: 'stream:9:conversation-turn%3Aturn-1%3A2:0',
    };
    const live = await opened(
      fakeChat([TURN, REPLACEMENT, null], [first, second]).sources,
      3,
    );
    await after(live, 60, () => first.send('message.delta', DELTA));
    expect(
      itemOf(
        await after(live, 0, () => first.send('harness.event', FILE_CHANGE)),
      ).item,
    ).toEqual({ kind: 'files', chatId: 'chat-1' });
    // Another change inside the window, then Core replaces the execution.
    expect(
      itemOf(
        await after(live, 0, () => {
          first.send('harness.event', FILE_CHANGE);
          first.send('message.start', {
            sourceKey: REPLACEMENT.sourceKey,
            role: 'assistant',
          });
        }),
      ).item,
    ).toMatchObject({ kind: 'turn', state: 'finished' });
    expect(
      itemOf(
        await after(live, 60, () =>
          second.send('message.delta', {
            sourceKey: REPLACEMENT.sourceKey,
            textDelta: 'New',
          }),
        ),
      ).item,
    ).toMatchObject({ kind: 'turn', text: 'New', state: 'streaming' });
    // The replacement changes no files; its reply goes on after the window.
    // Without the pending change, that append is the next item.
    const next = await after(live, 2_200, () => {
      setTimeout(() => {
        second.send('message.delta', {
          sourceKey: REPLACEMENT.sourceKey,
          textDelta: ' more',
        });
      }, 2_050);
    });
    expect(itemOf(next).item).toEqual({ kind: 'files', chatId: 'chat-1' });
  });

  it.each([
    [
      "a subagent's file change",
      'harness.event',
      { ...FILE_CHANGE, taskId: 'task-9', event: 'delete', path: 'c.ts' },
    ],
    [
      'an artifact',
      'artifact.created',
      {
        sourceKey: SOURCE_KEY,
        toolCallId: 'call-1',
        toolName: 'Write',
        artifactIndex: 0,
        kind: 'document',
        payload: {},
      },
    ],
  ])('%s alone sends a files item', async (_, event, data) => {
    const core = coreStream();
    const live = await opened(fakeChat([TURN, null], [core]).sources, 3);
    await after(live, 60, () => core.send('message.delta', DELTA));
    // A reply delta follows: without the files item, its append comes next.
    expect(
      itemOf(
        await after(live, LIVE_FLUSH_MS, () => {
          core.send(event, data);
          core.send('message.delta', DELTA);
        }),
      ).item,
    ).toEqual({ kind: 'files', chatId: 'chat-1' });
  });

  it('another harness event sends no files item while the window is open', async () => {
    const core = coreStream();
    const live = await opened(fakeChat([TURN, null], [core]).sources, 3);
    await after(live, 60, () => core.send('message.delta', DELTA));
    expect(
      itemOf(
        await after(live, LIVE_FLUSH_MS, () => {
          core.send('harness.event', {
            sourceKey: SOURCE_KEY,
            kind: 'status',
            status: 'working',
          });
          core.send('message.delta', DELTA);
        }),
      ).item,
    ).toMatchObject({ kind: 'append' });
  });

  it('a fresh subscription sends its first files item at once', async () => {
    const core = coreStream();
    const live = await opened(fakeChat([TURN, null], [core]).sources, 3);
    expect(
      itemOf(await after(live, 60, () => core.send('message.delta', DELTA)))
        .item,
    ).toMatchObject({ kind: 'turn', state: 'streaming' });
    const changedAt = Date.now();
    const files = await after(live, 2_000, () =>
      core.send('harness.event', FILE_CHANGE),
    );
    expect(itemOf(files).item).toEqual({ kind: 'files', chatId: 'chat-1' });
    expect(sentAt(files)).toBe(changedAt);
  });

  it('a files item the pump holds back starts the window when it is delivered', async () => {
    const core = coreStream();
    const live = await opened(fakeChat([TURN, null], [core]).sources, 3);
    await after(live, 60, () => core.send('message.delta', DELTA));
    const first = await after(live, 0, () =>
      core.send('harness.event', FILE_CHANGE),
    );
    expect(itemOf(first).item).toEqual({ kind: 'files', chatId: 'chat-1' });
    // The pump waits 1.5 s (ack room, the access recheck) before it sends
    // the item and asks for the next one; another file changes meanwhile.
    core.send('harness.event', FILE_CHANGE);
    await jest.advanceTimersByTimeAsync(1_500);
    const deliveredAt = Date.now();
    const next = await after(live, 2_500);
    expect(itemOf(next).item).toEqual({ kind: 'files', chatId: 'chat-1' });
    expect(sentAt(next) - deliveredAt).toBe(2_000);
  });

  /**
   * A subscription through Core closes. Run 1 shows the turn and, when
   * `changed`, a file change and its files item. Each run streams appends for
   * its `streamMs` until Core closes, and the pump resumes it at once from
   * its last item's cursor; Core replays the turn, file change included. The
   * last run's replay carries a file change either way.
   */
  async function resumedChange(streamMs: readonly number[], changed: boolean) {
    const cores = [...streamMs, 0].map(() => coreStream());
    const { sources } = fakeChat([...cores.map(() => TURN), null], [...cores]);
    // One pump: its resumes share the signal.
    const { signal } = new AbortController();
    let filesSentAt: number | null = null;
    let cursor: Parameters<typeof frames>[1]['from'] | undefined;
    for (const [index, ms] of streamMs.entries()) {
      const core = cores[index] ?? coreStream();
      const live =
        cursor === undefined
          ? await opened(sources, 3, signal)
          : resumed(sources, 3, cursor, signal);
      let last = await after(live, 60, () => {
        core.send('message.delta', DELTA);
        if (changed && index > 0) core.send('harness.event', FILE_CHANGE);
      });
      if (changed && index === 0) {
        last = await after(live, 0, () =>
          core.send('harness.event', FILE_CHANGE),
        );
        expect(itemOf(last).item).toEqual({ kind: 'files', chatId: 'chat-1' });
        filesSentAt = sentAt(last);
      }
      for (let streamed = 0; streamed < ms; streamed += 250) {
        last = await after(live, 250, () => core.send('message.delta', DELTA));
        expect(itemOf(last).item).toMatchObject({ kind: 'append' });
      }
      expect((await after(live, 0, () => core.close())).done).toBe(true);
      cursor = itemOf(last).cursor;
    }
    const replay = cores.at(-1) ?? coreStream();
    if (cursor === undefined) throw new Error('Expected a run.');
    const resumedAt = Date.now();
    const live = resumed(sources, 3, cursor, signal);
    expect(
      itemOf(
        await after(live, 60, () => {
          replay.send('message.delta', DELTA);
          replay.send('harness.event', FILE_CHANGE);
        }),
      ).item,
    ).toMatchObject({ kind: 'turn', state: 'streaming' });
    const files = await after(live, 2_000);
    expect(itemOf(files).item).toEqual({ kind: 'files', chatId: 'chat-1' });
    return { filesSentAt, resumedAt, sentAt: sentAt(files) };
  }

  it('resumes inside the window send the replayed change 2 s after the last files item, however often Core closes', async () => {
    // Core replays the turn on every resume: a change already sent moments
    // ago must not go out again inside the window, nor wait on reply items.
    const { filesSentAt, sentAt: at } = await resumedChange([500, 1_000], true);
    expect(filesSentAt).not.toBeNull();
    expect(at - (filesSentAt ?? 0)).toBe(2_000);
  });

  it('a resume after reply items alone sends the replayed change at once', async () => {
    const { resumedAt, sentAt: at } = await resumedChange([500], false);
    expect(at - resumedAt).toBeLessThan(LIVE_FLUSH_MS);
  });

  it('a resume after the window since the last files item sends the replayed change at once', async () => {
    const { resumedAt, sentAt: at } = await resumedChange([3_000], true);
    expect(at - resumedAt).toBeLessThan(LIVE_FLUSH_MS);
  });

  it('a revision 2 client gets no files item for the same frames', async () => {
    const core = coreStream();
    const live = await opened(fakeChat([TURN, null], [core]).sources, 2);
    expect(
      itemOf(
        await after(live, 60, () =>
          core.send('message.delta', {
            sourceKey: SOURCE_KEY,
            textDelta: 'Editing.',
          }),
        ),
      ).item,
    ).toMatchObject({ kind: 'turn', state: 'streaming' });
    expect(
      itemOf(
        await after(live, LIVE_FLUSH_MS, () => {
          changeFiles(core);
          core.send('message.finish', FINISH);
        }),
      ).item,
    ).toMatchObject({ kind: 'turn', state: 'finished' });
    expect(itemOf(await after(live, 0)).item).toEqual({
      kind: 'idle',
      chatId: 'chat-1',
    });
  });
});
