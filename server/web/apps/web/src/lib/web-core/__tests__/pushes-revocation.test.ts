/** The connection's session, as the database holds it; null once deleted. */
let mockSession: { expiresAt: Date } | null = null;
jest.mock('@/lib/prisma', () => ({
  prisma: {
    webCoreConnectionPush: {
      deleteMany: async () => ({ count: 0 }),
      findMany: async () => [],
    },
    webCoreConnection: {
      // Deleting the session row cascades its connections away.
      findUnique: async () =>
        mockSession === null ? null : { session: mockSession },
      updateMany: async () => ({ count: 0 }),
    },
  },
}));
jest.mock('@/lib/realtime/pg-listener', () => ({
  WEB_CORE_PUSH_CHANNEL: 'web_core_pushes',
  ensureRealtimeListener: async () => undefined,
  registerRealtimeShutdownHook: () => () => undefined,
  setWebCorePushHandler: () => undefined,
}));
/** The signal each push stream gives its subscriptions' pump. */
const mockPumpSignals: AbortSignal[] = [];
jest.mock('@/lib/web-core/streams', () => ({
  pumpWebCoreSubscriptions: (input: { signal: AbortSignal }) => {
    mockPumpSignals.push(input.signal);
    return { wake: () => undefined };
  },
}));
jest.mock('@/lib/web-core/manifest', () => ({ WEB_CORE_HANDLERS: {} }));

import {
  CHAT_LIVE_CURSOR_EPOCH,
  WEB_CORE_CHAT_LIVE_HANDLERS,
  type LiveChatSources,
} from '../chat-live';
import { openWebCorePushStream } from '../pushes';
import { webCoreTestSession } from './outcome';

const KEEPALIVE_MS = 25_000;

beforeEach(() => {
  jest.useFakeTimers();
  mockPumpSignals.length = 0;
  mockSession = { expiresAt: new Date(Date.now() + 3_600_000) };
});

afterEach(() => {
  jest.useRealTimers();
});

describe('web core push stream revocation (CAN-4185)', () => {
  it('deleting the session row ends the push stream on the next keepalive', async () => {
    const response = await openWebCorePushStream(
      { id: 7, externalId: 'connection-7', lastSentPushSequence: 0 },
      0,
      new AbortController().signal,
      webCoreTestSession(1),
    );
    const body = response.body;
    if (body === null) throw new Error('The push stream has no body.');
    const reader = body.getReader();
    let ended = false;
    const drained = (async () => {
      while (!(await reader.read()).done);
      ended = true;
    })();
    await jest.advanceTimersByTimeAsync(KEEPALIVE_MS);
    expect(ended).toBe(false);
    // The user signs out: the session row and its connection are deleted.
    mockSession = null;
    await jest.advanceTimersByTimeAsync(KEEPALIVE_MS);
    expect(ended).toBe(true);
    await drained;
  });

  it('a revoked session ends a live output subscription and its Core read (CAN-5984)', async () => {
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    const encoder = new TextEncoder();
    let core: ReadableStreamDefaultController<Uint8Array> | undefined;
    let coreRead: AbortSignal | undefined;
    const sources: LiveChatSources = {
      chat: async () => ({
        turn: async () => ({
          turnId: 'turn-1',
          sourceKey: 'turn-1',
          promptMessageId: null,
          resume: 'stream:7:turn-1:0',
        }),
        events: async (_resume, signal) => {
          coreRead = signal;
          return new ReadableStream<Uint8Array>({
            start(controller) {
              core = controller;
            },
          });
        },
      }),
    };
    const response = await openWebCorePushStream(
      { id: 7, externalId: 'connection-7', lastSentPushSequence: 0 },
      0,
      new AbortController().signal,
      webCoreTestSession(1),
    );
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error('The push stream has no body.');
    const drained = (async () => {
      while (!(await reader.read()).done);
    })();
    const pump = mockPumpSignals[0];
    if (pump === undefined) throw new Error('No subscription pump started.');
    // The live subscription, as the pump runs it on this push stream.
    const live = WEB_CORE_CHAT_LIVE_HANDLERS.frames(sources, {
      session: webCoreTestSession(1),
      params: {
        scope: { workspaceId: 'ws-1', worktreeId: 'task-1', chatId: 'chat-1' },
      },
      from: { daemonEpoch: CHAT_LIVE_CURSOR_EPOCH, sequence: 0 },
      signal: pump,
    });
    const first = live.next();
    await jest.advanceTimersByTimeAsync(0);
    core?.enqueue(
      encoder.encode(
        'event: message.delta\ndata: {"sourceKey":"turn-1","textDelta":"Hi"}\n\n',
      ),
    );
    await jest.advanceTimersByTimeAsync(100);
    expect((await first).done).toBe(false);
    const rest = live.next();
    // The user signs out: the next keepalive finds the session gone.
    mockSession = null;
    await jest.advanceTimersByTimeAsync(KEEPALIVE_MS);
    expect(pump.aborted).toBe(true);
    expect((await rest).done).toBe(true);
    expect(coreRead?.aborted).toBe(true);
    await drained;
  });
});
