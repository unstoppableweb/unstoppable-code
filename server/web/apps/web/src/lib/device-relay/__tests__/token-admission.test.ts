import { createHmac } from 'node:crypto';
import tokenVectors from '../../../../../../packages/protocol/src/device-relay/fixtures/token-vectors.json';
import { DeviceRelayTokenClaimsSchema } from '@canopy/protocol/device-relay';
import { POST } from '@/app/api/v1/device-relay/token/route';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { getCurrentSessionUser } from '@/lib/session-user';
import { readDeviceRelayConfig } from '../config';
import { mintDeviceRelayToken, signDeviceRelayToken } from '../token';
import { mintHostedDeviceRelayToken } from '../hosted-token';
import { isRemoteControlRequestOriginTrusted } from '../request-origin';
import { checkRemoteControlAdmissionEntitlement } from '@/lib/remote-control-entitlement';
import { rememberRelayInstall } from '../install-binding';

jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: jest.fn(),
  isGuestPrincipal: (user: CurrentCanopyApiUser) =>
    user.isAnonymous || user.apiKeySource === 'GUEST',
}));
jest.mock('@/lib/session-user', () => ({ getCurrentSessionUser: jest.fn() }));
jest.mock('../config', () => ({ readDeviceRelayConfig: jest.fn() }));
jest.mock('../install-binding', () => ({ rememberRelayInstall: jest.fn() }));
jest.mock('@/lib/remote-control-entitlement', () => ({
  checkRemoteControlAdmissionEntitlement: jest.fn(),
}));
jest.mock('@/lib/auth-origins', () => ({
  authTrustedOrigins: () => ['https://app.example.test'],
}));

const deviceId = Buffer.alloc(16).toString('base64url');
const config = {
  relayUrl: 'wss://relay.example.test/v2/connect',
  secret: 'test-secret',
};

function request(kind?: string, headers: HeadersInit = {}): Request {
  return new Request('https://app.example.test/api/v1/device-relay/token', {
    method: 'POST',
    headers,
    body: JSON.stringify({ deviceId, ...(kind === undefined ? {} : { kind }) }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValue({ ok: false, status: 401, error: 'Invalid API key' });
  // Full session shape is unnecessary at this transport boundary: only the
  // fields consumed by the route are projected from a successful auth read.
  jest.mocked(getCurrentSessionUser).mockImplementation(async () => ({
    ok: true,
    user: {
      id: 1,
      externalId: 'account-1',
      name: 'Person',
      email: 'person@example.test',
      image: null,
      role: 'DEVELOPER',
      status: 'ACTIVE',
      emailVerified: true,
      twoFactorEnabled: false,
      isAnonymous: false,
      inviteLimit: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      personalOrganizationId: 1,
      personalOrganizationExternalId: 'org',
      organizationExternalIds: ['org'],
      organizationTeamExternalIds: [],
    },
  }));
  jest.mocked(readDeviceRelayConfig).mockReturnValue(config);
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('allowed');
});

it('preserves legacy signed bytes and appends kind after the existing claims', () => {
  for (const kind of [
    undefined,
    'desktop',
    'mobile',
    'browser',
    'hosted',
  ] as const) {
    const claims = {
      v: 1 as const,
      userId: 'user',
      deviceId,
      expiresAt: 1700000000000,
      ...(kind ? { kind } : {}),
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const expected =
      payload +
      '.' +
      createHmac('sha256', config.secret).update(payload).digest('base64url');
    expect(signDeviceRelayToken(claims, config.secret)).toBe(expected);
    expect(
      DeviceRelayTokenClaimsSchema.parse(
        JSON.parse(Buffer.from(payload, 'base64url').toString()),
      ),
    ).toEqual(claims);
  }
  expect(
    mintDeviceRelayToken({
      userId: 'u',
      deviceId,
      kind: 'browser',
      config,
      now: 1000,
    }).expiresAt,
  ).toBe(new Date(601000).toISOString());
});

it.each(['hosted', 'unknown'])(
  'refuses public %s minting before authentication',
  async (kind) => {
    const response = await POST(request(kind));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('invalid_request');
    expect(getCurrentSessionUser).not.toHaveBeenCalled();
    expect(getCurrentCanopyApiUser).not.toHaveBeenCalled();
  },
);

it.each([undefined, 'desktop'])(
  'never substitutes a session for desktop API-key authentication (%s)',
  async (kind) => {
    expect(
      (
        await POST(
          request(kind, {
            cookie: 'session',
            authorization: 'Bearer mobile-session',
          }),
        )
      ).status,
    ).toBe(401);
    expect(getCurrentSessionUser).not.toHaveBeenCalled();
  },
);

it('requires exact browser origin and strips bearer before cookie authentication', async () => {
  for (const origin of [
    undefined,
    'null',
    'https://attacker.test',
    'https://app.example.test/',
  ]) {
    const headers: Record<string, string> = origin ? { origin } : {};
    const response = await POST(request('browser', headers));
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('origin_mismatch');
  }
  const response = await POST(
    request('browser', {
      origin: 'https://app.example.test',
      authorization: 'Bearer api-key',
      cookie: 'session',
    }),
  );
  expect(response.status).toBe(200);
  const authenticated = jest.mocked(getCurrentSessionUser).mock.calls[0]?.[0];
  expect(authenticated?.headers.get('authorization')).toBeNull();
  expect(authenticated?.headers.get('cookie')).toBe('session');
  expect(getCurrentCanopyApiUser).not.toHaveBeenCalled();
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('requires mobile bearer, excludes cookies and mints only mobile authority', async () => {
  expect((await POST(request('mobile', { cookie: 'session' }))).status).toBe(
    401,
  );
  const response = await POST(
    request('mobile', {
      authorization: 'Bearer session',
      cookie: 'other-session',
    }),
  );
  expect(response.status).toBe(200);
  const authenticated = jest.mocked(getCurrentSessionUser).mock.calls[0]?.[0];
  expect(authenticated?.headers.get('cookie')).toBeNull();
  expect(authenticated?.headers.get('authorization')).toBe('Bearer session');
  const { token } = await response.json();
  const claims = JSON.parse(
    Buffer.from(token.split('.')[0], 'base64url').toString(),
  );
  expect(claims).toMatchObject({ userId: 'account-1', kind: 'mobile' });
});

it('returns distinct entitlement, session and configuration refusals', async () => {
  const browser = () =>
    request('browser', {
      origin: 'https://app.example.test',
      cookie: 'session',
    });
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('denied');
  expect((await (await POST(browser())).json()).code).toBe(
    'entitlement_denied',
  );
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('unavailable');
  expect((await (await POST(browser())).json()).code).toBe(
    'entitlement_unavailable',
  );
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('allowed');
  jest.mocked(readDeviceRelayConfig).mockReturnValue(null);
  expect((await (await POST(browser())).json()).code).toBe(
    'device_relay_not_configured',
  );
  jest.mocked(getCurrentSessionUser).mockResolvedValue({
    ok: false,
    response: new Response(null, { status: 401 }),
  });
  expect((await (await POST(browser())).json()).code).toBe('unauthorized');
});

const apiUser: CurrentCanopyApiUser = {
  apiKeyId: 1,
  apiKeySource: 'MANUAL',
  id: 1,
  externalId: 'account-1',
  name: 'User',
  email: 'u@example.test',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  personalOrganizationId: 1,
  personalOrganizationExternalId: 'org',
  organizationIds: [1],
  organizationTeamIds: [],
  organizationExternalIds: ['org'],
  organizationTeamExternalIds: [],
};

it('keeps desktop minting entitlement-free and rejects guest/service credentials', async () => {
  jest
    .mocked(getCurrentCanopyApiUser)
    .mockResolvedValue({ ok: true, user: apiUser });
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(checkRemoteControlAdmissionEntitlement).not.toHaveBeenCalled();
  for (const restricted of [
    { ...apiUser, isAnonymous: true },
    { ...apiUser, isServiceAccount: true },
    { ...apiUser, apiKeySource: 'GUEST' as const },
  ]) {
    jest
      .mocked(getCurrentCanopyApiUser)
      .mockResolvedValue({ ok: true, user: restricted });
    expect((await (await POST(request())).json()).code).toBe(
      'personal_account_required',
    );
  }
});

it.each(['0f8c5e3a-6b1d-4c2e-9a7f-3d5b8e1c2a4f', 'legacy-portal-client'])(
  'accepts a desktop install ID (%s) without making it a token claim',
  async (installId) => {
    jest
      .mocked(getCurrentCanopyApiUser)
      .mockResolvedValue({ ok: true, user: apiUser });
    const response = await POST(
      new Request('https://app.example.test/api/v1/device-relay/token', {
        method: 'POST',
        body: JSON.stringify({ deviceId, kind: 'desktop', installId }),
      }),
    );
    expect(response.status).toBe(200);
    const { token } = await response.json();
    const claims = JSON.parse(
      Buffer.from(token.split('.')[0], 'base64url').toString(),
    );
    expect(claims).toEqual({
      v: 1,
      userId: 'account-1',
      deviceId,
      kind: 'desktop',
      expiresAt: expect.any(Number),
    });
    expect(rememberRelayInstall).toHaveBeenCalledWith(1, installId, deviceId);
  },
);

it('rechecks hosted entitlement and configuration on every private mint', async () => {
  const first = await mintHostedDeviceRelayToken(apiUser, deviceId);
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error('Hosted mint failed');
  const claims = JSON.parse(
    Buffer.from(first.token.token.split('.')[0] ?? '', 'base64url').toString(),
  );
  expect(claims.kind).toBe('hosted');
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('denied');
  expect(await mintHostedDeviceRelayToken(apiUser, deviceId)).toEqual({
    ok: false,
    code: 'entitlement_denied',
  });
  expect(checkRemoteControlAdmissionEntitlement).toHaveBeenCalledTimes(2);
  jest
    .mocked(checkRemoteControlAdmissionEntitlement)
    .mockResolvedValue('allowed');
  jest.mocked(readDeviceRelayConfig).mockReturnValueOnce(null);
  expect(await mintHostedDeviceRelayToken(apiUser, deviceId)).toEqual({
    ok: false,
    code: 'device_relay_not_configured',
  });
  expect(
    await mintHostedDeviceRelayToken(
      { ...apiUser, isServiceAccount: true },
      deviceId,
    ),
  ).toEqual({ ok: false, code: 'personal_account_required' });
});

it('matches the token vectors verified by the real relay', () => {
  for (const vector of tokenVectors) {
    expect(
      signDeviceRelayToken(
        DeviceRelayTokenClaimsSchema.parse(vector.claims),
        vector.secret,
      ),
    ).toBe(vector.token);
  }
});

it('uses the trusted deployment resolver without accepting arbitrary forwarded origins', () => {
  expect(
    isRemoteControlRequestOriginTrusted(
      new Request('http://internal:3000/api/v1/device-relay/token', {
        headers: {
          origin: 'https://app.example.test',
          'x-forwarded-host': 'app.example.test',
          'x-forwarded-proto': 'https',
        },
      }),
    ),
  ).toBe(true);
  for (const headers of [
    {
      origin: 'https://attacker.test',
      'x-forwarded-host': 'attacker.test',
      'x-forwarded-proto': 'https',
    },
    {
      origin: 'https://app.example.test',
      'x-forwarded-host': 'attacker.test',
      'x-forwarded-proto': 'https',
    },
    {
      origin: 'https://app.example.test',
      'x-forwarded-host': 'app.example.test',
      'x-forwarded-proto': 'http',
    },
  ]) {
    expect(
      isRemoteControlRequestOriginTrusted(
        new Request('http://internal:3000/api/v1/device-relay/token', {
          headers,
        }),
      ),
    ).toBe(false);
  }
});
