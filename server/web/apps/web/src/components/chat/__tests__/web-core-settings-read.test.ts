// The cloud project settings dialog's read over the web core (CAN-6093):
// `core.workspace.get` at revision 2 answers `cloudSettings`, exactly what
// `GET /api/cloud/workspaces/[id]/settings` sends, and with
// canopy-web-core-client on the dialog loads it over the real browser
// connection with no REST GET. Revision 1 is unchanged, and without a
// connection (or without revision 2) the dialog keeps the REST GET.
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
const mockSettings = jest.fn();
jest.mock('@/lib/cloud/cloud-service', () => {
  const { CloudNotFoundError } = jest.requireActual('@/lib/cloud/cloud-errors');
  return {
    CloudNotFoundError,
    getWorkspaceSettings: (...args: unknown[]) => mockSettings(...args),
  };
});
const mockUnavailable = jest.fn();
jest.mock('@/lib/capabilities/workspace-default-unavailability', () => ({
  workspaceSettingsDefaultsUnavailable: (...args: unknown[]) =>
    mockUnavailable(...args),
}));

/** The REST routes the dialog calls, by path; the flag-on path calls none. */
const routeCalls: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    routeCalls.push(path);
    return callSettingsRoute(path);
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import { CoreWorkspaceGetResultSchema } from '@canopy/protocol/canopy-core';
import { GET as settingsRoute } from '@/app/api/cloud/workspaces/[workspaceId]/settings/route';
import { CloudNotFoundError } from '@/lib/cloud/cloud-errors';
import type { CloudWorkspaceListing } from '@/lib/cloud/read-responses/workspaces';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  getWebCoreWorkspace,
  type WebCoreWorkspaceReads,
} from '@/lib/web-core/workspaces';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { fetchCloudWorkspaceDefaults } from '@/lib/cloud-client/cloud-workspace-defaults';
import { readCloudWorkspaceSettings } from '@/lib/cloud-client/cloud-workspace-settings';
import { fetchWorkspaceSettings } from '../CloudWorkspaceSettingsDialog';
import { resolveWorkspaceStarterPrompts } from '../workspace-starter-prompts';

const COWORK = '00000000-0000-4000-8000-0000000000c1';
const REPOSITORY = '00000000-0000-4000-8000-0000000000c2';

const listing: CloudWorkspaceListing = {
  workspaces: [
    {
      externalId: COWORK,
      name: 'Notes',
      description: null,
      // A legacy accent from before the picker; the listing drops it.
      color: 'teal',
      coreSandboxId: null,
      createdAtMs: 1_690_000_000_001,
      executionKind: 'COWORK',
      repository: null,
      deletionRetentionDays: 7,
      retainedChatCount: 0,
      chats: [],
    },
    {
      externalId: REPOSITORY,
      name: 'App',
      description: 'The web app',
      color: '#336699',
      coreSandboxId: null,
      createdAtMs: 1_690_000_000_002,
      executionKind: 'REPOSITORY',
      repository: { fullName: 'acme/app', provisioningState: 'READY' },
      deletionRetentionDays: 30,
      retainedChatCount: 0,
      chats: [],
    },
  ],
  cloudChatSharingEnabled: true,
  realtimeStream: true,
};
const reads: WebCoreWorkspaceReads = {
  readListing: async () => listing,
  listWorkspaces: async () => listing.workspaces,
  getWorktree: () => Promise.reject(new Error('Not read here.')),
};

/** What the settings service stores for each project. */
const SETTINGS: Record<string, unknown> = {
  [COWORK]: {
    externalId: COWORK,
    name: 'Notes',
    description: null,
    color: 'teal',
    defaultModelDefinitionId: null,
    deletionRetentionDays: 7,
    defaultAgentInstructions: 'Answer in /docs style.',
    defaultPluginSelections: {
      collectionIds: [],
      skillRefs: [{ sourceId: 'custom:org', skillName: 'review' }],
      pluginRefs: [],
      mcpServerRefs: [],
    },
    defaultPluginSelectionsRevision: 3,
    sharedTemplateExternalId: 'tpl-1',
    sharedTemplateContentHash: 'hash-1',
    starterPrompts: [{ id: 'plan', text: 'Plan the week' }],
    hostModeEnabled: true,
    hostPorts: [3000, 5173],
    egressAllowedHosts: ['registry.npmjs.org'],
    createdAtMs: 1_690_000_000_001,
    executionKind: 'COWORK',
    repository: null,
  },
  [REPOSITORY]: {
    externalId: REPOSITORY,
    name: 'App',
    description: 'The web app',
    color: '#336699',
    defaultModelDefinitionId: 'model-1',
    chatsHome: true,
    deletionRetentionDays: 30,
    defaultAgentInstructions: null,
    defaultPluginSelections: null,
    defaultPluginSelectionsRevision: 0,
    hostModeEnabled: false,
    hostPorts: [],
    egressAllowedHosts: [],
    createdAtMs: 1_690_000_000_002,
    executionKind: 'REPOSITORY',
    repository: {
      provider: 'github',
      fullName: 'acme/app',
      defaultBranch: 'main',
      installationId: '42',
      provisioningState: 'READY',
      setupScript: 'pnpm install',
    },
  },
};
const UNAVAILABLE = [
  {
    kind: 'skill',
    ref: { sourceId: 'custom:org', skillName: 'review' },
    status: 'removed',
  },
];

/** The settings route's answer to the dialog's `fetchBackendUrl(path)`. */
function callSettingsRoute(path: string): Promise<Response> {
  const request = new Request(`https://canopy.test/api${path}`);
  const match = /^\/api\/cloud\/workspaces\/([^/]+)\/settings$/.exec(
    new URL(request.url).pathname,
  );
  if (!match) throw new Error(`No route for ${path}`);
  return settingsRoute(request, {
    params: Promise.resolve({
      workspaceId: decodeURIComponent(match[1] ?? ''),
    }),
  });
}

const session = webCoreTestSession(7);
/** The projects `core.workspace.get` was asked for. */
const coreGets: string[] = [];
const owners: WebCoreConnection[] = [];

/** The real browser connection to a test core serving the web core's get. */
async function open({ revision = true } = {}): Promise<WebCoreConnection> {
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.workspace.get': async (params: Record<string, unknown>) => {
          coreGets.push(String(params.workspaceId));
          try {
            return await getWebCoreWorkspace(
              session,
              CoreWorkspaceGetParamsFor(params),
              reads,
            );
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
            'core.workspace.get',
          ],
          events: [],
          streams: [],
          schemaRevisions: revision ? { 'core.workspace.get': 2 } : {},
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

function CoreWorkspaceGetParamsFor(params: Record<string, unknown>) {
  return {
    workspaceId: String(params.workspaceId),
    ...(params.revision === 2 ? { revision: 2 as const } : {}),
  };
}

/** The REST GET's JSON body for a project. */
async function restBody(workspaceId: string): Promise<Record<string, unknown>> {
  const response = await callSettingsRoute(
    `/cloud/workspaces/${workspaceId}/settings`,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

beforeEach(() => {
  routeCalls.length = 0;
  coreGets.length = 0;
  mockSettings.mockReset().mockImplementation(async (_userId, workspaceId) => {
    const settings = SETTINGS[String(workspaceId)];
    if (settings === undefined)
      throw new CloudNotFoundError('workspace not found');
    return settings;
  });
  mockUnavailable
    .mockReset()
    .mockImplementation(async (_request, _user, workspaceId) =>
      workspaceId === COWORK ? UNAVAILABLE : [],
    );
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('core.workspace.get revision 2 (CAN-6093)', () => {
  it.each([
    ['a Cowork project with a legacy color and unavailable defaults', COWORK],
    ['a repository project', REPOSITORY],
  ])(
    "answers %s's settings as the REST GET sends them",
    async (_label, workspaceId) => {
      const { workspace, ...rest } = await restBody(workspaceId);
      const got = await getWebCoreWorkspace(
        session,
        { workspaceId, revision: 2 },
        reads,
      );
      expect(CoreWorkspaceGetResultSchema.safeParse(got).success).toBe(true);
      expect(JSON.parse(JSON.stringify(got)).cloudSettings).toEqual({
        ...(workspace as Record<string, unknown>),
        ...rest,
      });
    },
  );

  it('leaves revision 1 unchanged, with no settings read', async () => {
    const plain = await getWebCoreWorkspace(
      session,
      { workspaceId: COWORK },
      reads,
    );
    expect(plain).not.toHaveProperty('cloudSettings');
    expect(mockSettings).not.toHaveBeenCalled();
    const { cloudSettings: _settings, ...revised } = await getWebCoreWorkspace(
      session,
      { workspaceId: COWORK, revision: 2 },
      reads,
    );
    expect(revised).toEqual(plain);
  });

  it("refuses a project the caller can't see as not found", async () => {
    await expect(
      getWebCoreWorkspace(
        session,
        { workspaceId: '00000000-0000-4000-8000-0000000000ff', revision: 2 },
        reads,
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.workspace.notFound' },
    });
  });
});

describe("the settings dialog's read over the web core (CAN-6093)", () => {
  it.each([
    ['a Cowork project with a legacy color', COWORK],
    ['a repository project', REPOSITORY],
  ])(
    'loads %s as the REST GET does, with no route called',
    async (_label, id) => {
      const viaRoute = await fetchWorkspaceSettings(id);
      expect(routeCalls).toEqual([`/cloud/workspaces/${id}/settings`]);
      routeCalls.length = 0;
      const owner = await open();
      await expect(fetchWorkspaceSettings(id, owner)).resolves.toEqual(
        viaRoute,
      );
      expect(routeCalls).toEqual([]);
    },
  );

  it('keeps the REST GET without revision 2', async () => {
    const owner = await open({ revision: false });
    const viaRoute = await fetchWorkspaceSettings(COWORK, owner);
    expect(routeCalls).toEqual([`/cloud/workspaces/${COWORK}/settings`]);
    expect(viaRoute.settings.color).toBe('teal');
  });
});

describe("New Task's project settings reads over the web core (CAN-6093)", () => {
  const COWORK_LOCAL = `cloud:ws:${COWORK}`;

  it('gives the defaults and starter prompts the REST GET gives, with no route called', async () => {
    const defaults = await fetchCloudWorkspaceDefaults(COWORK);
    const prompts = await resolveWorkspaceStarterPrompts(
      COWORK_LOCAL,
      'canopy',
    );
    expect(routeCalls).toEqual([
      `/cloud/workspaces/${COWORK}/settings`,
      `/cloud/workspaces/${COWORK}/settings`,
    ]);
    expect(defaults).toMatchObject({
      name: 'Notes',
      defaultPluginSelectionsRevision: 3,
    });
    expect(prompts).toEqual([{ id: 'plan', text: 'Plan the week' }]);
    routeCalls.length = 0;
    const owner = await open();
    await expect(
      fetchCloudWorkspaceDefaults(COWORK, undefined, owner),
    ).resolves.toEqual(defaults);
    await expect(
      resolveWorkspaceStarterPrompts(COWORK_LOCAL, 'canopy', undefined, owner),
    ).resolves.toEqual(prompts);
    expect(routeCalls).toEqual([]);
    expect(coreGets).toEqual([COWORK, COWORK]);
  });

  it('shares one read per project while it is in flight', async () => {
    const owner = await open();
    const [first, second, other] = await Promise.all([
      readCloudWorkspaceSettings(COWORK, undefined, owner),
      readCloudWorkspaceSettings(COWORK, undefined, owner),
      readCloudWorkspaceSettings(REPOSITORY, undefined, owner),
    ]);
    expect(second).toBe(first);
    expect(other).not.toBe(first);
    expect([...coreGets].sort()).toEqual([COWORK, REPOSITORY].sort());
    expect(routeCalls).toEqual([]);
  });

  it('answers from the first screen with no read at all', async () => {
    const owner = await open();
    const primed = { status: 200, body: await restBody(COWORK) };
    routeCalls.length = 0;
    await expect(
      readCloudWorkspaceSettings(COWORK, primed, owner),
    ).resolves.toEqual({ ok: true, status: 200, body: primed.body });
    expect(coreGets).toEqual([]);
    expect(routeCalls).toEqual([]);
  });

  it('answers a project the caller cannot see as the route does', async () => {
    const hidden = '00000000-0000-4000-8000-0000000000ff';
    const viaRoute = await readCloudWorkspaceSettings(hidden);
    expect(viaRoute).toMatchObject({ ok: false, status: 404 });
    const owner = await open();
    await expect(
      readCloudWorkspaceSettings(hidden, undefined, owner),
    ).resolves.toMatchObject({ ok: false, status: 404 });
    await expect(
      fetchCloudWorkspaceDefaults(hidden, undefined, owner),
    ).resolves.toBeNull();
  });

  it('keeps the REST GET without a connection or without revision 2', async () => {
    await readCloudWorkspaceSettings(COWORK, undefined, null);
    const owner = await open({ revision: false });
    await expect(
      readCloudWorkspaceSettings(COWORK, undefined, owner),
    ).resolves.toEqual({ ok: true, status: 200, body: await restBody(COWORK) });
    // Both through the dialog's REST GET; `restBody` calls the route itself.
    expect(routeCalls).toEqual([
      `/cloud/workspaces/${COWORK}/settings`,
      `/cloud/workspaces/${COWORK}/settings`,
    ]);
    expect(coreGets).toEqual([]);
  });
});
