// ---------------------------------------------------------------------------
// Golden: a caller-supplied X-Forwarded-For entry never becomes a web
// rate-limit key or a stored audit IP (CAN-7951).
//
// Requests carry the production chain `<spoof>, <visitor>, <fastly>, <lb>`
// with `CANOPY_TRUSTED_PROXY_HOPS=2`, rotating the left-most entry on every
// request. The visitor is the only address any limiter or audit record may
// use; a chain the deployment can't vouch for resolves to nothing.
// ---------------------------------------------------------------------------

const mockGuestMints: Array<{ createdIp: string | null | undefined }> = [];
const mockCreatedKeys: Array<{ createdIp: string | null }> = [];

jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_endpoint: string, handler: unknown) => handler,
  accountRoute: (_endpoint: string, handler: unknown) => handler,
}));
jest.mock('@/lib/brand', () => ({
  requireBrandForRoute: async () => ({ id: 1, displayName: 'Canopy' }),
}));
jest.mock('@/lib/guest-auth-service', () => ({
  mintGuestSession: async (input: { createdIp?: string | null }) => {
    mockGuestMints.push({ createdIp: input.createdIp });
    return { ok: true };
  },
}));
jest.mock('@/lib/desktop-oauth-service', () => ({
  DesktopOAuthServiceError: class DesktopOAuthServiceError extends Error {
    status = 500;
  },
}));
jest.mock('@/app/api/account/api-keys/_lib', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: { id: 7 } }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    userApiKey: {
      create: async ({
        data,
      }: {
        data: { name: string; createdIp: string | null };
      }) => {
        mockCreatedKeys.push({ createdIp: data.createdIp });
        return {
          externalId: 'key-1',
          name: data.name,
          source: 'MANUAL',
          createdIp: data.createdIp,
          createdAt: new Date(0),
          lastUsedAt: null,
        };
      },
    },
    user: { findUnique: async () => null },
  },
}));
jest.mock('@/lib/auth-link/auth-link-service', () => ({
  consumeAuthLinkCode: async () => null,
}));
jest.mock('@/lib/request-origin', () => ({
  getRequestOrigin: async () => 'https://canopy.test',
}));
jest.mock('@/lib/auth', () => ({ auth: {} }));
jest.mock('better-auth/crypto', () => ({ makeSignature: async () => 'sig' }));
jest.mock('@/lib/two-factor-session', () => ({
  buildTwoFactorProofCookies: () => [],
  createTwoFactorCookieValue: () => '',
  sessionScopeForCookieDomain: () => 'host',
}));
jest.mock('@/lib/backend-api/session-scope', () => ({
  movedSessionMirrorSetCookies: () => [],
}));

import { GET as consumeAuthLink } from '@/app/api/v1/[brandNamespace]/auth-link/consume/route';
import { POST as mintGuest } from '@/app/api/v1/[brandNamespace]/desktop-auth/guest/route';
import { POST as createApiKey } from '@/app/api/account/api-keys/route';

const AUTH_LINK_LIMIT = 60;
const GUEST_DEVICE_LIMIT = 30;
const FASTLY = '151.101.1.1';
const LB = '35.191.0.1';
const BRAND_CONTEXT = { params: Promise.resolve({ brandNamespace: 'canopy' }) };

const savedHops = process.env.CANOPY_TRUSTED_PROXY_HOPS;
const savedGatewayHosts = process.env.BACKEND_API_GATEWAY_HOSTS;
let spoofCounter = 0;

function prodChain(visitor: string): string {
  spoofCounter += 1;
  const spoof = `203.0.113.${(spoofCounter % 250) + 1}`;
  return `${spoof}, ${visitor}, ${FASTLY}, ${LB}`;
}

function consumeRequest(visitor: string): Request {
  return new Request(
    'https://canopy.test/api/v1/canopy/auth-link/consume?code=invalid',
    { headers: { 'x-forwarded-for': prodChain(visitor) } },
  );
}

function guestRequest(forwardedFor: string, clientDeviceId: string): Request {
  return new Request('https://canopy.test/api/v1/canopy/desktop-auth/guest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': forwardedFor,
    },
    body: JSON.stringify({ clientDeviceId }),
  });
}

function apiKeyRequest(forwardedFor: string): Request {
  return new Request('https://canopy.test/api/account/api-keys', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': forwardedFor,
    },
    body: JSON.stringify({ name: 'golden' }),
  });
}

beforeAll(() => {
  process.env.CANOPY_TRUSTED_PROXY_HOPS = '2';
  delete process.env.BACKEND_API_GATEWAY_HOSTS;
  jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 26, 12));
});

afterAll(() => {
  jest.restoreAllMocks();
  if (savedHops === undefined) delete process.env.CANOPY_TRUSTED_PROXY_HOPS;
  else process.env.CANOPY_TRUSTED_PROXY_HOPS = savedHops;
  if (savedGatewayHosts === undefined)
    delete process.env.BACKEND_API_GATEWAY_HOSTS;
  else process.env.BACKEND_API_GATEWAY_HOSTS = savedGatewayHosts;
});

beforeEach(() => {
  mockGuestMints.length = 0;
  mockCreatedKeys.length = 0;
});

describe('Trusted client IP for web rate limits and audit records', () => {
  it('keeps the auth-link limit on the visitor when the left-most entry rotates', async () => {
    const visitor = '198.51.100.10';
    for (let i = 0; i < AUTH_LINK_LIMIT; i += 1) {
      const response = await consumeAuthLink(
        consumeRequest(visitor),
        BRAND_CONTEXT,
      );
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe(
        'https://canopy.test/login',
      );
    }
    const limited = await consumeAuthLink(
      consumeRequest(visitor),
      BRAND_CONTEXT,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toMatch(/^\d+$/);

    const other = await consumeAuthLink(
      consumeRequest('198.51.100.11'),
      BRAND_CONTEXT,
    );
    expect(other.status).not.toBe(429);
  });

  it('records the visitor as the guest mint audit IP', async () => {
    const response = await mintGuest(
      guestRequest(prodChain('198.51.100.20'), 'golden-guest-audit'),
      BRAND_CONTEXT,
    );
    expect(response.status).toBe(200);
    expect(mockGuestMints).toEqual([{ createdIp: '198.51.100.20' }]);
  });

  it('records the visitor as the API key created IP', async () => {
    const response = await createApiKey(
      apiKeyRequest(prodChain('198.51.100.30')),
    );
    expect(response.status).toBe(201);
    expect(mockCreatedKeys).toEqual([{ createdIp: '198.51.100.30' }]);
  });

  it('keeps the guest limiter on the visitor despite a rotating spoof', async () => {
    const visitor = '198.51.100.40';
    for (let i = 0; i < GUEST_DEVICE_LIMIT; i += 1) {
      const response = await mintGuest(
        guestRequest(prodChain(visitor), 'golden-guest-limit'),
        BRAND_CONTEXT,
      );
      expect(response.status).toBe(200);
    }
    const limited = await mintGuest(
      guestRequest(prodChain(visitor), 'golden-guest-limit'),
      BRAND_CONTEXT,
    );
    expect(limited.status).toBe(429);
  });

  it('stores no audit IP for a chain the deployment cannot vouch for', async () => {
    const response = await createApiKey(apiKeyRequest('203.0.113.250'));
    expect(response.status).toBe(201);
    expect(mockCreatedKeys).toEqual([{ createdIp: null }]);
  });
});
