// Golden (CAN-7895): a cloud chat's summary read, which recovers an open
// chat, reads the session past the cookie cache, so once the server has ended
// the session it is refused even while the browser's cached cookie vouches.
import { GET as getChat } from '../route';

const MOCK_OWNER = 7;
/** Whether the server still holds the session; the browser's cached cookie outlives it. */
let mockSignedIn = true;
const mockSessionReads: boolean[] = [];

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/observability/api-route', () => ({
  cloudRoute: (_endpoint: string, handler: unknown) => handler,
}));
jest.mock('@/lib/session-user', () => ({
  // The cookie cache still vouches for a session the server has ended; only
  // a read past it sees the sign-out (401, as with no session at all).
  getCurrentSessionUser: async (
    _request: Request,
    options?: { disableCookieCache?: boolean },
  ) => {
    if (!options?.disableCookieCache)
      return { ok: true, user: { id: MOCK_OWNER } };
    mockSessionReads.push(mockSignedIn);
    return mockSignedIn
      ? { ok: true, user: { id: MOCK_OWNER } }
      : { ok: false, response: new Response(null, { status: 401 }) };
  },
  jsonError: (status: number, error: string) =>
    new Response(JSON.stringify({ error }), { status }),
}));
// What the read returns once allowed.
jest.mock('@/lib/cloud/cloud-service', () => ({
  getChatSummary: async () => ({ chatId: 'chat-1' }),
}));
jest.mock('@/lib/cloud/cloud-worktrees', () => ({}));

beforeEach(() => {
  mockSignedIn = true;
  mockSessionReads.length = 0;
});

it("refuses the chat's recovery read once the server has ended the session, despite a still-valid cached cookie", async () => {
  const read = () =>
    getChat(new Request('http://localhost/api/cloud/chats/chat-1'), {
      params: Promise.resolve({ chatId: 'chat-1' }),
    });
  expect((await read()).status).toBe(200);
  mockSignedIn = false;
  mockSessionReads.length = 0;
  expect((await read()).status).toBe(401);
  expect(mockSessionReads).toEqual([false]);
});
