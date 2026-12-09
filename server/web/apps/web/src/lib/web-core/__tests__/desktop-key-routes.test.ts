type ConnectionRow = {
  externalId: string;
  brandId: string;
  userApiKeyId?: number;
  sessionId?: number;
  tokenHash?: string;
};
const mockRows: ConnectionRow[] = [];

// A browser cookie that names no session: its open is refused 401.
jest.mock('@/lib/auth', () => ({
  auth: { api: { getSession: async () => null } },
}));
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
const mockKeyLookups = { count: 0 };
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: async () => {
    mockKeyLookups.count += 1;
    return {
      ok: true,
      user: {
        apiKeyId: 3,
        apiKeySource: 'OAUTH_DESKTOP',
        id: 11,
        isServiceAccount: false,
      },
    };
  },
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
const mockGate = { deployment: true };
// The real cloud surface resolver (CAN-7958) runs, so the deployment and
// configuration checks are the gate's own.
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual<object>('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => mockGate.deployment,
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
    mockGate.deployment = true;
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
  });

  it('the cloud deployment gate still applies to a desktop key', async () => {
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

  describe('per-client open limit', () => {
    // The limiter is per process, so each case uses its own credentials.
    const keyOpen = (key: string): Request =>
      new Request('https://canopy.example.com/api/cloud/core/connections', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}` },
      });
    const cookieOpen = (cookie: string): Request =>
      new Request('https://canopy.example.com/api/cloud/core/connections', {
        method: 'POST',
        headers: { cookie },
      });

    beforeEach(() => {
      process.env.CANOPY_WEB_CORE_OPEN_MAX_PER_CLIENT = '2';
      process.env.CANOPY_WEB_CORE_OPEN_WINDOW_SECONDS = '60';
      mockKeyLookups.count = 0;
    });
    afterEach(() => jest.restoreAllMocks());

    it('refuses a key past its opens in the window with 429 and Retry-After, before the key lookup and the insert', async () => {
      expect((await POST(keyOpen('csk_burst'))).status).toBe(201);
      expect((await POST(keyOpen('csk_burst'))).status).toBe(201);
      expect(mockKeyLookups.count).toBe(2);

      const refused = await POST(keyOpen('csk_burst'));
      expect(refused.status).toBe(429);
      expect(refused.headers.get('cache-control')).toBe('no-store');
      const retryAfter = Number(refused.headers.get('retry-after'));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(60);
      const body = await refused.text();
      expect(body).not.toContain('csk_burst');
      // No key lookup and no row.
      expect(mockKeyLookups.count).toBe(2);
      expect(mockRows).toHaveLength(2);
    });

    it('another key still opens while one is refused', async () => {
      await POST(keyOpen('csk_noisy'));
      await POST(keyOpen('csk_noisy'));
      expect((await POST(keyOpen('csk_noisy'))).status).toBe(429);
      expect((await POST(keyOpen('csk_quiet'))).status).toBe(201);
    });

    it('opens again once the window has passed', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      await POST(keyOpen('csk_window'));
      await POST(keyOpen('csk_window'));
      now.mockReturnValue(1_059_000);
      const refused = await POST(keyOpen('csk_window'));
      expect(refused.status).toBe(429);
      expect(refused.headers.get('retry-after')).toBe('1');
      now.mockReturnValue(1_060_000);
      expect((await POST(keyOpen('csk_window'))).status).toBe(201);
    });

    it('a limit of 0 turns it off', async () => {
      process.env.CANOPY_WEB_CORE_OPEN_MAX_PER_CLIENT = '0';
      for (let open = 0; open < 4; open += 1)
        expect((await POST(keyOpen('csk_off'))).status).toBe(201);
    });

    it('counts the active session cookie; the inactive family is never counted', async () => {
      // Jest is not production, so the plain family is the active one.
      const active = 'better-auth.session_token=active-session';
      expect((await POST(cookieOpen(active))).status).toBe(401);
      expect((await POST(cookieOpen(active))).status).toBe(401);
      expect((await POST(cookieOpen(active))).status).toBe(429);
      for (let open = 0; open < 3; open += 1)
        expect(
          (
            await POST(
              cookieOpen('__Secure-better-auth.session_token=inactive-session'),
            )
          ).status,
        ).toBe(401);
      // A request with no credential is not counted.
      for (let open = 0; open < 3; open += 1)
        expect((await POST(cookieOpen('theme=dark'))).status).toBe(401);
    });

    it('counts the session cookie when the bearer beside it changes on every open', async () => {
      const cookie = 'better-auth.session_token=rotating.session';
      const open = (junk: string): Request =>
        new Request('https://canopy.example.com/api/cloud/core/connections', {
          method: 'POST',
          headers: { authorization: `Bearer junk${junk}`, cookie },
        });
      expect((await POST(open('1'))).status).toBe(401);
      expect((await POST(open('2'))).status).toBe(401);
      expect((await POST(open('3'))).status).toBe(429);
    });

    it('counts an encoded or quoted copy of a session cookie in the same bucket', async () => {
      const name = 'better-auth.session_token';
      expect((await POST(cookieOpen(`${name}=encoded.session`))).status).toBe(
        401,
      );
      expect((await POST(cookieOpen(`${name}=encoded%2Esession`))).status).toBe(
        401,
      );
      expect((await POST(cookieOpen(`${name}="encoded.session"`))).status).toBe(
        429,
      );
      // A padded name is the same cookie to Better Auth's parser.
      expect(
        (await POST(cookieOpen(`theme=dark; ${name} = encoded.session`)))
          .status,
      ).toBe(429);
    });

    it('counts one session token in one bucket however its signature is spelled or it arrives', async () => {
      const name = 'better-auth.session_token';
      // atob ignores the 43rd character's two spare bits, so these verify alike.
      const signed = (last: string): string =>
        `signed.${'BwcH'.repeat(10)}Bw${last}=`;
      expect((await POST(cookieOpen(`${name}=${signed('c')}`))).status).toBe(
        401,
      );
      expect((await POST(cookieOpen(`${name}=${signed('d')}`))).status).toBe(
        401,
      );
      expect((await POST(cookieOpen(`${name}=${signed('e')}`))).status).toBe(
        429,
      );
      // The bearer plugin turns a signed or bare session token into the cookie.
      expect((await POST(keyOpen(signed('f')))).status).toBe(429);
      expect((await POST(keyOpen('signed'))).status).toBe(429);
    });
  });
});
