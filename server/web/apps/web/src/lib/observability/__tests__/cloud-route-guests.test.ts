// Golden (CAN-6924): guests have no cloud surface. An anonymous session gets
// the signed-out answer on every /api/cloud route, reads and writes alike,
// before any handler runs, and the protected pages send it to sign in, /chat
// included, as do the chat pages themselves (a client-side navigation reuses
// the protected layout without running its gate). The credit balance and its
// stream answer a guest the same way. A signed-in user is unchanged, with one
// session read per request.
jest.mock('server-only', () => ({}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

const mockFreshSessionUser = jest.fn();
jest.mock('@/lib/account/auth-gate-service', () => ({
  ...jest.requireActual<object>('@/lib/account/auth-gate-service'),
  getFreshSessionUser: (...args: unknown[]) => mockFreshSessionUser(...args),
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  resolveCloudSurface: async () => 'available',
  isCloudAgentsEnabledForBrowserUser: async () => true,
}));
// The chat pages: the request's session, and what they render past the gate.
const mockRequestSession = jest.fn();
jest.mock('next/headers', () => ({
  ...jest.requireActual<object>('next/headers'),
  headers: async () => new Headers(),
}));
jest.mock('@/lib/account/request-session', () => ({
  getRequestSession: () => mockRequestSession(),
}));
const mockRenderChat = jest.fn();
jest.mock('@/app/(protected)/chat/chat-route-page', () => ({
  CHAT_VIEWPORT: {},
  renderSignedInChatPage: (...args: unknown[]) => mockRenderChat(...args),
  selectRequestNewTaskHandoff: async () => ({}),
}));
jest.mock('@/components/chat/guest-chat-entry', () => ({
  GuestChatEntry: () => null,
}));
jest.mock('@/lib/cloud/model-catalog', () => ({}));
jest.mock('@/lib/feature-flags/remote-control-availability', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-route', () => ({
  resolveCloudChatRoute: async () => ({ kind: 'unavailable' }),
}));

const mockCreateWorkspace = jest.fn();
const mockProvisionFirstWorkspace = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => ({
  CloudAccountProvisioningError: class extends Error {},
  CloudOwnerOrganizationNotFoundError: class extends Error {},
  createWorkspace: (...args: unknown[]) => mockCreateWorkspace(...args),
  provisionFirstWorkspace: (...args: unknown[]) =>
    mockProvisionFirstWorkspace(...args),
  resolveCloudWorkspaceOwnerOrganization: async () => null,
}));
const mockListWorkspaces = jest.fn();
jest.mock('@/lib/cloud/read-responses/workspaces', () => ({
  respondCloudWorkspaces: (...args: unknown[]) => mockListWorkspaces(...args),
}));
jest.mock('@/lib/workspace-templates/workspace-template-service', () => ({
  WorkspaceTemplateServiceError: class extends Error {},
}));
jest.mock('@/lib/cloud/cloud-repositories', () => ({}));
jest.mock('@/lib/cloud/cloud-repository-responses', () => ({}));
jest.mock('@/lib/cloud/cloud-repository-route', () => ({}));
jest.mock('@/lib/github/cloud-connection-route', () => ({}));
jest.mock('@/lib/feature-flags/signed-out-composer', () => ({
  isSignedOutComposerEnabledForAnonymous: async () => false,
}));
// The credit balance routes' billing boundary.
const mockCreditsSummary = jest.fn();
const mockStreamRealtime = jest.fn();
jest.mock('@/lib/billing/route-support', () => ({
  requireBillingApiEnabled: async () => null,
  billingErrorResponse: () => new Response(null, { status: 500 }),
}));
jest.mock('@/lib/billing/credits-summary-service', () => ({
  getUserCreditsSummary: (...args: unknown[]) => mockCreditsSummary(...args),
}));
jest.mock('@/lib/realtime/sse-core', () => ({
  parseCursor: () => null,
  streamRealtime: (...args: unknown[]) => mockStreamRealtime(...args),
}));
jest.mock('@/lib/realtime/route-support', () => ({
  isRealtimeStreamEnabled: () => true,
}));
jest.mock('@/lib/realtime/subscriber-registry', () => ({
  RealtimeSubscriberLimitError: class extends Error {},
}));

import { AUTH_GATE_ERRORS } from '@/lib/account-api-contracts';
import { gateProtectedRoute } from '@/lib/account/protected-route-gate';
import { GET, POST } from '@/app/api/cloud/workspaces/route';
import ChatRoutePage from '@/app/(protected)/chat/page';
import ChatThreadRoutePage from '@/app/(protected)/chat/[chatId]/page';
import { GET as getCredits } from '@/app/api/account/billing/credits/route';
import { GET as streamCredits } from '@/app/api/account/billing/credits/stream/route';

const WORKSPACE = { id: 'ws-1', name: 'Project' };

function sessionUser(isAnonymous: boolean) {
  return {
    id: isAnonymous ? 2 : 1,
    externalId: isAnonymous ? 'guest-1' : 'user-1',
    name: isAnonymous ? 'Guest' : 'User',
    email: isAnonymous ? 'temp-1@guest.example' : 'user@example.com',
    image: null,
    role: 'VIEWER',
    status: 'ACTIVE',
    isAnonymous,
    isServiceAccount: false,
    twoFactorEnabled: false,
    organizationIds: [],
    organizationTeamIds: [],
    organizationExternalIds: [],
    organizationTeamExternalIds: [],
    personalOrganizationId: null,
    personalOrganizationExternalId: null,
    accountKey: 'account',
    authGeneration: 'session',
  };
}

const create = () =>
  POST(
    new Request('https://canopy.test/api/cloud/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Project' }),
    }),
  );
const list = () => GET(new Request('https://canopy.test/api/cloud/workspaces'));

async function redirectOf(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    const digest: unknown = Reflect.get(Object(error), 'digest');
    if (typeof digest === 'string') return digest;
    throw error;
  }
  return 'no redirect';
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCreateWorkspace.mockResolvedValue(WORKSPACE);
  mockProvisionFirstWorkspace.mockResolvedValue({
    workspace: WORKSPACE,
    created: true,
  });
  mockListWorkspaces.mockResolvedValue(Response.json({ workspaces: [] }));
  mockCreditsSummary.mockResolvedValue({ balance: 1 });
  mockStreamRealtime.mockReturnValue(new Response('stream'));
});

describe('guests on the cloud routes (CAN-6924)', () => {
  it('refuses a guest as signed out on a write, before any workspace or Core account is made', async () => {
    mockFreshSessionUser.mockResolvedValue(sessionUser(true));
    const response = await create();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: AUTH_GATE_ERRORS.unauthorized,
    });
    expect(mockCreateWorkspace).not.toHaveBeenCalled();
    expect(mockProvisionFirstWorkspace).not.toHaveBeenCalled();
  });

  it('refuses a guest as signed out on a read', async () => {
    mockFreshSessionUser.mockResolvedValue(sessionUser(true));
    const response = await list();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: AUTH_GATE_ERRORS.unauthorized,
    });
    expect(mockListWorkspaces).not.toHaveBeenCalled();
  });

  it('answers a guest exactly as no session', async () => {
    mockFreshSessionUser.mockResolvedValue(null);
    const signedOut = await list();
    mockFreshSessionUser.mockResolvedValue(sessionUser(true));
    const guest = await list();
    expect(guest.status).toBe(signedOut.status);
    expect(await guest.json()).toEqual(await signedOut.json());
  });

  it('answers an inactive guest as signed out too, and an inactive user as inactive', async () => {
    mockFreshSessionUser.mockResolvedValue(null);
    const signedOut = await list();
    mockFreshSessionUser.mockResolvedValue({
      ...sessionUser(true),
      status: 'INACTIVE',
    });
    const guest = await list();
    expect(guest.status).toBe(signedOut.status);
    expect(await guest.json()).toEqual(await signedOut.json());
    mockFreshSessionUser.mockResolvedValue({
      ...sessionUser(false),
      status: 'INACTIVE',
    });
    expect((await list()).status).toBe(403);
    expect(mockListWorkspaces).not.toHaveBeenCalled();
  });

  it('lets a signed-in user create and list as before, reading the session once per request', async () => {
    mockFreshSessionUser.mockResolvedValue(sessionUser(false));
    const created = await create();
    expect([200, 201]).toContain(created.status);
    // The gate and the handler share one session read.
    expect(mockFreshSessionUser).toHaveBeenCalledTimes(1);
    expect(
      mockCreateWorkspace.mock.calls.length +
        mockProvisionFirstWorkspace.mock.calls.length,
    ).toBe(1);
    expect((await list()).status).toBe(200);
    expect(mockListWorkspaces).toHaveBeenCalledTimes(1);
  });
});

describe('guests on the protected pages (CAN-6924)', () => {
  const gate = (currentPath: string) =>
    gateProtectedRoute({ requestHeaders: new Headers(), currentPath });

  it('sends a guest on /chat and a chat URL to sign in, back to that page', async () => {
    mockFreshSessionUser.mockResolvedValue(sessionUser(true));
    await expect(redirectOf(() => gate('/chat'))).resolves.toBe(
      'NEXT_REDIRECT;replace;/login?callbackURL=%2Fchat;307;',
    );
    await expect(
      redirectOf(() => gate('/chat/00000000-0000-4000-8000-000000000001')),
    ).resolves.toBe(
      'NEXT_REDIRECT;replace;/login?callbackURL=%2Fchat%2F00000000-0000-4000-8000-000000000001;307;',
    );
  });

  it('lets a signed-in user through to /chat', async () => {
    mockFreshSessionUser.mockResolvedValue(sessionUser(false));
    await expect(gate('/chat')).resolves.toMatchObject({ kind: 'user' });
  });
});

describe('guests on the chat pages (CAN-6924)', () => {
  const CHAT_ID = '00000000-0000-4000-8000-000000000001';

  it('/chat sends a guest to sign in, as when reached from the Marketplace without the layout gate', async () => {
    mockRequestSession.mockResolvedValue({ user: sessionUser(true) });
    await expect(redirectOf(() => ChatRoutePage())).resolves.toBe(
      'NEXT_REDIRECT;replace;/login?callbackURL=%2Fchat;307;',
    );
    expect(mockRenderChat).not.toHaveBeenCalled();
  });

  it('a chat URL sends a guest to sign in, back to that chat', async () => {
    mockFreshSessionUser.mockResolvedValue(sessionUser(true));
    await expect(
      redirectOf(() =>
        ChatThreadRoutePage({ params: Promise.resolve({ chatId: CHAT_ID }) }),
      ),
    ).resolves.toBe(
      `NEXT_REDIRECT;replace;/login?callbackURL=%2Fchat%2F${CHAT_ID};307;`,
    );
    expect(mockRenderChat).not.toHaveBeenCalled();
  });

  it('/chat renders for a signed-in user', async () => {
    mockRequestSession.mockResolvedValue({ user: sessionUser(false) });
    mockRenderChat.mockReturnValue('chat');
    await expect(ChatRoutePage()).resolves.toBe('chat');
  });
});

describe('guests on the credit balance and its stream (CAN-6924)', () => {
  const routes = [
    [
      'the balance',
      () =>
        getCredits(
          new Request('https://canopy.test/api/account/billing/credits'),
        ),
    ],
    [
      'its stream',
      () =>
        streamCredits(
          new Request('https://canopy.test/api/account/billing/credits/stream'),
        ),
    ],
  ] as const;

  it.each(routes)(
    'refuses a guest on %s exactly as no session',
    async (_name, read) => {
      mockFreshSessionUser.mockResolvedValue(null);
      const signedOut = await read();
      mockFreshSessionUser.mockResolvedValue(sessionUser(true));
      const guest = await read();
      expect(guest.status).toBe(401);
      expect(await guest.json()).toEqual({
        error: AUTH_GATE_ERRORS.unauthorized,
      });
      expect(signedOut.status).toBe(401);
      expect(await signedOut.json()).toEqual({
        error: AUTH_GATE_ERRORS.unauthorized,
      });
      expect(mockCreditsSummary).not.toHaveBeenCalled();
      expect(mockStreamRealtime).not.toHaveBeenCalled();
    },
  );

  it('serves a signed-in user their own balance and stream', async () => {
    mockFreshSessionUser.mockResolvedValue(sessionUser(false));
    const [balance, stream] = await Promise.all(
      routes.map(([, read]) => read()),
    );
    expect(balance.status).toBe(200);
    expect(await balance.json()).toEqual({ balance: 1 });
    expect(mockCreditsSummary).toHaveBeenCalledWith({
      id: 1,
      externalId: 'user-1',
    });
    expect(stream.status).toBe(200);
    expect(mockStreamRealtime).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { kind: 'owner', ownerType: 'USER', ownerUserId: 1 },
      }),
    );
  });
});
