/**
 * The invite accept route redeems for the signed-in user, which for an
 * ACTIVE user joins the inviting organization. Only a top-level document
 * navigation, the app's own same-origin `cors`/`empty` client-side
 * navigation, or a client without fetch metadata may redeem. An image, a
 * frame's navigation or another fetch may not, whatever site it comes from:
 * Chromium sends the session cookie on an image redirected back here, WebKit
 * sends it from a shared artifact's frame (CAN-8411), and every browser
 * sends it on a same-origin image.
 */
const mockRedeem = jest.fn();
jest.mock('server-only', () => ({}));
jest.mock('@/lib/observability/api-route', () => ({
  publicRoute: (_e: string, h: unknown) => h,
}));
jest.mock('@/lib/auth', () => ({ auth: { api: { getSession: jest.fn() } } }));
jest.mock('@/lib/chat-organization-handoff', () => ({
  chatOrganizationHandoffPath: () => '/chat',
}));
jest.mock('@/lib/feature-flags/invites', () => ({
  isInviteLinksEnabledForBrowserUser: async () => true,
}));
jest.mock('@/lib/invite-service', () => ({
  InviteServiceError: class extends Error {},
  redeemInvite: async () => {
    mockRedeem();
    return 'already-active';
  },
  resolveRedeemableInviteOrgExternalId: async () => null,
}));
jest.mock('@/lib/client-ip', () => ({ resolveTrustedClientIp: () => null }));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUserAllowPending: async () => ({
    ok: true,
    user: { id: 1 },
  }),
}));

// eslint-disable-next-line import/first
import { GET } from '../route';

const call = (headers: Record<string, string>): Promise<Response> =>
  GET(new Request('https://canopy.example/invite/abc/accept', { headers }), {
    params: Promise.resolve({ code: 'abc' }),
  });

describe('invite accept', () => {
  beforeEach(() => mockRedeem.mockClear());

  it('refuses images, frame navigations and foreign fetches from any site', async () => {
    const forged: Record<string, string>[] = [
      {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'no-cors',
        'sec-fetch-dest': 'image',
      },
      {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      },
      {
        'sec-fetch-site': 'same-site',
        'sec-fetch-mode': 'no-cors',
        'sec-fetch-dest': 'image',
      },
      {
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'no-cors',
        'sec-fetch-dest': 'image',
      },
      {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'iframe',
      },
    ];
    for (const headers of forged) {
      expect((await call(headers)).headers.get('location')).toBe('/invite/abc');
    }
    expect(mockRedeem).not.toHaveBeenCalled();
  });

  it("redeems on navigations, the app's own Link fetch, and without fetch metadata", async () => {
    const allowed: Record<string, string>[] = [
      {
        'sec-fetch-site': 'none',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
      {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
      {
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      },
      {},
    ];
    for (const headers of allowed) {
      expect((await call(headers)).headers.get('location')).toBe('/chat');
    }
    expect(mockRedeem).toHaveBeenCalledTimes(4);
  });
});
