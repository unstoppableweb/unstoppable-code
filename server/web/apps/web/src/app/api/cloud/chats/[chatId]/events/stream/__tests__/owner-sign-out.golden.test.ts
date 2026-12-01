// Golden (CAN-7895): an owner's open chat event stream ends once their session
// does, as a shared viewer's already does, and keeps going while it stands.
import { GET } from '../route';
import { GET as getChat } from '../../../route';
import { GET as getConversation } from '../../../conversation/route';

const MOCK_OWNER = 7;
/** Whether the server still holds the session; the browser's cached cookie outlives it. */
let mockSignedIn = true;
let mockNow = 1_000_000;
const mockEnded: string[] = [];
const mockSessionReads: boolean[] = [];
/** Session expiries Better Auth would extend: every read not marked read-only. */
let mockRefreshes = 0;
let mockUpstream: ReadableStreamDefaultController<Uint8Array> | null = null;

// The owner's recheck reads only the session, never the database.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/observability/api-route', () => ({
  cloudRoute: (_endpoint: string, handler: unknown) => handler,
}));
jest.mock('@/lib/cloud/cloud-latency', () => ({
  cloudLatencyContext: (_request: Request, run: () => unknown) => run(),
  measureCloudLatency: (_name: string, _meta: unknown, run: () => unknown) =>
    run(),
}));
jest.mock('@/lib/session-user', () => ({
  // The cookie cache still vouches for a session the server has ended; only
  // a read past it sees the sign-out (401, as with no session at all).
  getCurrentSessionUser: async (
    _request: Request,
    options?: { disableCookieCache?: boolean; disableRefresh?: boolean },
  ) => {
    if (!options?.disableCookieCache)
      return { ok: true, user: { id: MOCK_OWNER } };
    mockSessionReads.push(mockSignedIn);
    if (!mockSignedIn)
      return { ok: false, response: new Response(null, { status: 401 }) };
    if (!options.disableRefresh) mockRefreshes += 1;
    return { ok: true, user: { id: MOCK_OWNER } };
  },
  jsonError: (status: number, error: string) =>
    new Response(JSON.stringify({ error }), { status }),
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async (user: { id: number }) =>
    user.id === MOCK_OWNER
      ? {
          chat: { chatId: 'chat-1', accountId: 'a', coreAgentSessionId: 's' },
          actor: {
            isOwner: true,
            userId: MOCK_OWNER,
            capabilities: ['VIEW', 'PROMPT'],
          },
        }
      : null,
}));
// The recovery reads: what a refused read would have returned.
jest.mock('@/lib/cloud/cloud-service', () => ({
  getChatSummary: async () => ({ chatId: 'chat-1' }),
}));
jest.mock('@/lib/cloud/cloud-worktrees', () => ({}));
jest.mock('@/lib/cloud/cloud-conversation-snapshot-body', () => ({
  loadConversationSnapshotBody: async () => ({ body: { messages: [] } }),
}));
jest.mock('@/lib/feature-flags/cloud-agent-tasks', () => ({
  isCloudAgentTasksEnabledForChat: async () => false,
}));
jest.mock('@/lib/cloud/cloud-billing', () => ({
  createFinishFrameTee: () => new TransformStream(),
  createTrailingDebounce: () => ({ trigger: () => {}, flush: () => {} }),
}));
jest.mock('@/lib/cloud/cloud-turn-end-effects', () => ({
  runChatTurnEndEffects: async () => {},
}));
jest.mock('@/lib/cloud/core-sse-metadata', () => ({
  createCoreSseMetadataTransform: () => new TransformStream(),
}));
jest.mock('@/lib/cloud/cloud-turn-provenance-senders', () => ({
  createCloudTurnSenderStreamTransform: () => new TransformStream(),
}));
jest.mock('@/lib/realtime/sse-core', () => ({
  SSE_HEADERS: { 'content-type': 'text/event-stream' },
}));
jest.mock('@/lib/logger', () => ({
  loggerFor: () => ({
    info: (_event: string, data: { reason: string }) =>
      mockEnded.push(data.reason),
    warn: () => {},
    error: () => {},
  }),
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  getCoreFacade: () => ({
    streamEvents: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            mockUpstream = controller;
          },
        }),
      ),
  }),
}));

const frame = (id: number): Uint8Array =>
  new TextEncoder().encode(`id: ${id}\nevent: message\ndata: {}\n\n`);
const text = (chunk: Uint8Array | undefined): string =>
  new TextDecoder().decode(chunk);

const open = () =>
  GET(new Request('http://localhost/api/cloud/chats/chat-1/events/stream'), {
    params: Promise.resolve({ chatId: 'chat-1' }),
  });

async function openStream() {
  const response = await open();
  expect(response.status).toBe(200);
  const body = response.body;
  if (body === null) throw new Error('no body');
  const reader = body.getReader();
  expect(text((await reader.read()).value)).toBe(': primer\n\n');
  return reader;
}

beforeEach(() => {
  mockSignedIn = true;
  mockNow = 1_000_000;
  mockEnded.length = 0;
  mockSessionReads.length = 0;
  mockRefreshes = 0;
  jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
});
afterEach(() => jest.restoreAllMocks());

describe("an owner's open chat stream across a sign-out (CAN-7895)", () => {
  it('ends with access_revoked once the session ends, delivering nothing after it', async () => {
    const reader = await openStream();
    mockUpstream?.enqueue(frame(1));
    expect(text((await reader.read()).value)).toContain('id: 1');
    // Another tab signs out; the next frame comes past the recheck window.
    mockSignedIn = false;
    mockNow += 21_000;
    mockUpstream?.enqueue(frame(2));
    const next = await reader.read();
    expect(next.done).toBe(true);
    expect(mockEnded).toEqual(['access_revoked']);
  });

  it('keeps delivering while the session stands, rereading it at most every 20 s', async () => {
    const reader = await openStream();
    for (let id = 1; id <= 3; id += 1) {
      mockUpstream?.enqueue(frame(id));
      expect(text((await reader.read()).value)).toContain(`id: ${id}`);
      mockNow += 5_000;
    }
    // Opening reads the session once, and three frames inside one window
    // read it once more, not per frame.
    expect(mockSessionReads).toEqual([true, true]);
    mockNow += 21_000;
    mockUpstream?.enqueue(frame(4));
    expect(text((await reader.read()).value)).toContain('id: 4');
    expect(mockSessionReads).toEqual([true, true, true]);
    expect(mockEnded).toEqual([]);
    // Only opening the stream may extend the session; its checks never do.
    expect(mockRefreshes).toBe(1);
    await reader.cancel();
  });

  it("refuses the browser's reconnect once the server has ended the session, despite a still-valid cached cookie", async () => {
    mockSignedIn = false;
    const response = await open();
    expect(response.status).not.toBe(200);
    expect(mockSessionReads).toEqual([false]);
  });

  it("refuses the chat's recovery reads once the server has ended the session, despite a still-valid cached cookie", async () => {
    const recoveryReads = () =>
      Promise.all([
        getChat(new Request('http://localhost/api/cloud/chats/chat-1'), {
          params: Promise.resolve({ chatId: 'chat-1' }),
        }),
        getConversation(
          new Request('http://localhost/api/cloud/chats/chat-1/conversation'),
          { params: Promise.resolve({ chatId: 'chat-1' }) },
        ),
      ]);
    expect((await recoveryReads()).map((r) => r.status)).toEqual([200, 200]);
    mockSignedIn = false;
    mockSessionReads.length = 0;
    expect((await recoveryReads()).map((r) => r.status)).toEqual([401, 401]);
    expect(mockSessionReads).toEqual([false, false]);
  });
});
