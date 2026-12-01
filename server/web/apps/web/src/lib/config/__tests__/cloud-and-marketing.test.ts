/**
 * @jest-environment node
 */
const mockFlag = { value: true };
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async (user: { externalId: string }) => ({
    kind: 'user',
    key: user.externalId,
  }),
}));
jest.mock('@/lib/feature-flags/server', () => ({
  ...jest.requireActual<object>('@/lib/feature-flags/server'),
  variation: async () => mockFlag.value,
}));
const mockSession: { response: Response | null } = { response: null };
jest.mock('@/lib/session-user', () => ({
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
  getCurrentSessionUser: async () =>
    mockSession.response
      ? { ok: false, response: mockSession.response }
      : { ok: true, user: SURFACE_USER },
}));

// The marketing routes resolve the brand and origin from the request headers.
const mockRequest: { headers: Headers } = { headers: new Headers() };
jest.mock('next/headers', () => ({
  headers: async () => mockRequest.headers,
}));
const mockViewer: { session: unknown } = { session: null };
jest.mock('@/lib/marketing-chrome-flags', () => ({
  ...jest.requireActual<object>('@/lib/marketing-chrome-flags'),
  resolveMarketingViewerSession: async () => mockViewer.session,
}));
// The smart-link route's module graph loads the auth server and the database
// client; the cases here stop before either is used.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));

import { GET as getBlogFeed } from '../../../app/(marketing)/blog/rss.xml/route';
import { GET as getSmartLink } from '../../../app/(marketing)/go/[key]/route';
import { GET as getLlmsTxt } from '../../../app/(marketing)/llms.txt/route';
import HomePage from '../../../app/(marketing)/page';
import sitemap from '../../../app/sitemap';
import { requireMarketingBrandForCurrentRequest } from '../../unstoppable-marketing-brand';
import { resolveCloudSurface } from '../../feature-flags/cloud';
import {
  cloudSurfaceRefusal,
  cloudSurfaceRefusalFor,
} from '../../observability/api-route';

const SURFACE_USER = {
  externalId: 'u-1',
  email: 'u1@example.org',
  name: 'User One',
  role: 'user',
  organizationExternalIds: [],
  personalOrganizationExternalId: 'org-1',
  organizationTeamExternalIds: [],
};

const CONFIGURED = {
  AGENTIC_CORE_BASE_URL: 'https://core.example.org',
  AGENTIC_CORE_AUTH_TOKEN: 'token',
  AGENTIC_CORE_CLOUD_AGENT_ID: 'agent',
};

const ORIGINAL_ENV = process.env;

function setEnv(env: Record<string, string>): void {
  process.env = { ...ORIGINAL_ENV };
  for (const name of [
    'CANOPY_PORTAL_E2E',
    'CANOPY_PORTAL_E2E_CLOUD_AGENTS',
    'AGENTIC_CORE_ENABLED',
    'AGENTIC_CORE_BASE_URL',
    'AGENTIC_CORE_AUTH_TOKEN',
    'AGENTIC_CORE_CLOUD_AGENT_ID',
    'CANOPY_WEB_MARKETING_SITE',
    'CANOPY_WEB_DEFAULT_BRAND',
    'CANOPY_WEB_SEARCH_INDEXING',
  ]) {
    delete process.env[name];
  }
  Object.assign(process.env, env);
}

afterEach(() => {
  process.env = ORIGINAL_ENV;
  mockFlag.value = true;
  mockSession.response = null;
  mockRequest.headers = new Headers();
  mockViewer.session = null;
});

async function refusal(): Promise<{ status: number; body: unknown } | null> {
  const response = await cloudSurfaceRefusalFor(SURFACE_USER);
  if (response === null) return null;
  return { status: response.status, body: await response.json() };
}

describe('cloud surface without Agentic Core', () => {
  it('answers 501 capability_unavailable when unconfigured or partly configured', async () => {
    setEnv({});
    await expect(resolveCloudSurface(SURFACE_USER)).resolves.toBe(
      'unconfigured',
    );
    await expect(refusal()).resolves.toEqual({
      status: 501,
      body: { error: 'capability_unavailable' },
    });
    setEnv({ AGENTIC_CORE_BASE_URL: CONFIGURED.AGENTIC_CORE_BASE_URL });
    await expect(refusal()).resolves.toEqual({
      status: 501,
      body: { error: 'capability_unavailable' },
    });
  });

  it('keeps 404 for the kill switch and the flag, and opens when both allow', async () => {
    setEnv({ ...CONFIGURED, AGENTIC_CORE_ENABLED: 'false' });
    await expect(resolveCloudSurface(SURFACE_USER)).resolves.toBe('disabled');
    await expect(refusal()).resolves.toEqual({
      status: 404,
      body: { error: 'not found' },
    });
    setEnv(CONFIGURED);
    mockFlag.value = false;
    await expect(refusal()).resolves.toEqual({
      status: 404,
      body: { error: 'not found' },
    });
    mockFlag.value = true;
    await expect(refusal()).resolves.toBeNull();
  });

  it('keeps the E2E harness opt-in first, without Agentic Core settings', async () => {
    setEnv({ CANOPY_PORTAL_E2E: '1', CANOPY_PORTAL_E2E_CLOUD_AGENTS: '1' });
    await expect(resolveCloudSurface(SURFACE_USER)).resolves.toBe('available');
    setEnv({ CANOPY_PORTAL_E2E: '1' });
    await expect(resolveCloudSurface(SURFACE_USER)).resolves.toBe('disabled');
  });

  it('ignores the E2E harness opt-in in a production build (CAN-8179)', async () => {
    const harness = {
      NODE_ENV: 'production',
      CANOPY_PORTAL_E2E: '1',
      CANOPY_PORTAL_E2E_CLOUD_AGENTS: '1',
    };
    setEnv(harness);
    await expect(resolveCloudSurface(SURFACE_USER)).resolves.toBe(
      'unconfigured',
    );
    setEnv({ ...harness, ...CONFIGURED });
    mockFlag.value = false;
    await expect(resolveCloudSurface(SURFACE_USER)).resolves.toBe('disabled');
    mockFlag.value = true;
    await expect(resolveCloudSurface(SURFACE_USER)).resolves.toBe('available');
  });

  it('answers an unauthenticated caller as before, not 501', async () => {
    setEnv({});
    mockSession.response = Response.json(
      { error: 'unauthorized' },
      { status: 401 },
    );
    const response = await cloudSurfaceRefusal(
      new Request('https://canopy.example.org/api/cloud/chats'),
    );
    expect(response?.status).toBe(401);
  });

  it('hides the cloud UI from pages when unconfigured', async () => {
    setEnv({});
    const { isCloudAgentsEnabledForBrowserUser } =
      await import('../../feature-flags/cloud');
    await expect(
      isCloudAgentsEnabledForBrowserUser(SURFACE_USER),
    ).resolves.toBe(false);
  });
});

describe('marketing switch', () => {
  function brandModule(
    env: Record<string, string>,
  ): typeof import('../../brand') {
    setEnv({ NODE_ENV: 'production', ...env });
    let loaded: typeof import('../../brand') | undefined;
    jest.isolateModules(() => {
      loaded = jest.requireActual<typeof import('../../brand')>('../../brand');
    });
    if (!loaded) throw new Error('brand module did not load');
    return loaded;
  }

  it("serves the pack's brands unchanged when on", () => {
    const brand = brandModule({});
    expect(
      brand.resolveBrandById('unstoppable-code')?.web.marketing,
    ).toBeDefined();
    expect(brand.isMarketingSwitchedOffFor('unstoppable-code')).toBe(false);
  });

  it('strips the marketing block everywhere brands are resolved when off', () => {
    const brand = brandModule({
      CANOPY_WEB_MARKETING_SITE: 'off',
      CANOPY_WEB_DEFAULT_BRAND: 'unstoppable-code',
    });
    expect(
      brand.resolveBrandById('unstoppable-code')?.web.marketing,
    ).toBeUndefined();
    expect(
      brand.resolveBrandFromHost('unstoppable.ai')?.web.marketing,
    ).toBeUndefined();
    expect(brand.getDefaultBrand().web.marketing).toBeUndefined();
    expect(brand.isMarketingSwitchedOffFor('unstoppable-code')).toBe(true);
    // A brand without a block is the same either way.
    expect(brand.isMarketingSwitchedOffFor('canopy')).toBe(false);
    expect(brand.resolveBrandById('canopy')).toEqual(
      brandModule({}).resolveBrandById('canopy'),
    );
  });

  it('reads the switch at request time, so one process can flip it', () => {
    const brand = brandModule({});
    expect(
      brand.resolveBrandById('unstoppable-code')?.web.marketing,
    ).toBeDefined();
    process.env.CANOPY_WEB_MARKETING_SITE = 'off';
    expect(
      brand.resolveBrandById('unstoppable-code')?.web.marketing,
    ).toBeUndefined();
    process.env.CANOPY_WEB_MARKETING_SITE = 'on';
    expect(
      brand.resolveBrandById('unstoppable-code')?.web.marketing,
    ).toBeDefined();
  });
});

describe('marketing routes when the switch is off', () => {
  /** A production request to `host`, the switch and indexing as given. */
  function request(host: string, env: Record<string, string> = {}): void {
    setEnv({
      NODE_ENV: 'production',
      CANOPY_WEB_SEARCH_INDEXING: 'true',
      ...env,
    });
    mockRequest.headers = new Headers({
      host,
      'x-forwarded-proto': 'https',
    });
  }

  /** The redirect `run` throws, as `next/navigation` encodes it. */
  async function redirectOf(run: () => Promise<unknown>): Promise<string> {
    try {
      await run();
    } catch (error) {
      const digest: unknown = Reflect.get(Object(error), 'digest');
      if (typeof digest === 'string') return digest;
      throw error;
    }
    throw new Error('expected a redirect');
  }

  const OFF = { CANOPY_WEB_MARKETING_SITE: 'off' };
  const MARKETING_HOST = 'unstoppable.ai';
  const PLAIN_HOST = 'canopy.dev';

  it('sends `/` to sign-in, or to /chat when signed in, with a temporary redirect', async () => {
    request(MARKETING_HOST, OFF);
    await expect(redirectOf(() => HomePage())).resolves.toBe(
      'NEXT_REDIRECT;replace;/login;307;',
    );
    mockViewer.session = { user: { status: 'ACTIVE', isAnonymous: false } };
    await expect(redirectOf(() => HomePage())).resolves.toBe(
      'NEXT_REDIRECT;replace;/chat;307;',
    );
    mockViewer.session = { user: { status: 'ACTIVE', isAnonymous: true } };
    await expect(redirectOf(() => HomePage())).resolves.toBe(
      'NEXT_REDIRECT;replace;/login;307;',
    );
    // A brand without a marketing block redirects too, whatever the brand.
    mockViewer.session = null;
    request(PLAIN_HOST, OFF);
    await expect(redirectOf(() => HomePage())).resolves.toBe(
      'NEXT_REDIRECT;replace;/login;307;',
    );
  });

  it('404s the marketing pages, the blog feed, llms.txt and smart links', async () => {
    request(MARKETING_HOST);
    await expect(requireMarketingBrandForCurrentRequest()).resolves.toEqual(
      expect.objectContaining({ id: 'unstoppable-code' }),
    );
    expect((await getBlogFeed()).status).toBe(200);
    expect((await getLlmsTxt()).status).toBe(200);

    request(MARKETING_HOST, OFF);
    await expect(
      redirectOf(requireMarketingBrandForCurrentRequest),
    ).resolves.toMatch(/^NEXT_HTTP_ERROR_FALLBACK;404/);
    expect((await getBlogFeed()).status).toBe(404);
    expect((await getLlmsTxt()).status).toBe(404);
    const smartLink = await getSmartLink(
      new Request(`https://${MARKETING_HOST}/go/download`),
      { params: Promise.resolve({ key: 'download' }) },
    );
    expect(smartLink.status).toBe(404);
    expect(smartLink.headers.get('location')).toBeNull();
  });

  it('lists only Terms and Privacy in the sitemap, for a brand that declares marketing', async () => {
    request(MARKETING_HOST, OFF);
    await expect(sitemap()).resolves.toEqual([
      expect.objectContaining({ url: `https://${MARKETING_HOST}/terms` }),
      expect.objectContaining({ url: `https://${MARKETING_HOST}/privacy` }),
    ]);
    // A brand without a marketing block keeps its empty sitemap either way.
    request(PLAIN_HOST, OFF);
    await expect(sitemap()).resolves.toEqual([]);
    request(PLAIN_HOST);
    await expect(sitemap()).resolves.toEqual([]);
    // Indexing off keeps the sitemap empty under off too.
    request(MARKETING_HOST, { ...OFF, CANOPY_WEB_SEARCH_INDEXING: 'false' });
    await expect(sitemap()).resolves.toEqual([]);
  });
});
