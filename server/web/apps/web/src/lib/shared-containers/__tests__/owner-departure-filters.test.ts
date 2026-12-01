jest.mock('@/lib/observability/api-route', () => ({
  accountRoute: (_name: string, handler: unknown) => handler,
  v1Route: (_name: string, handler: unknown) => handler,
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: jest.fn(),
}));
jest.mock('@/lib/plans/plan-web-session', () => ({
  getCanopyApiUserForWebSession: jest.fn(),
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: jest.fn(),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/shared-resources/shared-resource-auth', () => ({
  SharedResourceAuthError: class extends Error {},
}));
jest.mock('@/lib/teams/team-service', () => ({
  TeamServiceError: class extends Error {},
}));
jest.mock('@/lib/shared-containers/owner-departure-service', () => ({
  listSharedContainerOwnerDepartures: jest.fn(async () => []),
}));

import { GET as accountGet } from '@/app/api/account/shared-containers/owner-departures/route';
import { GET as v1Get } from '@/app/api/v1/shared-containers/owner-departures/route';
import {
  getCurrentCanopyApiUser,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { getCanopyApiUserForWebSession } from '@/lib/plans/plan-web-session';
import { getCurrentSessionUser } from '@/lib/session-user';
import { OWNER_DEPARTURE_ACCOUNT_HEADER } from '@/lib/shared-containers/owner-departure-account';
import { listSharedContainerOwnerDepartures } from '@/lib/shared-containers/owner-departure-service';

const user: CurrentCanopyApiUser = {
  id: 1,
  externalId: 'b1111111-1111-4111-8111-111111111111',
  name: 'Recipient',
  email: 'recipient@example.test',
  image: null,
  role: 'DEVELOPER',
  status: 'ACTIVE',
  isAnonymous: false,
  isServiceAccount: false,
  apiKeyId: 1,
  apiKeySource: 'MANUAL',
  personalOrganizationId: null,
  personalOrganizationExternalId: null,
  organizationIds: [],
  organizationTeamIds: [],
  organizationExternalIds: [],
  organizationTeamExternalIds: [],
};
const sessionUser: CurrentAccountUser = {
  ...user,
  emailVerified: true,
  twoFactorEnabled: false,
  inviteLimit: 0,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};
const organizationId = 'a1111111-1111-4111-8111-111111111111';

describe.each([
  { surface: 'account', handler: accountGet, serviceSurface: 'account' },
  { surface: 'v1', handler: v1Get, serviceSurface: 'desktop' },
])('$surface notice endpoint', ({ surface, handler, serviceSurface }) => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(getCurrentSessionUser)
      .mockResolvedValue({ ok: true, user: sessionUser });
    jest.mocked(getCanopyApiUserForWebSession).mockResolvedValue(user);
    jest.mocked(getCurrentCanopyApiUser).mockResolvedValue({ ok: true, user });
  });

  function request(query: string): Request {
    return new Request(
      `https://example.test/api/${surface}/shared-containers/owner-departures${query}`,
      { headers: { [OWNER_DEPARTURE_ACCOUNT_HEADER]: user.externalId } },
    );
  }

  it.each(['', '%20%09', 'invalid'])(
    'rejects a present invalid filter (%s)',
    async (value) => {
      const response = await handler(request(`?organizationId=${value}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'organizationId must be a UUID',
      });
      expect(listSharedContainerOwnerDepartures).not.toHaveBeenCalled();
    },
  );

  it.each([
    { query: '', parsed: undefined },
    {
      query: `?organizationId=%20${organizationId}%20`,
      parsed: organizationId,
    },
  ])(
    'accepts a valid or omitted filter ($query)',
    async ({ query, parsed }) => {
      const response = await handler(request(query));
      expect(response.status).toBe(200);
      expect(listSharedContainerOwnerDepartures).toHaveBeenCalledWith(user, {
        organizationId: parsed,
        surface: serviceSurface,
      });
    },
  );
});
