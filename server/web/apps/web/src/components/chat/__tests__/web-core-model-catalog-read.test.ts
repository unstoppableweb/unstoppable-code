// The cloud model catalog over the web core (CAN-6093): `core.catalog.snapshot.get`
// at revision 2 answers `cloudModels`, exactly what `GET /api/cloud/models`
// sends for the same caller and owner scope, from the route's own loader, and
// with canopy-web-core-client on the chat surface's catalog read and the
// project settings dialog's model list read it over the real browser
// connection with no route called. Revision 1 is unchanged, and without a
// connection (or without revision 2) both keep the route.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
// The cloud surface gate every `/api/cloud` route passes first: open.
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));
const mockUser = { id: 7, isAnonymous: false };
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({ ok: true, user: mockUser }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
// Loaded with the catalog stack; this file reads no capabilities.
jest.mock('@/lib/capabilities/cloud-chat-capability-request', () => ({
  resolveCapabilityProducerContext: async () => ({}),
}));
jest.mock('@/lib/cloud/cloud-service', () => {
  const { CloudNotFoundError } = jest.requireActual('@/lib/cloud/cloud-errors');
  class CloudOwnerOrganizationNotFoundError extends Error {}
  return {
    CloudNotFoundError,
    CloudOwnerOrganizationNotFoundError,
    getOwnedWorkspace: async (_userId: number, workspaceId: string) => {
      if (workspaceId !== 'ws-1')
        throw new CloudNotFoundError('workspace not found');
      return { ownerOrganization: null };
    },
    resolveCloudWorkspaceOwnerOrganization: async () => 11,
  };
});
jest.mock('@/lib/cloud/cloud-work-owner', () => ({
  assertCloudWorkOwner: async () => undefined,
}));
jest.mock('@/lib/model-policy/model-policy-service', () => ({
  resolvePolicyOwner: async () => ({ kind: 'organization', id: 11 }),
}));
jest.mock('@/lib/feature-flags/model-library', () => ({
  isModelLibraryRequiresPurchaseForBrowserUser: async () => true,
}));
jest.mock('@/lib/billing/model-library-access', () => ({
  createModelLibraryAccessResolver: () => async () => 'needs_purchase',
}));
/** Each owner scope's catalog, as the catalog service builds it. */
const mockCatalogFor = jest.fn();
jest.mock('@/lib/cloud/model-catalog', () => ({
  ...jest.requireActual('@/lib/cloud/model-catalog'),
  loadCloudModelCatalogForUser: (...args: unknown[]) => mockCatalogFor(...args),
}));

/** The REST routes the browser calls, by path; the flag-on path calls none. */
const routeCalls: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    routeCalls.push(path);
    return modelsRoute(new Request(`https://canopy.test/api${path}`));
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import { CatalogSnapshotGetResultSchema } from '@canopy/protocol/canopy-core';
import { GET as modelsRoute } from '@/app/api/cloud/models/route';
import type { CloudModelCatalogScope } from '@/lib/first-screen/first-screen-paths';
import { WEB_CORE_CATALOG_HANDLERS } from '@/lib/web-core/catalogs/operations';
import { WebCoreError } from '@/lib/web-core/operations';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { fetchWorkspaceModelOptions } from '../CloudWorkspaceSettingsDialog';
import { fetchModelCatalog } from '../use-cloud-workspaces';
import { CloudRequestError } from '../cloud-request-error';
import { readModelCatalogOverWebCore } from '../web-core-requests';

/** Every optional field the route's body carries, set. */
const CATALOG = {
  modelLibrary: 'needs_purchase',
  models: [
    {
      id: 'claude-opus-5',
      libraryEligibility: 'available',
      gatewayId: 'anthropic/claude-opus-5',
      label: 'Claude Opus 5',
      contextWindow: 1_000_000,
      description: 'The deepest reasoning',
      provider: 'anthropic',
      harness: 'claude',
      fastGatewayId: 'anthropic/claude-opus-5-fast',
      fastModeSupported: true,
      thinkingLevels: ['low', 'high'],
      family: 'claude',
      familyLabel: 'Claude',
    },
    {
      id: 'gpt-6',
      libraryEligibility: 'locked',
      gatewayId: 'openai/gpt-6',
      label: 'GPT-6',
      showMoreOnly: true,
      provider: 'openai',
      harness: 'codex',
      fastGatewayId: null,
      thinkingLevels: [],
      family: 'gpt',
      familyLabel: 'GPT',
      funding: 'org-gateway',
    },
    // Core predates thinking levels for this one: absent stays absent.
    {
      id: 'legacy',
      label: 'Legacy',
      provider: null,
      family: null,
      familyLabel: null,
    },
  ],
  modelHarnesses: { 'claude-opus-5': 'claude', 'gpt-6': 'codex' },
  defaultModelId: 'gpt-6',
  defaultModelBlocked: true,
  defaultModelUnavailable: true,
  defaultModelFallbackId: 'claude-opus-5',
  modelGatewayNotice: {
    title: 'Your gateway is paused',
    message: 'Add credits to keep using it.',
    href: '/account/billing',
    linkLabel: 'Billing',
  },
} as const;

const session = webCoreTestSession(7);
const owners: WebCoreConnection[] = [];

/** The real browser connection to a test core serving the web core's snapshot. */
async function open({
  revision = true,
  online = true,
} = {}): Promise<WebCoreConnection> {
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.catalog.snapshot.get': async (
          params: Record<string, unknown>,
        ) => {
          try {
            return await WEB_CORE_CATALOG_HANDLERS[
              'core.catalog.snapshot.get'
            ].handle({ session, params });
          } catch (error) {
            if (error instanceof WebCoreError)
              throw new CanonicalCoreError(error.payload);
            throw error;
          }
        },
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.catalog.snapshot.get',
          ],
          events: [],
          streams: [],
          schemaRevisions: revision ? { 'core.catalog.snapshot.get': 2 } : {},
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  if (!online) return owner;
  await new Promise<void>((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
  return owner;
}

/** The route's JSON body for an owner scope. */
async function restBody(
  scope: CloudModelCatalogScope,
): Promise<Record<string, unknown>> {
  const query = new URLSearchParams(
    Object.entries(scope).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  ).toString();
  const response = await modelsRoute(
    new Request(
      `https://canopy.test/api/cloud/models${query ? `?${query}` : ''}`,
    ),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

/** A snapshot without the read's own times. */
function untimed(result: {
  readonly entries: readonly Record<string, unknown>[];
  readonly [field: string]: unknown;
}): unknown {
  return {
    ...result,
    generatedAt: '',
    entries: result.entries.map((entry) => ({
      ...entry,
      createdAt: '',
      updatedAt: '',
    })),
  };
}

const SCOPES: readonly CloudModelCatalogScope[] = [
  {},
  { workspaceId: 'ws-1' },
  { organizationId: 'org-1' },
];

beforeEach(() => {
  routeCalls.length = 0;
  mockCatalogFor.mockReset().mockResolvedValue(CATALOG);
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('core.catalog.snapshot.get revision 2 (CAN-6093)', () => {
  it.each(SCOPES)(
    'answers cloudModels equal to the route body for %j',
    async (scope) => {
      const handle =
        WEB_CORE_CATALOG_HANDLERS['core.catalog.snapshot.get'].handle;
      const raw = await handle({
        session,
        params: {
          scope,
          kinds: ['model'],
          includeUnavailable: true,
          revision: 2,
        },
      });
      // It reads against the result schema as sent.
      const rev2 = CatalogSnapshotGetResultSchema.parse(raw);
      expect(rev2).toEqual(raw);
      const body = await restBody(scope);
      expect(body).toEqual(JSON.parse(JSON.stringify(CATALOG)));
      expect(rev2.cloudModels).toEqual(body);
      // Both read the same owner's catalog through the route's loader.
      const [viaCore, viaRoute] = mockCatalogFor.mock.calls.map(
        (args) => args[1],
      );
      expect(viaCore).toEqual(viaRoute);
      // Revision 1 is what it was: the same entries, no cloudModels.
      const rev1 = CatalogSnapshotGetResultSchema.parse(
        await handle({
          session,
          params: { scope, kinds: ['model'], includeUnavailable: true },
        }),
      );
      expect(rev1).not.toHaveProperty('cloudModels');
      // `toEqual` skips the undefined cloudModels.
      expect(untimed(rev1)).toEqual(
        untimed({ ...rev2, cloudModels: undefined }),
      );
    },
  );

  it("refuses a project the caller can't see, as the route does", async () => {
    const handle =
      WEB_CORE_CATALOG_HANDLERS['core.catalog.snapshot.get'].handle;
    await expect(
      handle({
        session,
        params: {
          scope: { workspaceId: 'ws-other' },
          kinds: ['model'],
          includeUnavailable: true,
          revision: 2,
        },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    const response = await modelsRoute(
      new Request('https://canopy.test/api/cloud/models?workspaceId=ws-other'),
    );
    expect(response.status).toBe(404);
  });
});

describe('the browser reads it over its connection (CAN-6093)', () => {
  it.each(SCOPES)(
    'gives the route body and the same catalog for %j, with no route called',
    async (scope) => {
      const viaRoute = await fetchModelCatalog(scope);
      expect(routeCalls).toHaveLength(1);
      routeCalls.length = 0;
      const owner = await open();
      await expect(readModelCatalogOverWebCore(owner, scope)).resolves.toEqual(
        await restBody(scope),
      );
      await expect(
        fetchModelCatalog(scope, async () => owner),
      ).resolves.toEqual(viaRoute);
      expect(routeCalls).toEqual([]);
    },
  );

  it('waits for a connection still connecting, as on a /chat load, instead of taking the route', async () => {
    const viaRoute = await fetchModelCatalog({});
    routeCalls.length = 0;
    const owner = await open({ online: false });
    expect(owner.getSnapshot().state).toBe('connecting');
    await expect(fetchModelCatalog({}, async () => owner)).resolves.toEqual(
      viaRoute,
    );
    expect(routeCalls).toEqual([]);
  });

  it('takes the route when the connection closes or fails for good, so the picker never waits forever', async () => {
    const viaRoute = await fetchModelCatalog({});
    routeCalls.length = 0;
    const closed = await open({ online: false });
    void closed.close();
    await expect(fetchModelCatalog({}, async () => closed)).resolves.toEqual(
      viaRoute,
    );
    // A sign-in the connection does not retry: offline, and never back.
    const refused = createWebCoreConnection({
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: { kind: 'unauthenticated', message: 'Sign in.' },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
    });
    owners.push(refused);
    await expect(fetchModelCatalog({}, async () => refused)).resolves.toEqual(
      viaRoute,
    );
    expect(refused.getSnapshot()).toMatchObject({
      state: 'offline',
      error: { kind: 'unauthenticated' },
    });
    // The composer's read opts in to own-key rows.
    expect(routeCalls).toEqual([
      '/cloud/models?providerKeyModels=1',
      '/cloud/models?providerKeyModels=1',
    ]);
  });

  it("loads the settings dialog's model list as the route does", async () => {
    const viaRoute = await fetchWorkspaceModelOptions('ws-1', null);
    expect(viaRoute).toEqual([
      { id: 'claude-opus-5', label: 'Claude Opus 5', disabled: false },
      { id: 'gpt-6', label: 'GPT-6', disabled: true },
      { id: 'legacy', label: 'Legacy', disabled: false },
    ]);
    routeCalls.length = 0;
    const owner = await open();
    await expect(fetchWorkspaceModelOptions('ws-1', owner)).resolves.toEqual(
      viaRoute,
    );
    expect(routeCalls).toEqual([]);
  });

  it("reads a project the caller can't see as the route's 404", async () => {
    const owner = await open();
    await expect(
      readModelCatalogOverWebCore(owner, { workspaceId: 'ws-other' }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      readModelCatalogOverWebCore(owner, { workspaceId: 'ws-other' }),
    ).rejects.toBeInstanceOf(CloudRequestError);
    await expect(fetchWorkspaceModelOptions('ws-other', owner)).rejects.toThrow(
      "Couldn't load models. Reopen settings to retry.",
    );
  });

  it('keeps the route without a connection, or without revision 2', async () => {
    const owner = await open({ revision: false });
    await fetchModelCatalog({ workspaceId: 'ws-1' }, async () => owner);
    await fetchWorkspaceModelOptions('ws-1', owner);
    await fetchWorkspaceModelOptions('ws-1', null);
    // The composer opts in to own-key rows; the project settings list doesn't.
    expect(routeCalls).toEqual([
      '/cloud/models?workspaceId=ws-1&providerKeyModels=1',
      '/cloud/models?workspaceId=ws-1',
      '/cloud/models?workspaceId=ws-1',
    ]);
  });
});
