/** @jest-environment jsdom */
// ---------------------------------------------------------------------------
// Golden: web product analytics send only after an explicit opt in.
//
// The signed-in "What you share" sheet pre-checks Usage analytics, holds the
// cookie banner while it is up, records the step once saved, and never saves a
// category it did not show as on. The browser monitoring half of this golden
// (product actions and automatic actions dropped until allowed) lives with the
// hosted monitoring in
// `src/hosted/observability/__tests__/rum-consent-enforcement.golden.test.tsx`.
// ---------------------------------------------------------------------------

const mockStepWrites: Array<{ path: string; init: RequestInit | undefined }> =
  [];

jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string, init?: RequestInit): Promise<unknown> => {
    mockStepWrites.push({ path, init });
    return Promise.resolve({ ok: true, status: 204 });
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const COOKIE_NAME = 'canopy-cookie-preferences';

function clearConsentCookie(): void {
  document.cookie = `${COOKIE_NAME}=; max-age=0; path=/`;
}

function readConsentCookie(): Record<string, unknown> | null {
  const entry = document.cookie
    .split('; ')
    .find((cookie) => cookie.startsWith(`${COOKIE_NAME}=`));
  if (!entry) return null;
  const parsed: unknown = JSON.parse(
    decodeURIComponent(entry.slice(COOKIE_NAME.length + 1)),
  );
  if (typeof parsed !== 'object' || parsed === null) return null;
  return Object.fromEntries(Object.entries(parsed));
}

beforeEach(() => {
  jest.resetModules();
  clearConsentCookie();
  mockStepWrites.length = 0;
});

describe('signed-in "What you share" sheet', () => {
  interface Mounted {
    readonly host: HTMLElement;
    readonly pending: () => boolean | undefined;
    click(testId: string): Promise<void>;
    unmount(): void;
  }

  async function mountSheet(options: {
    readonly replay: boolean;
    readonly marketing: boolean;
    readonly legacyCookie?: Record<string, unknown>;
  }): Promise<Mounted> {
    if (options.legacyCookie) {
      document.cookie = `${COOKIE_NAME}=${encodeURIComponent(
        JSON.stringify({
          version: 1,
          updatedAt: Date.now() - 1_000,
          ...options.legacyCookie,
        }),
      )}; path=/`;
    }
    const React = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { CookieConsentProvider, useCookieConsent } =
      await import('@/components/cookie-consent-provider');
    const { DataChoicesSheet } =
      await import('@/components/onboarding/data-choices-sheet');
    const { parseCookiePreferences } =
      await import('@/lib/cookie-consent/preferences');
    const initial = options.legacyCookie
      ? parseCookiePreferences(
          document.cookie
            .split('; ')
            .find((cookie) => cookie.startsWith(`${COOKIE_NAME}=`))
            ?.slice(COOKIE_NAME.length + 1),
        )
      : null;

    const seen: boolean[] = [];
    function Probe(): null {
      seen.push(useCookieConsent().dataChoicesPending);
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await React.act(async () => {
      root.render(
        <CookieConsentProvider
          brandId="canopy"
          initialPreferences={initial}
          hasGatedIntegrations
          sessionReplayConfigured={options.replay}
          marketingConfigured={options.marketing}
        >
          <Probe />
          <DataChoicesSheet />
        </CookieConsentProvider>,
      );
    });

    return {
      host,
      pending: () => seen.at(-1),
      async click(testId: string): Promise<void> {
        const target = host.querySelector<HTMLElement>(
          `[data-testid="${testId}"]`,
        );
        if (!target) throw new Error(`Missing ${testId}`);
        await React.act(async () => {
          target.click();
        });
      },
      unmount(): void {
        React.act(() => root.unmount());
        host.remove();
      },
    };
  }

  it('pre-checks Usage analytics, holds the banner, and records the step on save', async () => {
    const sheet = await mountSheet({ replay: false, marketing: false });
    try {
      expect(
        sheet.host.querySelector('[data-testid="data-choices-sheet"]'),
      ).not.toBeNull();
      expect(sheet.pending()).toBe(true);
      expect(sheet.host.textContent).toContain(
        'Which features you use. Never your chats.',
      );

      await sheet.click('data-choices-sheet-save');

      // Hidden rows (no replay, no marketing) are never saved as on.
      expect(readConsentCookie()).toMatchObject({
        usageAnalytics: true,
        sessionRecordings: false,
        marketing: false,
      });
      expect(mockStepWrites).toEqual([
        {
          path: '/v1/account/onboarding/data-choices',
          init: { method: 'POST', keepalive: true },
        },
      ]);
      expect(
        sheet.host.querySelector('[data-testid="data-choices-sheet"]'),
      ).toBeNull();
      expect(sheet.pending()).toBe(false);
    } finally {
      sheet.unmount();
    }
  });

  it('turning the group off declines Usage analytics and recordings together', async () => {
    const sheet = await mountSheet({ replay: true, marketing: true });
    try {
      expect(sheet.host.textContent).toContain(
        'plus session recordings with your content hidden',
      );
      await sheet.click('data-choices-sheet-customize');
      expect(sheet.host.textContent).toContain('Session recordings');
      expect(sheet.host.textContent).toContain('Marketing tracking');

      await sheet.click('data-choices-sheet-group-usage-toggle');
      await sheet.click('data-choices-sheet-save');

      expect(readConsentCookie()).toMatchObject({
        usageAnalytics: false,
        sessionRecordings: false,
        marketing: false,
      });
    } finally {
      sheet.unmount();
    }
  });

  it('keeps an earlier decision for categories it does not show', async () => {
    const sheet = await mountSheet({
      replay: false,
      marketing: false,
      // A legacy cookie: never asked about Usage analytics.
      legacyCookie: { marketing: true, sessionRecordings: true },
    });
    try {
      await sheet.click('data-choices-sheet-save');
      expect(readConsentCookie()).toMatchObject({
        usageAnalytics: true,
        sessionRecordings: true,
        marketing: true,
      });
    } finally {
      sheet.unmount();
    }
  });
});
