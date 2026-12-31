import { GET as getChat } from '../route';

const MOCK_OWNER = 7;
let mockSignedIn = true;
const mockSessionReads: boolean[] = [];

jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/observability/api-route', () => ({
  cloudRoute: (_endpoint: string, handler: unknown) => handler,
}));
jest.mock('@/lib/session-user', () => ({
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
