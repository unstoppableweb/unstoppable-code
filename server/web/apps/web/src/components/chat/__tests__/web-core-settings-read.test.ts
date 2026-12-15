// The cloud project settings dialog's read over the web core (CAN-6093):
// `core.workspace.get` at revision 2 answers `cloudSettings`, exactly what
// `GET /api/cloud/workspaces/[id]/settings` sends, and with
// the dialog loads it over the real browser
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
  fetchBackendUrl: (path: string, init?: RequestInit): Promise<Response> => {
    // The MCP page's defaults write (CAN-6924): recorded, and answered saved.
    if (init?.method === 'PATCH') {
      routeCalls.push(`PATCH ${path}`);
      return Promise.resolve(Response.json({ workspace: {} }));
    }
    routeCalls.push(path);
    return callSettingsRoute(path);
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import {
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CoreWorkspaceGetResultSchema,
} from '@canopy/protocol/canopy-core';
import { GET as settingsRoute } from '@/app/api/cloud/workspaces/[workspaceId]/settings/route';
import {
  CloudNotFoundError,
  CloudWorkspaceDefaultsConflictError,
} from '@/lib/cloud/cloud-errors';
import type { CloudWorkspaceListing } from '@/lib/cloud/read-responses/workspaces';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  getWebCoreWorkspace,
  type WebCoreWorkspaceReads,
} from '@/lib/web-core/workspaces';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  DEFAULT_DEPS,
  updateWebCorePlugins,
  type WebCoreWorkspaceCommandDeps,
} from '@/lib/web-core/workspace-commands';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  fetchCloudWorkspaceDefaults,
  saveCloudWorkspaceDefaultsAt,
} from '@/lib/cloud-client/cloud-workspace-defaults';
import {
  createMcpSignInPlacementStore,
  McpAccountScopeRefusal,
  MCP_SIGN_IN_PLACEMENT_WINDOW_MS,
  mcpSignInPlacementBesideConnect,
  mcpSignInPlacementOutcomeFor,
  mcpSignInPlacementStep,
  settleMcpSignInPlacementClaim,
  type McpSignInPlacement,
  type McpSignInPlacementPort,
  mcpAccountProjectChecked,
  mcpAccountProjectsCurrentDraft,
  mcpAccountProjectsDraft,
  mcpAccountProjectsDraftForSave,
  mcpAccountProjectsDraftRows,
  planMcpAccountProjectsSave,
  runMcpAccountProjectsSave,
  type McpAccountProjectEffect,
  type McpAccountProjectInput,
  type McpAccountProjectsDraft,
  type McpAccountProjectsScope,
  type McpAccountProjectsTarget,
} from '@canopy/ui-app/capability';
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
  readWorkspace: async (_user, workspaceId) =>
    listing.workspaces.find(({ externalId }) => externalId === workspaceId) ??
    null,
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
/** What the settings service holds now: a copy of {@link SETTINGS} per test. */
let stored: Record<string, Record<string, unknown>> = {};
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
const PLUGINS_UPDATE =
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
    'core.workspace.plugins.update'
  ];
/** The defaults revisions `core.workspace.plugins.update` saved against. */
const pluginSaves: (number | undefined)[] = [];
/** Concurrent writes still to land first, each moving the stored revision. */
let concurrentWrites = 0;
/** The real command, with the settings service's compare and set faked. */
const pluginDeps: WebCoreWorkspaceCommandDeps = {
  ...DEFAULT_DEPS,
  updateWorkspace: async (_user, workspaceId, patch, _expected, expected) => {
    pluginSaves.push(expected);
    const settings = stored[workspaceId];
    if (settings === undefined)
      throw new CloudNotFoundError('workspace not found');
    if (concurrentWrites > 0) {
      concurrentWrites -= 1;
      settings.defaultPluginSelectionsRevision =
        Number(settings.defaultPluginSelectionsRevision) + 1;
    }
    if (
      expected === undefined ||
      expected !== settings.defaultPluginSelectionsRevision
    )
      throw new CloudWorkspaceDefaultsConflictError(
        'workspace_defaults_changed',
      );
    settings.defaultPluginSelections = patch.defaultPluginSelections;
    settings.defaultPluginSelectionsRevision = expected + 1;
    return { settings };
  },
  withIdempotency: (async (
    _session: unknown,
    operation: { readonly result: { parse: (value: unknown) => unknown } },
    _key: unknown,
    _params: unknown,
    run: () => Promise<unknown>,
  ) =>
    operation.result.parse(
      await run(),
    )) as WebCoreWorkspaceCommandDeps['withIdempotency'],
};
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
        'core.workspace.plugins.update': async (
          params: Record<string, unknown>,
        ) => {
          try {
            return PLUGINS_UPDATE.result.parse(
              await updateWebCorePlugins(
                session,
                PLUGINS_UPDATE.params.parse(params),
                pluginDeps,
              ),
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
            'core.workspace.plugins.update',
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
  pluginSaves.length = 0;
  concurrentWrites = 0;
  stored = structuredClone(SETTINGS) as typeof stored;
  mockSettings.mockReset().mockImplementation(async (_userId, workspaceId) => {
    const settings = stored[String(workspaceId)];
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

describe("The MCP page's project defaults over the web core (CAN-6924)", () => {
  const LINEAR = { serverId: 'linear', configId: 'config-1' };
  const mcpRefs = (): unknown =>
    (stored[COWORK]?.defaultPluginSelections as { mcpServerRefs?: unknown })
      ?.mcpServerRefs;
  /** Reads the project's defaults, then saves them with `refs` at that read. */
  const saveRefs = async (
    refs: readonly { serverId: string; configId: string }[],
    connection: WebCoreConnection | null,
  ): Promise<void> => {
    const read = await fetchCloudWorkspaceDefaults(
      COWORK,
      undefined,
      connection,
    );
    if (read === null) throw new Error('no read');
    await saveCloudWorkspaceDefaultsAt(
      COWORK,
      {
        ...(read.defaultPluginSelections ?? {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        }),
        mcpServerRefs: [...refs],
      },
      read.defaultPluginSelectionsRevision,
      connection,
    );
  };

  it('adds and removes a server over core.workspace.plugins.update against the revision it read, with no route called', async () => {
    const owner = await open();
    await saveRefs([LINEAR], owner);
    expect(JSON.stringify(mcpRefs())).toContain('linear');
    await saveRefs([], owner);
    expect(JSON.stringify(mcpRefs())).not.toContain('linear');
    expect(pluginSaves).toEqual([3, 4]);
    expect(coreGets).toEqual([COWORK, COWORK]);
    expect(routeCalls).toEqual([]);
  });

  it("saves the Projects editor's change only at the revision it read, refusing a newer project without retrying (CAN-8553)", async () => {
    const owner = await open();
    concurrentWrites = 1;
    await expect(saveRefs([LINEAR], owner)).rejects.toThrow(
      'The project changed',
    );
    expect(pluginSaves).toEqual([3]);
    expect(JSON.stringify(mcpRefs())).not.toContain('linear');
    // The editor reads again and saves at the new revision.
    await saveRefs([LINEAR], owner);
    expect(pluginSaves).toEqual([3, 4]);
    expect(JSON.stringify(mcpRefs())).toContain('linear');
    expect(routeCalls).toEqual([]);
  });

  it('keeps the REST read and PATCH without a connection, or with one no longer online', async () => {
    await saveRefs([LINEAR], null);
    const closed = await open();
    await closed.close();
    await saveRefs([], closed);
    const settings = `/cloud/workspaces/${COWORK}/settings`;
    const patch = `PATCH /cloud/workspaces/${COWORK}`;
    expect(routeCalls).toEqual([settings, patch, settings, patch]);
    expect(pluginSaves).toEqual([]);
    expect(coreGets).toEqual([]);
  });
});

/**
 * The Projects editor desktop and web share for an MCP account (CAN-8553),
 * mounted on the web panel above: what a save writes is planned from the
 * read the person staged their change on, never a newer one; a refusal
 * stops the save, keeps what landed and plans the rest from the next read; a
 * draft belongs to its scope; and what a row says "All projects" will do is
 * what the fill decides.
 */
describe('The MCP Projects editor (CAN-8553)', () => {
  const SERVER = 'linear';
  const CONNECTION = '11111111-1111-4111-8111-111111111111';
  const OTHER_CONNECTION = '22222222-2222-4222-8222-222222222222';
  const CLAIM = '33333333-3333-4333-8333-333333333333';
  const NEW_CLAIM = '44444444-4444-4444-8444-444444444444';
  const OLD_CLAIM = '55555555-5555-4555-8555-555555555555';
  const ACCOUNT = { serverId: SERVER, configId: 'acct-a' };
  const OTHER = { serverId: SERVER, configId: 'acct-b' };
  const target: McpAccountProjectsTarget = {
    ref: ACCOUNT,
    connectionId: CONNECTION,
    otherAccountConfigIds: ['acct-b'],
  };
  interface Defaults {
    readonly mcpServerRefs: readonly { serverId: string; configId: string }[];
    readonly skillRefs: readonly string[];
  }
  const project = (
    id: string,
    refs: readonly { serverId: string; configId: string }[] = [],
    extra: Partial<McpAccountProjectInput<Defaults>> = {},
  ): McpAccountProjectInput<Defaults> => ({
    id,
    name: `Project ${id}`,
    defaults: { mcpServerRefs: refs, skillRefs: ['kept'] },
    revision: 7,
    storedFill: undefined,
    sharedChat: false,
    ...extra,
  });
  const scopeOf = (
    claim: { claimId: string; connectionId: string } | null,
    scopeKey = 'personal',
  ): McpAccountProjectsScope => ({
    scopeKey,
    claim:
      claim === null
        ? null
        : {
            ...claim,
            scopeKey,
            serverKey: SERVER,
            configId: claim.connectionId === CONNECTION ? 'acct-a' : 'acct-b',
          },
    liveConnectionIds: new Set([CONNECTION, OTHER_CONNECTION]),
  });
  const with_ = (
    draft: McpAccountProjectsDraft<Defaults>,
    change: Partial<McpAccountProjectsDraft<Defaults>>,
  ): McpAccountProjectsDraft<Defaults> => ({ ...draft, ...change });

  it('writes only the rows the person changed, each at its read revision, keeping other defaults', () => {
    const draft = mcpAccountProjectsDraft(
      target,
      null,
      [project('a'), project('b', [ACCOUNT]), project('c', [OTHER])],
      NEW_CLAIM,
    );
    expect(
      planMcpAccountProjectsSave(
        with_(draft, { checked: { a: true, b: false, c: true } }),
        target,
      ),
    ).toEqual([
      {
        kind: 'write',
        projectId: 'a',
        on: true,
        defaults: { mcpServerRefs: [ACCOUNT], skillRefs: ['kept'] },
        revision: 7,
      },
      {
        kind: 'write',
        projectId: 'b',
        on: false,
        defaults: { mcpServerRefs: [], skillRefs: ['kept'] },
        revision: 7,
      },
      // Adding this account replaces the person's other one (CAN-6229).
      {
        kind: 'write',
        projectId: 'c',
        on: true,
        defaults: { mcpServerRefs: [ACCOUNT], skillRefs: ['kept'] },
        revision: 7,
      },
    ]);
  });

  it('plans nothing for a row whose defaults or revision were not read', () => {
    const draft = mcpAccountProjectsDraft(
      target,
      null,
      [
        project('a', [], { revision: null }),
        project('b', [], { defaults: null }),
      ],
      NEW_CLAIM,
    );
    expect(
      mcpAccountProjectsDraftRows(draft, target).map((row) => row.writable),
    ).toEqual([false, false]);
    expect(
      planMcpAccountProjectsSave(
        with_(draft, { checked: { a: true, b: true } }),
        target,
      ),
    ).toEqual([]);
  });

  it('keeps the read a change was staged on when a newer read arrives, and another scope starts fresh', () => {
    const staged = with_(
      mcpAccountProjectsDraft(target, scopeOf(null), [project('a')], NEW_CLAIM),
      { checked: { a: true } },
    );
    const newer = mcpAccountProjectsDraft(
      target,
      scopeOf(null),
      [project('a', [], { revision: 8 })],
      OLD_CLAIM,
    );
    const shown = mcpAccountProjectsCurrentDraft(
      { scopeKey: 'personal', draft: staged, rebase: false },
      newer,
    );
    expect(planMcpAccountProjectsSave(shown, target)).toMatchObject([
      { kind: 'write', projectId: 'a', revision: 7 },
    ]);
    const otherScope = mcpAccountProjectsDraft(
      target,
      scopeOf(null, 'org:66666666-6666-4666-8666-666666666666'),
      [project('a')],
      OLD_CLAIM,
    );
    expect(
      mcpAccountProjectsCurrentDraft(
        { scopeKey: 'personal', draft: staged, rebase: false },
        otherScope,
      ),
    ).toBe(otherScope);
  });

  it('stops at a refusal, keeps what landed, and plans only the rest from the next read with the same ticks', async () => {
    const draft = with_(
      mcpAccountProjectsDraft(
        target,
        null,
        [project('a'), project('b')],
        NEW_CLAIM,
      ),
      { checked: { a: true, b: true } },
    );
    const writes: [string, number][] = [];
    const writer = {
      writeDefaults: (
        projectId: string,
        _defaults: Defaults,
        revision: number,
      ) => {
        if (projectId === 'b' && revision === 7)
          return Promise.reject(new Error('changed'));
        writes.push([projectId, revision]);
        return Promise.resolve();
      },
      claim: () => Promise.reject(new Error('unexpected claim')),
      release: () => Promise.reject(new Error('unexpected release')),
    };
    await expect(
      runMcpAccountProjectsSave(
        planMcpAccountProjectsSave(draft, target),
        writer,
      ),
    ).rejects.toThrow('changed');
    // The next read: a landed, b changed meanwhile.
    const next = mcpAccountProjectsDraft(
      target,
      null,
      [
        project('a', [ACCOUNT], { revision: 8 }),
        project('b', [], { revision: 9 }),
      ],
      OLD_CLAIM,
    );
    const rest = mcpAccountProjectsCurrentDraft(
      { scopeKey: null, draft, rebase: true },
      next,
    );
    const effects: McpAccountProjectEffect<Defaults>[] =
      planMcpAccountProjectsSave(rest, target);
    await runMcpAccountProjectsSave(effects, writer);
    expect(writes).toEqual([
      ['a', 7],
      ['b', 9],
    ]);
  });

  it('claims last, leaving out unticked projects it would fill, and never a project with a shared chat', () => {
    const draft = with_(
      mcpAccountProjectsDraft(
        target,
        scopeOf(null),
        [
          project('fills'),
          project('unticked'),
          project('shared', [], { sharedChat: true }),
          project('picked', [OTHER]),
          project('removed', [ACCOUNT]),
        ],
        NEW_CLAIM,
      ),
      { allProjects: true, checked: { unticked: false, removed: false } },
    );
    const rows = mcpAccountProjectsDraftRows(draft, target);
    expect(rows.map((row) => mcpAccountProjectChecked(row, draft))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(rows.map((row) => row.label)).toEqual([
      null,
      null,
      'shared-chat',
      'other-account',
      null,
    ]);
    expect(planMcpAccountProjectsSave(draft, target)).toEqual([
      {
        kind: 'write',
        projectId: 'removed',
        on: false,
        defaults: { mcpServerRefs: [], skillRefs: ['kept'] },
        revision: 7,
      },
      {
        kind: 'claim',
        scopeKey: 'personal',
        connectionId: CONNECTION,
        claimId: NEW_CLAIM,
        expectedClaimId: null,
        excludedProjectIds: ['unticked', 'removed'],
        excludedFills: { unticked: undefined, removed: undefined },
      },
    ]);
  });

  it('predicts what the fill decides, names the claim it replaces, and ends its own claim first', () => {
    const answered = mcpAccountProjectsDraftRows(
      with_(
        mcpAccountProjectsDraft(
          target,
          scopeOf(null),
          [
            project('kept', [], {
              storedFill: {
                claimId: OLD_CLAIM,
                scopeKey: 'personal',
                filled: null,
              },
            }),
            project('fresh'),
          ],
          NEW_CLAIM,
        ),
        { allProjects: true },
      ),
      target,
    );
    expect(answered.map((row) => row.wouldFill)).toEqual([false, true]);

    const replacing = with_(
      mcpAccountProjectsDraft(
        target,
        scopeOf({ claimId: CLAIM, connectionId: OTHER_CONNECTION }),
        [
          project('moves', [OTHER], {
            storedFill: {
              claimId: CLAIM,
              scopeKey: 'personal',
              filled: { connectionId: OTHER_CONNECTION, configId: 'acct-b' },
            },
          }),
        ],
        NEW_CLAIM,
      ),
      { allProjects: true },
    );
    expect(planMcpAccountProjectsSave(replacing, target)).toEqual([
      {
        kind: 'claim',
        scopeKey: 'personal',
        connectionId: CONNECTION,
        claimId: NEW_CLAIM,
        expectedClaimId: CLAIM,
        excludedProjectIds: [],
        excludedFills: {},
      },
    ]);

    const held = mcpAccountProjectsDraft(
      target,
      scopeOf({ claimId: CLAIM, connectionId: CONNECTION }),
      [
        project('filled', [ACCOUNT], {
          storedFill: {
            claimId: CLAIM,
            scopeKey: 'personal',
            filled: { connectionId: CONNECTION, configId: 'acct-a' },
          },
        }),
      ],
      NEW_CLAIM,
    );
    expect(held.allProjects).toBe(true);
    expect(mcpAccountProjectsDraftRows(held, target)[0]?.label).toBe(
      'all-projects',
    );
    // A claim whose account is turned off, or gone, reaches no project.
    const pending = (scope: McpAccountProjectsScope): boolean | undefined =>
      mcpAccountProjectsDraftRows(
        mcpAccountProjectsDraft(target, scope, [project('new')], NEW_CLAIM),
        target,
      )[0]?.pendingFill;
    const mine = scopeOf({ claimId: CLAIM, connectionId: CONNECTION });
    expect(pending(mine)).toBe(true);
    expect(pending({ ...mine, claimUsable: false })).toBe(false);
    expect(
      pending({ ...mine, liveConnectionIds: new Set([OTHER_CONNECTION]) }),
    ).toBe(false);
    expect(
      planMcpAccountProjectsSave(
        with_(held, { allProjects: false, checked: { filled: false } }),
        target,
      ).map((effect) => effect.kind),
    ).toEqual(['release', 'write']);
  });

  it("saves an untick over a read where only this account's fill landed since, and keeps the staged read for any other change (CAN-10136)", () => {
    const held = scopeOf({ claimId: CLAIM, connectionId: CONNECTION });
    const filled = {
      claimId: CLAIM,
      scopeKey: 'personal',
      filled: { connectionId: CONNECTION, configId: 'acct-a' },
    };
    // Unticked while the new project waited for its fill.
    const staged = with_(
      mcpAccountProjectsDraft(
        target,
        held,
        [project('new'), project('old', [ACCOUNT], { storedFill: filled })],
        NEW_CLAIM,
      ),
      { checked: { new: false } },
    );
    expect(planMcpAccountProjectsSave(staged, target)).toMatchObject([
      { kind: 'claim', excludedProjectIds: ['new'] },
    ]);
    const fresh = (
      scope: McpAccountProjectsScope,
      fresher: McpAccountProjectInput<Defaults>,
    ): McpAccountProjectsDraft<Defaults> =>
      mcpAccountProjectsDraftForSave(
        staged,
        mcpAccountProjectsDraft(
          target,
          scope,
          [
            fresher,
            // Another connector's change and a newer revision are kept.
            project('old', [ACCOUNT, { serverId: 'github', configId: 'gh' }], {
              revision: 9,
              storedFill: filled,
            }),
            project('created'),
          ],
          OLD_CLAIM,
        ),
        target,
      );
    // The fill landed: one write at the new revision, no claim, the tick kept.
    const rebased = fresh(
      held,
      project('new', [ACCOUNT], { revision: 8, storedFill: filled }),
    );
    expect(rebased.checked).toEqual({ new: false });
    expect(planMcpAccountProjectsSave(rebased, target)).toEqual([
      {
        kind: 'write',
        projectId: 'new',
        on: false,
        defaults: { mcpServerRefs: [], skillRefs: ['kept'] },
        revision: 8,
      },
    ]);
    // Another account added by hand, or another claim: planned as staged.
    expect(fresh(held, project('new', [OTHER], { revision: 8 }))).toBe(staged);
    expect(
      fresh(scopeOf({ claimId: OLD_CLAIM, connectionId: CONNECTION }), {
        ...project('new', [ACCOUNT], { revision: 8, storedFill: filled }),
      }),
    ).toBe(staged);
  });

  it('retries a claim with its own id, and takes a new one once a reread shows that claim or another', () => {
    const staged = with_(
      mcpAccountProjectsDraft(
        target,
        scopeOf(null),
        [project('fills'), project('left')],
        NEW_CLAIM,
      ),
      { allProjects: true, checked: { left: false } },
    );
    const claimOf = (
      draft: McpAccountProjectsDraft<Defaults>,
    ): McpAccountProjectEffect<Defaults> | undefined =>
      planMcpAccountProjectsSave(draft, target).find(
        (effect) => effect.kind === 'claim',
      );
    const rebased = (
      scope: McpAccountProjectsScope,
      projects: readonly McpAccountProjectInput<Defaults>[],
    ): McpAccountProjectsDraft<Defaults> =>
      mcpAccountProjectsCurrentDraft(
        { scopeKey: 'personal', draft: staged, rebase: true },
        mcpAccountProjectsDraft(target, scope, projects, OLD_CLAIM),
      );
    // Nothing landed: the same id and key replay.
    expect(
      claimOf(rebased(scopeOf(null), [project('fills'), project('left')])),
    ).toMatchObject({ claimId: NEW_CLAIM, expectedClaimId: null });
    // The claim landed but its reply was lost, and a project still needs
    // leaving out: a claim may not name the one it replaces.
    const landed = rebased(
      scopeOf({ claimId: NEW_CLAIM, connectionId: CONNECTION }),
      [project('fills'), project('left'), project('new')],
    );
    expect(
      claimOf(with_(landed, { checked: { ...landed.checked, new: false } })),
    ).toMatchObject({ claimId: OLD_CLAIM, expectedClaimId: NEW_CLAIM });
    // Another window claimed meanwhile: the same key would carry other params.
    expect(
      claimOf(
        rebased(scopeOf({ claimId: CLAIM, connectionId: OTHER_CONNECTION }), [
          project('fills'),
          project('left'),
        ]),
      ),
    ).toMatchObject({ claimId: OLD_CLAIM, expectedClaimId: CLAIM });
  });
});

describe('All projects chosen at sign-in (CAN-8552)', () => {
  const ATTEMPT = '00000000-0000-4000-8000-0000000085a1';
  const OTHER_CLAIM = '00000000-0000-4000-8000-0000000085a2';
  const waiting: McpSignInPlacement = {
    attemptId: ATTEMPT,
    accountKey: 'acct-1',
    serverKey: 'linear',
    configId: 'acct-new',
    scopeKey: 'personal',
    expectedClaimId: null,
    startedAt: 0,
    state: 'waiting',
    started: true,
  };
  const row = (status: string, id = 'conn-new') => ({
    id,
    serverKey: 'linear',
    configId: 'acct-new',
    status,
  });

  it('claims only its own connected account, in its scope and window, for its account', () => {
    const seen = {
      now: 1,
      accountKey: 'acct-1',
      scopeKey: 'personal',
      accounts: [row('CONNECTED')],
    };
    expect(mcpSignInPlacementStep(waiting, seen)).toEqual({
      kind: 'claim',
      connectionId: 'conn-new',
    });
    // A row a failed sign-in removed and its retry recreated completes it.
    expect(
      mcpSignInPlacementStep(waiting, {
        ...seen,
        accounts: [row('CONNECTED', 'conn-retry')],
      }),
    ).toEqual({ kind: 'claim', connectionId: 'conn-retry' });
    expect(
      mcpSignInPlacementStep(waiting, { ...seen, accounts: [row('PENDING')] }),
    ).toEqual({ kind: 'wait' });
    expect(
      mcpSignInPlacementStep(waiting, { ...seen, scopeKey: null }),
    ).toEqual({ kind: 'wait' });
    expect(
      mcpSignInPlacementStep(waiting, { ...seen, scopeKey: 'org:x' }),
    ).toEqual({ kind: 'end', outcome: 'scope-switched' });
    expect(
      mcpSignInPlacementStep(waiting, { ...seen, accountKey: 'acct-2' }),
    ).toEqual({ kind: 'end', outcome: null });
    const late = { ...seen, now: MCP_SIGN_IN_PLACEMENT_WINDOW_MS + 1 };
    expect(mcpSignInPlacementStep(waiting, late)).toEqual({
      kind: 'end',
      outcome: 'expired',
    });
    expect(mcpSignInPlacementStep(waiting, { ...late, accounts: [] })).toEqual({
      kind: 'end',
      outcome: null,
    });
  });

  it('ends for good on a switch, sends once, and comes back from storage', () => {
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string): void =>
        void stored.set(key, value),
    };
    const begin = { ...waiting, choice: 'all' as const };
    const store = createMcpSignInPlacementStore(storage, () => 5);
    store.begin(begin);
    store.noteContext({ accountKey: 'acct-1', scopeKey: 'org:b' });
    store.noteContext({ accountKey: 'acct-1', scopeKey: 'personal' });
    expect(store.getSnapshot()[0]?.state).toEqual({
      outcome: 'scope-switched',
      at: 5,
    });
    store.begin(begin);
    store.noteContext({ accountKey: 'acct-2', scopeKey: 'org:b' });
    expect(store.getSnapshot()).toEqual([]);
    store.begin(begin);
    expect(store.take(ATTEMPT, 'conn-new')).not.toBeNull();
    expect(store.take(ATTEMPT, 'conn-new')).toBeNull();
    // A reload during the send keeps it sent: the driver sends it again
    // under its key, and nothing re-judges it.
    const restored = createMcpSignInPlacementStore(storage);
    expect(restored.getSnapshot()[0]).toMatchObject({
      state: 'claiming',
      connectionId: 'conn-new',
    });
    restored.noteContext({ accountKey: 'acct-1', scopeKey: 'org:b' });
    expect(restored.getSnapshot()[0]?.state).toBe('claiming');
    stored.set('canopy.mcpSignInPlacements.v1', '[{"attemptId":1}]');
    expect(createMcpSignInPlacementStore(storage).getSnapshot()).toEqual([]);
  });

  it('settles a claim by what the server holds after it', async () => {
    const settle = async (
      claims: (() => Promise<void>)[],
      // undefined: the scope can't be read at all.
      claimId: string | null | undefined,
    ): Promise<[string | null, number, unknown[]]> => {
      let sends = 0;
      const reads: unknown[] = [];
      const port: McpSignInPlacementPort = {
        claim: (effect) => {
          sends += 1;
          expect(effect).toMatchObject({
            claimId: ATTEMPT,
            expectedClaimId: null,
            excludedProjectIds: [],
          });
          return (claims.shift() ?? (() => Promise.resolve()))();
        },
        read: (request) => {
          reads.push(request);
          return Promise.resolve(
            claimId === undefined ? null : { accountKey: 'acct-1', claimId },
          );
        },
      };
      return [
        await settleMcpSignInPlacementClaim(waiting, 'conn-new', port),
        sends,
        reads,
      ];
    };
    const lost = (): Promise<void> => Promise.reject(new Error('lost'));
    const refused = (): Promise<void> =>
      Promise.reject(new McpAccountScopeRefusal('conflict', 'x'));
    const read = { serverKey: 'linear', scopeKey: 'personal' };
    expect(await settle([lost], ATTEMPT)).toEqual(['placed', 2, [read]]);
    expect((await settle([lost, lost], ATTEMPT))[0]).toBe('placed');
    expect(await settle([refused], OTHER_CLAIM)).toEqual([
      'held',
      1,
      [{ serverKey: 'linear', scopeKey: 'personal', releaseHold: ATTEMPT }],
    ]);
    expect((await settle([lost, lost], null))[0]).toBe('failed');
  });

  it('is completed only by its own sign-in, shown only on its connected row', () => {
    const store = createMcpSignInPlacementStore(null, () => 5);
    const begin = { ...waiting, choice: 'all' as const };
    const own = { serverKey: 'linear', configId: 'acct-new' };
    const seen = {
      now: 1,
      accountKey: 'acct-1',
      scopeKey: 'personal',
      accounts: [row('CONNECTED')],
    };
    store.begin(begin);
    // Before its own start (refused, or not sent yet) a connected row is
    // another sign-in's.
    const unstarted = store.getSnapshot()[0];
    expect(unstarted && mcpSignInPlacementStep(unstarted, seen)).toEqual({
      kind: 'wait',
    });
    // Its own start, and starts of other accounts, leave it waiting.
    store.noteSignInStart({ ...own, attemptId: ATTEMPT });
    const own1 = store.getSnapshot()[0];
    expect(own1 && mcpSignInPlacementStep(own1, seen)).toEqual({
      kind: 'claim',
      connectionId: 'conn-new',
    });
    store.noteSignInStart({ ...own, configId: 'other', attemptId: null });
    expect(store.getSnapshot()).toHaveLength(1);
    // Any other start of the same account (another entry point, a retry
    // with no choice shown) makes the row that connects next its own.
    store.noteSignInStart({ ...own, attemptId: null });
    expect(store.getSnapshot()).toEqual([]);
    // An outcome not yet bound to a row goes the same way.
    store.begin(begin);
    store.noteContext({ accountKey: 'acct-1', scopeKey: 'org:b' });
    store.noteSignInStart({ ...own, attemptId: 'another-attempt' });
    expect(store.getSnapshot()).toEqual([]);
    // One bound to its row by a claim stays, and shows only on that row,
    // once connected.
    store.begin(begin);
    store.take(ATTEMPT, 'conn-new');
    store.end(ATTEMPT, 'placed');
    store.noteSignInStart({ ...own, attemptId: null });
    const records = store.getSnapshot();
    expect(records).toHaveLength(1);
    const shown = (accounts: ReturnType<typeof row>[]) =>
      mcpSignInPlacementOutcomeFor(records, 'acct-1', 'linear', accounts)
        ?.outcome ?? null;
    expect(shown([row('CONNECTED')])).toBe('placed');
    expect(shown([row('PENDING')])).toBeNull();
    expect(shown([row('CONNECTED', 'conn-other')])).toBeNull();
  });

  it('places only a sign-in whose choice was shown, never a move of a connected device copy', async () => {
    const store = createMcpSignInPlacementStore(null, () => 5);
    // The card's choice, All projects by default: only the Connect beside
    // it begins an attempt, and the sign-in carries what it was given.
    const placement = {
      begin: (configId: string): string => {
        store.begin({ ...waiting, configId, choice: 'all' });
        return ATTEMPT;
      },
    };
    let claims = 0;
    const port: McpSignInPlacementPort = {
      claim: () => {
        claims += 1;
        return Promise.resolve();
      },
      read: () => Promise.resolve({ accountKey: 'acct-1', claimId: ATTEMPT }),
    };
    // A card's sign-in of `acct-new`, then its row connects and the host's
    // driver steps every record.
    const signIn = async (card: {
      connected: boolean;
      accountConnection: boolean;
    }): Promise<string[]> => {
      const shown = mcpSignInPlacementBesideConnect(placement, card);
      const attemptId = shown?.begin('acct-new') ?? null;
      store.noteSignInStart({
        serverKey: 'linear',
        configId: 'acct-new',
        attemptId,
      });
      const outcomes: string[] = [];
      for (const record of store.getSnapshot()) {
        const step = mcpSignInPlacementStep(record, {
          now: 1,
          accountKey: 'acct-1',
          scopeKey: 'personal',
          accounts: [row('CONNECTED')],
        });
        if (step.kind !== 'claim') continue;
        const taken = store.take(record.attemptId, step.connectionId);
        if (taken === null) continue;
        const outcome = await settleMcpSignInPlacementClaim(
          taken,
          step.connectionId,
          port,
        );
        if (outcome !== null) store.end(record.attemptId, outcome);
        if (outcome !== null) outcomes.push(outcome);
      }
      return outcomes;
    };
    // 'Connect to account' moves a connected device copy: the choice isn't
    // shown, so nothing is recorded and nothing claims the scope.
    expect(await signIn({ connected: true, accountConnection: false })).toEqual(
      [],
    );
    expect(store.getSnapshot()).toEqual([]);
    expect(claims).toBe(0);
    // A reconnect of an account connection shows no choice either.
    expect(await signIn({ connected: false, accountConnection: true })).toEqual(
      [],
    );
    expect(store.getSnapshot()).toEqual([]);
    expect(claims).toBe(0);
    // Connect beside the shown choice, including a device copy that isn't
    // connected, still places.
    expect(
      await signIn({ connected: false, accountConnection: false }),
    ).toEqual(['placed']);
    expect(claims).toBe(1);
  });

  it('applies a late completion only to the claim and scope still current', async () => {
    // A context change between the click and the record, even one switched
    // back, ends it.
    const store = createMcpSignInPlacementStore(null, () => 5);
    const clicked = store.contextRevision();
    store.noteContext({ accountKey: 'acct-1', scopeKey: 'org:b' });
    store.noteContext({ accountKey: 'acct-1', scopeKey: 'personal' });
    store.begin({ ...waiting, choice: 'all', contextRevision: clicked });
    expect(store.getSnapshot()[0]?.state).toEqual({
      outcome: 'scope-switched',
      at: 5,
    });
    store.begin({
      ...waiting,
      choice: 'all',
      contextRevision: store.contextRevision(),
    });
    expect(store.getSnapshot()[0]?.state).toBe('waiting');
    // A replayed success after another account took over is held, not placed.
    const takenOver: McpSignInPlacementPort = {
      claim: () => Promise.resolve(),
      read: () =>
        Promise.resolve({ accountKey: 'acct-1', claimId: OTHER_CLAIM }),
    };
    expect(
      await settleMcpSignInPlacementClaim(waiting, 'conn-new', takenOver),
    ).toBe('held');
  });

  it('never turns an unreachable scope into a failure', async () => {
    const unreachable: McpSignInPlacementPort = {
      claim: () =>
        Promise.reject(new McpAccountScopeRefusal('unavailable', undefined)),
      read: () => Promise.resolve(null),
    };
    expect(
      await settleMcpSignInPlacementClaim(waiting, 'conn-new', unreachable),
    ).toBeNull();
    // An answered send with nothing to read is undecided too.
    expect(
      await settleMcpSignInPlacementClaim(waiting, 'conn-new', {
        ...unreachable,
        claim: () => Promise.resolve(),
      }),
    ).toBeNull();
    // A definite refusal still fails.
    expect(
      await settleMcpSignInPlacementClaim(waiting, 'conn-new', {
        ...unreachable,
        claim: () =>
          Promise.reject(new McpAccountScopeRefusal('conflict', 'x')),
      }),
    ).toBe('failed');
  });
});
