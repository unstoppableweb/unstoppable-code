type ConnectionRow = {
  externalId: string;
  brandId: string;
  userApiKeyId?: number;
  sessionId?: number;
  tokenHash?: string;
};
const mockRows: ConnectionRow[] = [];

jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    webCoreConnection: {
      create: async ({ data }: { data: Omit<ConnectionRow, 'externalId'> }) => {
        const row = {
          externalId: `00000000-0000-4000-8000-00000000000${mockRows.length + 1}`,
          ...data,
        };
        mockRows.push(row);
        return { externalId: row.externalId };
      },
    },
  },
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: async () => ({
    ok: true,
    user: {
      apiKeyId: 3,
      apiKeySource: 'OAUTH_DESKTOP',
      id: 11,
      isServiceAccount: false,
    },
  }),
}));
const mockAccount = {
  id: 11,
  externalId: 'u-11',
  name: 'Desk User',
  email: 'desk@example.com',
  emailVerified: true,
  image: null,
  role: 'user',
  status: 'ACTIVE',
  twoFactorEnabled: true,
  isAnonymous: false,
  inviteLimit: 0,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  personalOrganizationId: 5,
  personalOrganizationExternalId: 'org-personal',
  organizationExternalIds: ['org-personal'],
  organizationTeamExternalIds: [],
};
jest.mock('@/lib/account/auth-gate-service', () => ({
  ...jest.requireActual<object>('@/lib/account/auth-gate-service'),
  loadCurrentAccountUser: async () => mockAccount,
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRequest: async () => ({ id: 'canopy' }),
}));
jest.mock('@/lib/web-core/identity', () => ({
  WebCoreIdentityUnavailableError: class extends Error {},
  webCoreIdentity: () => ({ authorityId: 'web-core:canopy' }),
  webCorePrincipalId: (user: { externalId: string }) =>
    `user:${user.externalId}`,
}));
jest.mock('@/lib/web-core/manifest', () => ({
  isWebCoreOperation: () => false,
  WEB_CORE_HANDLERS: {},
  webCoreGrants: () => new Set<string>(),
  webCoreRetryAfterTransient: () => undefined,
  webCoreManifestOperations: () => [],
  webCoreUnavailableOperations: async () => new Set<string>(),
}));
jest.mock('@/lib/web-core/pushes', () => ({ enqueueWebCorePush: jest.fn() }));
jest.mock('@/lib/web-core/streams', () => ({
  openWebCoreSubscription: jest.fn(),
}));
const mockGate = { deployment: true, flag: true };
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual<object>('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => mockGate.deployment,
}));
const mockFlagUsers: string[] = [];
// The real cloud surface resolver (CAN-7958) runs over a mocked flag read, so
// the deployment, configuration and flag checks are all the gate's own.
jest.mock('@/lib/feature-flags/context', () => ({
  ...jest.requireActual<object>('@/lib/feature-flags/context'),
  buildBrowserUserFeatureFlagContext: async (user: { externalId: string }) => {
    mockFlagUsers.push(user.externalId);
    return { kind: 'user', key: user.externalId };
  },
}));
jest.mock('@/lib/feature-flags/server', () => ({
  ...jest.requireActual<object>('@/lib/feature-flags/server'),
  variation: async () => mockGate.flag,
}));

import { POST } from '@/app/api/cloud/core/connections/route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { resolveWebCoreSession } from '../connections';
import { loaderRequest } from '../catalogs/operations';

const openRequest = (): Request =>
  new Request('https://canopy.example.com/api/cloud/core/connections', {
    method: 'POST',
    headers: { authorization: 'Bearer csk_desktop' },
  });

describe('desktop key connections through the cloud routes (CAN-5989)', () => {
  const originalEnv = process.env;
  afterAll(() => {
    process.env = originalEnv;
  });

  beforeEach(() => {
    // A configured cloud runtime: without these the gate answers 501.
    process.env = {
      ...originalEnv,
      AGENTIC_CORE_BASE_URL: 'https://core.example.com',
      AGENTIC_CORE_AUTH_TOKEN: 'token',
      AGENTIC_CORE_CLOUD_AGENT_ID: 'agent',
    };
    delete process.env.CANOPY_PORTAL_E2E;
    mockRows.length = 0;
    mockFlagUsers.length = 0;
    mockGate.deployment = true;
    mockGate.flag = true;
  });

  it('a desktop key opens a connection through the wrapped route, with no browser session', async () => {
    const response = await POST(openRequest());
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      connectionId: expect.any(String),
      connectionToken: expect.stringMatching(/^cwc_/),
    });
    expect(mockRows).toHaveLength(1);
    // The rollout flag targeted the key's user.
    expect(mockFlagUsers).toEqual(['u-11']);
  });

  it('the cloud rollout gate still applies to a desktop key', async () => {
    mockGate.flag = false;
    expect((await POST(openRequest())).status).toBe(404);
    mockGate.flag = true;
    mockGate.deployment = false;
    expect((await POST(openRequest())).status).toBe(404);
    expect(mockRows).toHaveLength(0);
  });

  it("a desktop-key request's session lookups, and a loader request built from it, return the key's user", async () => {
    const request = openRequest();
    const session = await resolveWebCoreSession(request);
    if (session instanceof Response) throw new Error('refused');
    // Handlers that resolve the session user from the request get the
    // verified caller, not a cookie lookup that finds none.
    await expect(
      getCurrentSessionUser(session.request, { allowAnonymous: true }),
    ).resolves.toEqual({ ok: true, user: mockAccount });
    await expect(getCurrentSessionUser(session.request)).resolves.toEqual({
      ok: true,
      user: mockAccount,
    });
    const derived = loaderRequest(session, '/api/cloud/models', {});
    await expect(
      getCurrentSessionUser(derived, { allowAnonymous: true }),
    ).resolves.toEqual({ ok: true, user: mockAccount });
  });
});
