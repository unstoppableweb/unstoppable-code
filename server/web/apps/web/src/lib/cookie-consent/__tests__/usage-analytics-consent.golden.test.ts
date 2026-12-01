// ---------------------------------------------------------------------------
// Golden: web product analytics are opt in.
//
// A legacy two-key consent cookie is still a decision, with Usage analytics
// off; a non-boolean `usageAnalytics` rejects the cookie; and the signed-in "What you share" step route records the step once per
// account, refusing callers without a browser session. Enforcement in the
// browser is covered by usage-analytics-enforcement.golden.test.tsx.
// ---------------------------------------------------------------------------

const mockSql: string[] = [];
let mockAuth:
  | { ok: true; user: { id: number } }
  | { ok: false; response: Response } = { ok: true, user: { id: 7 } };

jest.mock('@/lib/observability/api-route', () => ({
  v1Route: (_endpoint: string, handler: unknown) => handler,
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => mockAuth,
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    $executeRaw: async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<number> => {
      mockSql.push(`${strings.join('?')}|${values.join(',')}`);
      return 1;
    },
  },
}));

import { POST } from '@/app/api/v1/account/onboarding/data-choices/route';
import { DATA_CHOICES_ONBOARDING_STEP } from '@/lib/account/onboarding-profile-service';
import {
  CONSENT_CATEGORIES,
  CONSENT_CATEGORY_DEFAULTS,
  CONSENT_INTEGRATIONS,
  COOKIE_CONSENT_POLICY_VERSION,
} from '@/lib/cookie-consent/config';
import {
  createCookiePreferences,
  isCategoryAllowed,
  isIntegrationAllowed,
  parseCookiePreferences,
  sameConsentChoices,
  serializeCookiePreferences,
} from '@/lib/cookie-consent/preferences';

const NOW = Date.UTC(2026, 10, 24);

function rawCookie(fields: Record<string, unknown>): string {
  return encodeURIComponent(
    JSON.stringify({
      version: COOKIE_CONSENT_POLICY_VERSION,
      updatedAt: NOW - 1_000,
      ...fields,
    }),
  );
}

describe('Usage analytics consent category', () => {
  it('is off by default and gates only product actions', () => {
    expect(CONSENT_CATEGORIES).toEqual([
      'marketing',
      'usageAnalytics',
      'sessionRecordings',
    ]);
    expect(CONSENT_CATEGORY_DEFAULTS.usageAnalytics).toBe(false);
    expect(CONSENT_INTEGRATIONS.productActions.control).toBe('usageAnalytics');
    expect(isIntegrationAllowed('productActions', null)).toBe(false);
  });

  it('parses a legacy two-key cookie as decided, with Usage analytics off', () => {
    const legacy = parseCookiePreferences(
      rawCookie({ marketing: false, sessionRecordings: true }),
      NOW,
    );
    expect(legacy).not.toBeNull();
    expect(legacy).not.toHaveProperty('usageAnalytics');
    expect(isCategoryAllowed('usageAnalytics', legacy)).toBe(false);
    // Recordings stay independent of the new category.
    expect(isCategoryAllowed('sessionRecordings', legacy)).toBe(true);
    // Never asked differs from a stored "off", so saving "off" records it.
    expect(
      sameConsentChoices(legacy, {
        marketing: false,
        usageAnalytics: false,
        sessionRecordings: true,
      }),
    ).toBe(false);
  });

  it('rejects the whole cookie when usageAnalytics is not a boolean', () => {
    expect(
      parseCookiePreferences(
        rawCookie({
          marketing: true,
          usageAnalytics: 'yes',
          sessionRecordings: true,
        }),
        NOW,
      ),
    ).toBeNull();
  });

  it('round-trips a fresh decision with an explicit Usage analytics answer', () => {
    const fresh = createCookiePreferences(
      { marketing: false, usageAnalytics: true, sessionRecordings: false },
      NOW,
    );
    const parsed = parseCookiePreferences(
      serializeCookiePreferences(fresh),
      NOW,
    );
    expect(parsed).toEqual(fresh);
    expect(isCategoryAllowed('usageAnalytics', parsed)).toBe(true);
  });
});

describe('POST /api/v1/account/onboarding/data-choices', () => {
  beforeEach(() => {
    mockSql.length = 0;
    mockAuth = { ok: true, user: { id: 7 } };
  });

  it('records the data-choices step with one idempotent upsert', async () => {
    const response = await POST(
      new Request('http://localhost/api/v1/account/onboarding/data-choices', {
        method: 'POST',
      }),
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mockSql).toHaveLength(1);
    expect(mockSql[0]).toContain('ON CONFLICT (user_id)');
    expect(mockSql[0]).toContain(DATA_CHOICES_ONBOARDING_STEP);
  });

  it('refuses a caller without a browser session and records nothing', async () => {
    mockAuth = { ok: false, response: new Response(null, { status: 401 }) };
    const response = await POST(
      new Request('http://localhost/api/v1/account/onboarding/data-choices', {
        method: 'POST',
      }),
    );
    expect(response.status).toBe(401);
    expect(mockSql).toHaveLength(0);
  });
});
