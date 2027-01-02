import { standIn } from '@canopy/core-runtime/platform/testing';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as WorkspacePersistence from '../../lib/workspace-persistence';
import { getDataDir } from '../../lib/paths';

jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { isEnabled: () => boolean } => ({
    isEnabled: (): boolean => true,
  }),
}));

type SkillsResult = { success: boolean; data?: unknown[]; error?: string };
const loadSkillsMock = jest.fn<SkillsResult, []>();
jest.mock('../../skills/skill-service', () => ({
  loadSkills: (): SkillsResult => loadSkillsMock(),
}));

import type { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { createAgentDefinitionsStore } from '@canopy/core-runtime/node/agent/definitions';
import { createStoredAgentAccess } from '@canopy/core-runtime/node/agent/sharing';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import { OperationService } from '@canopy/core-runtime/node/operations';
import { OperationLedger } from '@canopy/core-runtime/node/operations/ledger';
import { createDataRootInvocableInventoryRuntime } from '@canopy/core-runtime/node/catalog/invocable-inventory-data-root';
import { captureDaemonHookExecutionContext } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { hooksChange } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-change';
import { bindHookExecutionContexts } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-bindings';
import type {
  W5ManifestEdit,
  W5ManifestEditOutcome,
  W5ManifestEditRead,
  W5WorkspaceManifestChange,
  W5WorkspaceManifestEditor,
  W5WorkspaceManifestView,
} from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import {
  createWorkspaceSettingsCommands,
  type WorkspaceHooksUpdateRequest,
  type WorkspaceSettingsCommandHost,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import {
  createCoreWorkspaceContextModule,
  workspaceContextStoreOf,
  type DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  decideAccountResourceContext,
  type ResourceContextAccount,
} from '@canopy/core-runtime/node/workspace/resource-context-guard';
import { createWorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import type { HookInputMap, HookOverrides } from '@canopy/desktop-shared/hooks';
import { backgroundExecutionDeniedMessage } from '@canopy/desktop-shared/node/background-execution-context';
import {
  isChatTabPluginSelections,
  normalizeHookInputMap,
  normalizePluginSelections,
} from '@canopy/desktop-shared/node/lib/canopy-json';
import {
  decideResourceContext,
  type InstallReceipt,
  type ResourceContextDecision,
  type ResourceContextInput,
} from '@canopy/execution-engine/lib/resource-context-policy';
import {
  CATALOG_COLLECTION_STORE_GRANT,
  CATALOG_GRANTS,
  CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_PACKAGE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreAgentDefinition,
  type CoreAgentSharingDetail,
} from '@canopy/protocol/canopy-core';
import { installedItemKey } from '@canopy/protocol/installed-items';
import {
  PERSONAL_WORKSPACE_CONTEXT as PERSONAL,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { createDaemonCatalogCollectionEntries } from '../../../../../core-daemon/src/catalog-collection-entries';
import { createDaemonCollectionStore } from '../../../../../core-daemon/src/catalog-collections';
import {
  createDaemonAgentResourceContextGuard,
  resourceContextPolicy,
} from '../../../../../core-daemon/src/resource-context-ports';
import { registerDaemonGitRouteRefusalSuite } from '../../canopy-runtime/__tests__/daemon-git-route-refusal-suite';
import type * as EntryRouteModule from '../../canopy-runtime/daemon-collection-entry-route';
import type * as WorkspaceContextServiceModule from '../../lib/workspace-context-service';
import { isStoredHookAction } from '../../lib/workspace-persistence';
import { captureDesktopHookExecutionContext } from '../../lib/workspace-script-hook-settings';
import { registerPluginCatalogReuseSuite } from '../../plugins/__tests__/plugin-catalog-reuse-suite';
import { registerPluginIpcWriteOutageSuite } from '../../plugins/__tests__/plugin-ipc-write-outage-suite';
import {
  retryTransientAuthorization,
  WATCHER_AUTHORIZATION_RETRY_DELAYS_MS,
} from '../background-authorization-retry';
import { createBackgroundCapabilityResolver } from '../background-capability-context';
import { authorizeBackgroundExecution } from '../background-execution-context';

const ORG_A = '6f1c2a3e-1111-4a2b-8c3d-000000000001';
const ORG_B = '6f1c2a3e-2222-4a2b-8c3d-000000000002';
const ORG_P = '6f1c2a3e-3333-4a2b-8c3d-000000000003';
const ORG: WorkspaceContext = { kind: 'organization', organizationId: ORG_A };
const OTHER: WorkspaceContext = { kind: 'organization', organizationId: ORG_B };
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const NOW = '2026-12-20T00:00:00.000Z';
const REVISION = '00112233-4455-4677-8899-aabbccddeeff';
const refuse = (reason: string): object => ({ allow: false, reason });

const put = async (file: string, content: unknown): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
};
const agent = (id: string, remoteId?: string): CoreAgentDefinition => ({
  id: `agent_model_${id}`,
  name: id,
  baseModel: 'default',
  instructions: '',
  pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
  createdAt: NOW,
  updatedAt: NOW,
  ...(remoteId ? { importedFromRemoteId: remoteId } : {}),
});
const receipt = (
  ownerContext: WorkspaceContext,
  extra: Partial<InstallReceipt> = {},
): InstallReceipt => ({
  family: 'collections',
  remoteId: 'remote-1',
  shareScope: ownerContext.kind === 'personal' ? 'private' : 'organization',
  ownerContext,
  hash: 'a'.repeat(64),
  authorizedAt: NOW,
  localResourceIds: [ID],
  ...extra,
});

const roots: string[] = [];
const newRoot = async (): Promise<string> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'capability-')));
  roots.push(root);
  return root;
};
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

beforeAll(async () => {
  await import('../../plugins/plugin-service');
}, 60_000);
beforeEach(async () => {
  for (const name of [
    'plugins-cache.json',
    'plugin-cache-index.json',
    'agent-models.json',
  ])
    await rm(join(getDataDir(), name), { force: true });
  loadSkillsMock.mockReset().mockReturnValue({ success: true, data: [] });
});

registerPluginIpcWriteOutageSuite();
registerPluginCatalogReuseSuite();
registerDaemonGitRouteRefusalSuite();

describe('what a background run may use', () => {
  const notReady: ResourceContextDecision = {
    allow: false,
    reason: 'unknown-provenance',
    transient: true,
  };
  const resolver: ReturnType<typeof createBackgroundCapabilityResolver> = (
    capabilities,
  ) =>
    createBackgroundCapabilityResolver(() => Promise.resolve({ allow: true }))(
      capabilities,
    );
  const none = { collectionIds: [], skillRefs: [], pluginRefs: [] };

  it.each([
    [2, [null, { id: 'market', plugins: 'wrong' }]],
    [3, []],
  ])(
    'treats a plugin it cannot find in a version %s catalog as missing, never as allowed',
    async (version, marketplaces) => {
      await put(join(getDataDir(), 'plugins-cache.json'), {
        version,
        lastRefreshed: NOW,
        marketplaces,
      });
      const subjectName: unknown = expect.any(String);
      expect(
        await resolver({
          selections: {
            ...none,
            pluginRefs: [{ marketplaceId: 'market', pluginName: 'plugin' }],
          },
        }),
      ).toEqual({
        allow: false,
        reason: 'missing-dependency',
        subject: { kind: 'plugin', name: subjectName },
      });
    },
  );

  it('asks again while skills or Agents cannot be read, and takes only the background service’s word on an Agent', async () => {
    loadSkillsMock.mockReturnValue({ success: false, error: 'busy' });
    expect(
      await resolver({
        selections: {
          ...none,
          skillRefs: [{ sourceId: 'local', skillName: 'notes' }],
        },
      }),
    ).toEqual(notReady);

    const routeModule =
      await import('../../canopy-runtime/daemon-agent-definitions-route');
    const dataRoot = await newRoot();
    const store = createAgentDefinitionsStore({ dataRoot });
    const service = (get: (typeof store)['get']): void =>
      routeModule.setDaemonAgentDefinitionsRouteForTests(
        standIn<
          NonNullable<
            Parameters<
              typeof routeModule.setDaemonAgentDefinitionsRouteForTests
            >[0]
          >
        >({
          get: async (params: {
            id: string;
            resourceContextEnabled?: boolean;
          }) => ({
            agent: await get(params.id, params),
          }),
          subscribeEvents: () => (): void => undefined,
          close: (): void => undefined,
        }),
      );
    const capabilities = { model: 'agent_model_a' };
    const stored = (agents: string): Promise<void> =>
      put(join(dataRoot, 'agent-models.json'), agents);
    try {
      service(() => Promise.reject(new Error('unavailable')));
      expect(await resolver(capabilities)).toEqual(notReady);
      expect(
        await authorizeBackgroundExecution(
          undefined,
          [{ owner: undefined, requiresHostAuthorization: true, capabilities }],
          { scope: 'global' },
        ),
      ).toEqual(notReady);
      service((id, params) => store.get(id, params));
      await stored('{"version":1,"agents":[');
      expect(await resolver(capabilities)).toEqual(notReady);
      await stored('{"version":1,"agents":[]}');
      await put(join(getDataDir(), 'agent-models.json'), {
        version: 1,
        agents: [agent('a')],
      });
      expect(await resolver(capabilities)).toEqual(
        refuse('missing-dependency'),
      );
      await stored(JSON.stringify({ version: 1, agents: [agent('a')] }));
      await put(join(getDataDir(), 'agent-models.json'), '{');
      expect(await resolver(capabilities)).toEqual({ allow: true });
    } finally {
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
    }
  });

  it.each<[string, ResourceContextDecision[], object, number]>([
    ['is ready on a later try', [notReady, notReady], { allow: true }, 2],
    ['never clears', Array(9).fill(notReady), notReady, 3],
    [
      'stays damaged',
      Array(9).fill({
        allow: false,
        reason: 'plugin-catalog-damaged',
        transient: true,
      }),
      refuse('plugin-catalog-damaged'),
      3,
    ],
    [
      'needs an app update',
      [{ allow: false, reason: 'plugin-catalog-newer' }],
      refuse('plugin-catalog-newer'),
      0,
    ],
  ])(
    'waits a bounded time for an inventory that %s',
    async (_case, answers, settled, waits) => {
      const sleeps: number[] = [];
      expect(
        await retryTransientAuthorization(
          () => Promise.resolve(answers.shift() ?? { allow: true }),
          (ms) => {
            sleeps.push(ms);
            return Promise.resolve();
          },
        ),
      ).toEqual(settled);
      expect(sleeps).toEqual(
        WATCHER_AUTHORIZATION_RETRY_DELAYS_MS.slice(0, waits),
      );
    },
  );

  it('says why a plugin catalog stopped the run', () => {
    expect(backgroundExecutionDeniedMessage('plugin-catalog-newer')).toContain(
      'Update the app',
    );
    expect(
      backgroundExecutionDeniedMessage('plugin-catalog-damaged'),
    ).toContain('is damaged');
  });

  it.each([
    [ORG, { allow: true }],
    [OTHER, refuse('context-mismatch')],
    [PERSONAL, refuse('context-mismatch')],
  ])(
    'uses an organization’s shared connection only in that organization: %j',
    async (context, decision) => {
      const inContext = createBackgroundCapabilityResolver((resource) =>
        Promise.resolve(
          decideResourceContext({
            resource,
            invocation: { mode: 'background', context },
          }),
        ),
      );
      expect(
        await inContext({
          selections: {
            ...none,
            mcpServerRefs: [
              {
                serverId: 'context7',
                configId: 'org-config',
                owner: { type: 'organization', organizationId: ORG_A },
              },
            ],
          },
        }),
      ).toEqual(decision);
    },
  );
});

it('follows the saved plugin catalog and choices when it holds back a turned-off plugin, and holds back all while the catalog is damaged', async () => {
  const dataRoot = await newRoot();
  const plugin = (
    marketplaceId: string,
  ): Parameters<typeof installedItemKey>[0] => ({
    kind: 'plugin',
    marketplaceId,
    pluginName: 'linter',
  });
  const catalog = (content: unknown): Promise<void> =>
    put(join(dataRoot, 'plugins-cache.json'), content);
  const saved = (id: string): object => ({
    version: 2,
    lastRefreshed: NOW,
    marketplaces: [
      { id, name: 'team-tools', plugins: [{ name: 'linter' }] },
      { id: 'other', name: 'Other', plugins: [{ name: 'linter' }] },
    ],
  });
  const turnOff = (name: string): Promise<void> =>
    put(join(dataRoot, 'preferences.json'), {
      version: 1,
      preferences: { disabledInstalledItems: [installedItemKey(plugin(name))] },
    });
  const runtime = createDataRootInvocableInventoryRuntime({
    dataRoot,
    environment: { HOME: dataRoot },
    os: 'linux',
  });
  const off = async (): Promise<string[]> => {
    const policy = await runtime.readDisabledPolicy();
    return ['first', 'second', 'other'].filter((id) =>
      policy.isDisabled(plugin(id)),
    );
  };

  await turnOff('team-tools');
  await catalog(saved('first'));
  expect(await off()).toEqual(['first']);
  await catalog(saved('second'));
  expect(await off()).toEqual(['second']);
  await turnOff('Other');
  expect(await off()).toEqual(['other']);
  await catalog('{"version":2,');
  expect(await off()).toEqual(['first', 'second', 'other']);
  await rm(join(dataRoot, 'plugins-cache.json'));
  expect(await off()).toEqual([]);
  await catalog(saved('first'));
  expect(await off()).toEqual(['other']);
});

describe('the organization a hook runs in', () => {
  it('is checked again when the hook starts', async () => {
    const read = jest
      .spyOn(
        jest.requireActual<typeof WorkspacePersistence>(
          '../../lib/workspace-persistence',
        ),
        'readWorkspaceConfigDetailed',
      )
      .mockResolvedValue(
        standIn({
          authority: 'ok',
          ownerMalformed: false,
          memoryMalformed: false,
          config: {
            type: 'multi-repo',
            repos: [],
            owner: { type: 'organization', organizationId: ORG_A },
          },
        }),
      );
    const launch = (bound: string): Promise<ResourceContextDecision> =>
      authorizeBackgroundExecution(bound, [{ owner: { type: 'system' } }], {
        projectId: 'ws',
        worktreeId: 'wt',
      });
    try {
      for (const other of [`org:${ORG_B}`, 'personal'])
        expect(await launch(other)).toEqual(refuse('context-mismatch'));
      expect(await launch('organization:not-a-uuid')).toEqual(
        refuse('unsupported-target'),
      );
      const own = await launch(`org:${ORG_A}`);
      expect(own).not.toEqual(refuse('context-mismatch'));
      expect(own).not.toEqual(refuse('unsupported-target'));
    } finally {
      read.mockRestore();
    }
  });

  const CONTEXT = `org:${ORG_A}`;
  const pipeline = { type: 'pipeline', source: 'local', id: 'kept' } as const;
  const personal = { executionContext: 'personal' };
  const next = (): HookInputMap => ({
    worktree_created: [
      pipeline,
      { ...pipeline, source: 'project' },
      {
        type: 'chat',
        prompt: 'same prompt',
        executionContext: `org:${ORG_B}`,
      },
      { type: 'chat', prompt: 'new prompt' },
      { type: 'command', command: 'echo' },
    ],
    pull_request_opened: null,
  });

  const copyHooks = (
    hooks: HookInputMap | HookOverrides | undefined,
  ): HookOverrides | undefined => {
    if (hooks === undefined) return undefined;
    const out: HookOverrides = {};
    for (const [trigger, actions] of Object.entries(hooks)) {
      if (actions === undefined) continue;
      out[trigger] =
        actions === null ? null : actions.map((action) => ({ ...action }));
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  async function save(
    capture: WorkspaceSettingsCommandHost['captureHookExecutionContext'],
    view: W5WorkspaceManifestView,
    request: Pick<
      WorkspaceHooksUpdateRequest,
      'change' | 'hostExecutionContext'
    >,
  ): Promise<W5WorkspaceManifestChange[]> {
    const edits: W5WorkspaceManifestChange[] = [];
    const manifest: W5WorkspaceManifestEditor = {
      readAuthority: () => Promise.resolve('ok'),
      async edit<T>(
        _workspaceId: string,
        apply: (
          view: W5WorkspaceManifestView,
          read: W5ManifestEditRead,
        ) => W5ManifestEdit<T> | Promise<W5ManifestEdit<T>>,
      ): Promise<W5ManifestEditOutcome<T>> {
        const decided = await apply(view, {
          authority: 'ok',
          memoryMalformed: false,
        });
        if (decided.change) edits.push(decided.change);
        return { status: 'edited' as const, result: decided.result };
      },
    };
    await createWorkspaceSettingsCommands({
      decision: {
        runKeyed: () => Promise.reject(new Error('unkeyed save')),
        admitStorage: (_targets, operation) => operation(),
        caller: (source) => `test:${source}`,
        isHostRefusal: () => false,
      },
      checkExpectedRevision: () => Promise.resolve(),
      withCommit: (_options, work) => work(),
      paths: {
        workspaceIndex: () => '/data/workspaces.json',
        workspaceManifest: (id) => `/data/${id}/workspace.json`,
        worktreeList: (id) => `/data/${id}/worktrees.json`,
      },
      validateId: () => undefined,
      manifest,
      isWritableScope: () => true,
      readOnlyScopeMessage: 'read-only',
      normalizeHookInputMap: copyHooks,
      captureHookExecutionContext: capture,
    }).updateHooks({ workspaceId: 'ws', source: 'desktop', ...request });
    return edits;
  }

  it('is kept for a hook already on and set for a new one, the same from the app and the background service', async () => {
    const context = jest
      .spyOn(
        jest.requireActual<typeof WorkspaceContextServiceModule>(
          '../../lib/workspace-context-service',
        ),
        'getWorkspaceContextService',
      )
      .mockReturnValue(
        standIn<WorkspaceContextServiceModule.WorkspaceContextService>({
          initialize: () => Promise.resolve(),
          whenIdle: () => Promise.resolve(),
          getState: () => ({ context: ORG }),
        }),
      );
    const { worktree_created = null } = next();
    try {
      for (const captured of [
        await captureDesktopHookExecutionContext(),
        await captureDaemonHookExecutionContext({
          workspaceId: 'ws',
          source: 'desktop',
          change: { kind: 'replace', hooks: next() },
          hostExecutionContext: CONTEXT,
        }),
      ])
        expect(
          bindHookExecutionContexts(
            { worktree_created, pull_request_opened: null },
            {
              worktree_created: [
                { ...pipeline, ...personal },
                { type: 'chat', prompt: ' same prompt ', ...personal },
              ],
            },
            captured,
          ),
        ).toEqual({
          worktree_created: [
            { ...pipeline, ...personal },
            { ...pipeline, source: 'project', executionContext: CONTEXT },
            { type: 'chat', prompt: 'same prompt', ...personal },
            { type: 'chat', prompt: 'new prompt', executionContext: CONTEXT },
            { type: 'command', command: 'echo' },
          ],
          pull_request_opened: null,
        });
      const enabled: HookOverrides = {
        worktree_created: [
          { ...pipeline, ...personal },
          { type: 'chat', prompt: ' same prompt ', ...personal },
        ],
      };
      const bound = bindHookExecutionContexts(
        copyHooks(next()),
        enabled,
        CONTEXT,
      );
      const repo = { id: 'a', name: 'a', repoPath: '/a', hooks: enabled };
      for (const [capture, options] of [
        [captureDesktopHookExecutionContext, {}],
        [captureDaemonHookExecutionContext, { hostExecutionContext: CONTEXT }],
      ] as const) {
        expect(
          await save(
            capture,
            { type: 'single-repo', repos: [], hooks: enabled },
            {
              change: { kind: 'replace', hooks: next() },
              ...options,
            },
          ),
        ).toEqual([{ hooks: bound }]);
        expect(
          await save(
            capture,
            { type: 'multi-repo', repos: [repo] },
            {
              change: {
                kind: 'repositories',
                repos: [{ repoId: 'a', hooks: next() }],
              },
              ...options,
            },
          ),
        ).toEqual([{ repos: [{ ...repo, hooks: bound }] }]);
      }
    } finally {
      context.mockRestore();
    }
  });

  it('is never saved with a hook action neither host could read back', () => {
    const daemon = createWorkspaceConfigNormalizer({
      normalizeHookInputMap,
      normalizePluginSelections,
      isChatTabPluginSelections,
    }).isStoredHookAction;
    for (const guard of [isStoredHookAction, daemon]) {
      for (const action of [
        { type: 'chat', prompt: '   ' },
        { type: 'chat', prompt: 'p', model: 7 },
      ])
        expect(() =>
          hooksChange(
            { kind: 'replace', hooks: { worktree_created: [standIn(action)] } },
            guard,
          ),
        ).toThrow('A hook action is not valid.');
      expect(
        hooksChange({ kind: 'replace', hooks: standIn(next()) }, guard),
      ).toEqual({ kind: 'replace', hooks: next() });
    }
  });
});

type Custody = 'current' | 'stale' | 'absent' | 'previous' | 'unavailable';
interface Setup {
  custody?: Custody;
  context?: WorkspaceContext;
  receipts?: Record<string, unknown[]> | string;
  sync?: object | null;
  during?: (world: World) => Promise<unknown>;
  refresh?: {
    outcome: string;
    then?: Custody;
    during?: (world: World) => Promise<unknown>;
  };
}
interface World {
  root: string;
  store: DaemonWorkspaceContextStore;
  sync: () => Promise<unknown>;
  hooks: { onList?: () => Promise<unknown> };
  account: DaemonCloudAccountServices;
  module: ReturnType<typeof createCoreWorkspaceContextModule>;
  refreshes: AbortSignal[];
}

describe('the background service, for a signed-in person', () => {
  const file = (world: World): string =>
    join(world.root, 'collections', `collection-${ID}.json`);
  const saveCollection = (world: World, extra: object = {}): Promise<void> =>
    put(file(world), {
      version: 2,
      collection: {
        revision: 'rev-1',
        id: ID,
        name: 'Team kit',
        description: '',
        skills: [],
        plugins: [],
        mcpServers: [],
        updatedAt: NOW,
        ...extra,
      },
    });
  const saveReceipts = (
    world: World,
    receipts: Setup['receipts'],
  ): Promise<void> =>
    put(
      join(world.root, 'resource-install-receipts.json'),
      typeof receipts === 'string'
        ? receipts
        : { version: 1, byAccount: receipts },
    );
  const stored = (world: World): Promise<string> =>
    readFile(file(world), 'utf8').catch((error: unknown): string => {
      if (Reflect.get(Object(error), 'code') === 'ENOENT') return 'deleted';
      throw error;
    });

  const open = async (setup: Setup = {}): Promise<World> => {
    const root = await newRoot();
    let custody = setup.custody ?? 'current';
    const module = createCoreWorkspaceContextModule({ dataRoot: root });
    const store = workspaceContextStoreOf(module);
    if (!store) throw new Error('The context module has no store.');
    const account = standIn<DaemonCloudAccountServices>({
      custody: {
        read: async (): Promise<object> => {
          await setup.during?.(world);
          if (custody === 'unavailable') return { kind: 'unavailable' };
          const record = {
            accountId: custody === 'previous' ? 'acct-0' : 'acct-1',
            personalOrganizationId: ORG_P,
            entry: {
              capabilities: ['resource-context-v1'],
              organizations: custody === 'stale' ? [] : [{ id: ORG_A }],
            },
          };
          return {
            kind: 'ok',
            document: { record: custody === 'absent' ? null : record },
          };
        },
      },
      refresher: {
        refresh: async (signal: AbortSignal): Promise<object> => {
          world.refreshes.push(signal);
          await setup.refresh?.during?.(world);
          custody = setup.refresh?.then ?? custody;
          return { outcome: setup.refresh?.outcome ?? 'applied' };
        },
      },
    });
    const sync = (): Promise<unknown> =>
      store.syncAccount({
        accountId: 'acct-1',
        personalOrganizationId: ORG_P,
        organizations: [{ id: ORG_A, name: 'A', role: 'MEMBER' }],
        organizationProjectsAvailable: true,
        ...setup.sync,
      });
    const world: World = {
      root,
      store,
      sync,
      hooks: {},
      refreshes: [],
      account,
      module,
    };
    if (setup.sync !== null) await sync();
    if (setup.context) await store.set(setup.context);
    if (setup.receipts) await saveReceipts(world, setup.receipts);
    await saveCollection(world);
    return world;
  };

  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:collection-entries',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: [
      CATALOG_GRANTS.read,
      CATALOG_GRANTS.write,
      CATALOG_COLLECTION_STORE_GRANT,
    ],
  };
  const queries = CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS;
  const instructions = {
    ...CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
    ...CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
    ...CORE_CATALOG_COLLECTION_PACKAGE_INSTRUCTION_DEFINITIONS,
  };
  type Daemon = CanopyDispatcher<
    typeof queries,
    typeof instructions,
    Record<never, never>
  >;
  const SKILL = { sourceId: 'custom:app', skillName: 'kit' };
  const services: OperationService[] = [];
  afterEach(() => {
    for (const service of services.splice(0)) service.close();
  });
  const daemonOf = (world: World): Daemon => {
    const operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(world.root, 'operations.sqlite')),
    });
    services.push(operations);
    return standIn<Daemon>(
      createCanopyDispatcher(
        standIn<never>({
          profile: 'core',
          definitions: { queries, instructions, streams: {} },
          handlers: createDaemonCatalogCollectionEntries({
            store: createDaemonCollectionStore({
              dataRoot: world.root,
              platform: { flushDirectory: () => Promise.resolve(undefined) },
            }),
            operations,
            workspaceContext: world.module,
            cloudAccount: world.account,
            dataRoot: world.root,
            pluginReads: standIn({
              handlers: {
                queries: {
                  'core.catalog.plugin.catalog.list': async () => {
                    await world.hooks.onList?.();
                    return { skills: [SKILL], plugins: [], mcpServers: [] };
                  },
                },
              },
            }),
          }).handlers,
        }),
      ),
    );
  };
  const entryId = `collection:${ID}`;
  let keys = 0;
  const keyed = (): { idempotencyKey: string } => ({
    idempotencyKey: String((keys += 1)).padStart(32, '0'),
  });
  const get = (
    daemon: Daemon,
    read: 'entry' | 'management',
    signal?: AbortSignal,
  ): Promise<unknown> =>
    daemon.query(
      'core.catalog.entry.get',
      { kind: 'collection', read, entryId },
      { caller, signal },
    );
  const remove = (
    daemon: Daemon,
    expected: object = { expectedRevision: 'rev-1' },
  ): Promise<unknown> => {
    const metadata = keyed();
    return daemon.instruction(
      'core.catalog.entry.delete',
      standIn({ kind: 'collection', entryId, _meta: metadata, ...expected }),
      { caller, metadata },
    );
  };
  const upsert = (daemon: Daemon, over: object = {}): Promise<unknown> => {
    const metadata = keyed();
    return daemon.instruction(
      'core.catalog.entry.upsert',
      standIn({
        kind: 'collection',
        entryId,
        expectedRevision: 'rev-1',
        name: 'Renamed kit',
        description: '',
        members: { skills: [], plugins: [], mcpServers: [] },
        sharedRevision: null,
        _meta: metadata,
        ...over,
      }),
      { caller, metadata },
    );
  };
  const declined = { payload: { kind: 'capability_unavailable' } };
  const refused = (
    kind: 'permission_denied' | 'failed_precondition',
    reason: string,
  ): object => ({
    payload: {
      kind,
      code: 'core.catalog.entryUnreadable',
      message: `Resource unavailable (${reason})`,
    },
  });
  const removed = refused('permission_denied', 'access-removed');
  const moved = refused('failed_precondition', 'context-mismatch');
  const installed: Setup = {
    context: ORG,
    receipts: { 'acct-1': [receipt(ORG)] },
  };
  const joined: Setup = { ...installed, custody: 'stale' };
  const signOutAndIn = (world: World): Promise<unknown> => world.sync();

  const leftOut = refused('failed_precondition', 'access-removed');
  const refreshed = (
    outcome: string,
    then?: Custody,
    during?: Setup['during'],
  ): Setup => ({ ...joined, refresh: { outcome, then, during } });
  const absent: Setup = { ...installed, custody: 'absent' };
  const previous: Setup = { ...installed, custody: 'previous' };
  const switchTo =
    (context: WorkspaceContext) =>
    ({ store }: World): Promise<unknown> =>
      store.set(context);

  it.each<[string, object | null, Record<string, Setup>]>([
    [
      'does it',
      null,
      {
        'their own, in Personal': {},
        'their own, signed out': {
          custody: 'absent',
          sync: { accountId: null },
        },
        'the organization’s, in it': installed,
        'any, with organization projects off': {
          custody: 'absent',
          receipts: { 'acct-2': [receipt(ORG)] },
          sync: { organizationProjectsAvailable: false },
        },
        'one of an organization just joined': refreshed('applied', 'current'),
        'the same, refreshed by someone else': refreshed(
          'superseded',
          'current',
        ),
      },
    ],
    [
      'leaves it to the app',
      declined,
      {
        'account not shared yet': { sync: null },
        'sign-in not arrived': absent,
        'last account still held': previous,
        'sign-out not arrived': { sync: { accountId: null } },
        'refresh offline': refreshed('offline', 'current'),
        'refresh unusable': refreshed('invalid-snapshot', 'current'),
        'refresh from a newer version': refreshed('new', 'current'),
        'refresh found another account': refreshed('applied', 'previous'),
      },
    ],
    [
      'refuses: the person has no access',
      removed,
      {
        'left the organization': {
          context: ORG,
          receipts: { 'acct-1': [receipt(OTHER)] },
        },
        'membership not confirmed': refreshed('applied'),
        'signed out': refreshed('unauthenticated', 'current'),
        'refresh forbidden': refreshed('forbidden', 'current'),
        'account changed': { during: signOutAndIn },
        'account changed, sign-in not arrived': {
          ...absent,
          during: signOutAndIn,
        },
        'account changed, last one held': { ...previous, during: signOutAndIn },
        'account changed in the refresh': refreshed(
          'applied',
          'current',
          signOutAndIn,
        ),
        'account changed, refresh offline': refreshed(
          'offline',
          'current',
          signOutAndIn,
        ),
      },
    ],
    [
      'refuses: the install is not known to be theirs',
      leftOut,
      {
        'another account’s': { receipts: { 'acct-2': [receipt(ORG)] } },
        'account unreadable': { ...installed, custody: 'unavailable' },
        'account read failed': {
          ...installed,
          during: (): Promise<unknown> => Promise.reject(new Error('locked')),
        },
      },
    ],
    [
      'refuses: the organization was switched',
      moved,
      {
        'while reading the account': { during: switchTo(ORG) },
        'in the refresh': refreshed('applied', 'current', switchTo(PERSONAL)),
      },
    ],
    [
      'refuses: an organization’s Collection in Personal',
      refused('permission_denied', 'context-mismatch'),
      { installed: { receipts: { 'acct-1': [receipt(ORG)] } } },
    ],
    [
      'refuses: damaged install records',
      refused('failed_precondition', 'receipt-unreadable'),
      { damaged: { receipts: '{' } },
    ],
  ])(
    'asked to open or delete a Collection, %s',
    async (_case, refusal, setups) => {
      expect(Object.keys(setups).length).toBeGreaterThan(0);
      for (const [name, setup] of Object.entries(setups)) {
        if (!refusal) {
          const world = await open(setup);
          const daemon = daemonOf(world);
          await expect(get(daemon, 'management')).resolves.toBeDefined();
          await expect(remove(daemon)).resolves.toMatchObject({
            deleted: true,
          });
          if (setup.refresh) expect(world.refreshes).toHaveLength(1);
          continue;
        }
        for (const run of [
          (daemon: Daemon): Promise<unknown> => get(daemon, 'management'),
          (daemon: Daemon): Promise<unknown> => remove(daemon),
        ]) {
          const world = await open(setup);
          await expect(run(daemonOf(world))).rejects.toMatchObject(refusal);
          const kept: unknown = expect.stringContaining('rev-1');
          expect({ name, stored: await stored(world) }).toEqual({
            name,
            stored: kept,
          });
        }
      }
    },
  );
  it('stops a Collection account refresh when the caller leaves', async (): Promise<void> => {
    const caller = new AbortController();
    const world = await open(
      refreshed('offline', 'stale', () => {
        caller.abort();
        return Promise.resolve();
      }),
    );
    await expect(
      get(daemonOf(world), 'management', caller.signal),
    ).rejects.toBeDefined();
    expect(world.refreshes).toHaveLength(1);
    expect(world.refreshes[0]?.aborted).toBe(true);
    expect(await stored(world)).toContain('rev-1');
  });

  it('shows, changes and creates a person’s own Collection', async () => {
    const world = await open();
    const daemon = daemonOf(world);
    expect(await get(daemon, 'entry')).toMatchObject({
      read: 'entry',
      entry: { entryId, revision: 'rev-1', unresolvedMembers: [] },
    });
    expect(await upsert(daemon)).toMatchObject({
      entry: { name: 'Renamed kit', unresolvedMembers: [] },
    });
    expect(await stored(world)).toContain('Renamed kit');
    expect(
      await upsert(daemon, {
        entryId: null,
        expectedRevision: null,
        name: 'New kit',
      }),
    ).toMatchObject({ entry: { name: 'New kit', sharedSource: null } });
    expect(await remove(daemonOf(await open()))).toMatchObject({
      deleted: true,
    });
  });

  it('leaves shared, installed and skill-bearing Collections to the app, and damaged ones alone', async () => {
    const world = await open();
    const daemon = daemonOf(world);
    await expect(
      upsert(daemon, {
        members: { skills: [SKILL], plugins: [], mcpServers: [] },
      }),
    ).rejects.toMatchObject(declined);
    await saveCollection(world, {
      sharedSource: { remoteId: 'remote-1', fetchedAt: NOW },
    });
    for (const attempt of [
      get(daemon, 'entry'),
      get(daemon, 'management'),
      upsert(daemon),
      remove(daemon),
    ])
      await expect(attempt).rejects.toMatchObject(declined);
    expect(await stored(world)).toContain('"rev-1"');
    await saveCollection(world);
    await saveReceipts(world, { 'acct-1': [receipt(PERSONAL)] });
    await expect(get(daemon, 'entry')).rejects.toMatchObject(declined);

    await saveReceipts(world, {});
    const bytes = '{"version":2,"collection":';
    await writeFile(file(world), bytes);
    const expectedStoredBytesHash = createHash('sha256')
      .update(bytes)
      .digest('hex');
    for (const attempt of [
      get(daemon, 'management'),
      remove(daemon, { expectedStoredBytesHash }),
    ])
      await expect(attempt).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.catalog.entryUnreadable',
        },
      });
    expect(await stored(world)).toBe(bytes);
  });

  it.each([
    ['account', signOutAndIn, removed],
    ['organization', switchTo(ORG), moved],
  ])(
    'writes and shows nothing once the %s changes during the request',
    async (_what, change, refusal) => {
      for (const run of [
        upsert,
        (daemon: Daemon): Promise<unknown> => get(daemon, 'entry'),
      ]) {
        const world = await open();
        world.hooks.onList = (): Promise<unknown> => change(world);
        await expect(run(daemonOf(world))).rejects.toMatchObject(refusal);
        expect(await stored(world)).toContain('Team kit');
      }
    },
  );

  describe('decides who may see and use a stored Agent', () => {
    const detail = (id: string, owner: object): CoreAgentSharingDetail =>
      standIn<CoreAgentSharingDetail>({ id, owner });
    const mine = (id: string): Promise<CoreAgentSharingDetail> =>
      Promise.resolve(detail(id, { type: 'user', id: 'acct-1', name: null }));
    const accessOf = (
      world: World,
      rows: CoreAgentDefinition[],
      readShared = mine,
      recordInstall: (input: object) => Promise<void> = () => Promise.resolve(),
      link: 'linked' | 'unlinked' | 'unknown' = 'unlinked',
    ): ReturnType<typeof createStoredAgentAccess> => {
      const guard = createDaemonAgentResourceContextGuard({
        workspaceContext: world.module,
        cloudAccount: world.account,
        dataRoot: world.root,
        personalOrgLink: () => Promise.resolve(link),
      });
      if (!guard) throw new Error('no guard');
      return createStoredAgentAccess({
        guard,
        store: {
          list: () => Promise.resolve(rows),
          get: (id) =>
            Promise.resolve(rows.find((row) => row.id === id) ?? null),
        },
        readShared,
        recordInstall,
      });
    };
    const owned = (id: string, owner: WorkspaceContext): InstallReceipt =>
      receipt(owner, {
        family: 'agents',
        localResourceIds: [`agent_model_${id}`],
      });
    const shared = [agent('shared', 'r-1')];
    const sharedId = 'agent_model_shared';

    it('as allowed, denied or not checked yet', async () => {
      const world = await open({
        receipts: {
          'acct-1': [
            { family: 'agents', localResourceIds: ['agent_model_damaged'] },
          ],
          'acct-2': [owned('other_account', PERSONAL)],
        },
      });
      const cloud = (kind: 'permission_denied' | 'not_found'): Error =>
        new CanopyOperationError({
          kind,
          code: `core.agentSharing.${kind === 'not_found' ? 'notFound' : 'unauthorized'}`,
          message: 'refused',
          retry: { kind: 'never' },
        });
      const refusals: Record<string, Error> = {
        'r-forbidden': cloud('permission_denied'),
        'r-gone': cloud('not_found'),
        'r-outage': new Error('socket hang up'),
      };
      const { revision } = await world.store.get();
      const list = await accessOf(
        world,
        [
          agent('local'),
          agent('shared', 'r-shared'),
          agent('forbidden', 'r-forbidden'),
          agent('gone', 'r-gone'),
          agent('outage', 'r-outage'),
          agent('other_org', 'r-org'),
          agent('other_account'),
          agent('damaged'),
        ],
        (id) =>
          refusals[id]
            ? Promise.reject(refusals[id])
            : id === 'r-org'
              ? Promise.resolve(
                  detail(id, { type: 'organization', id: ORG_A, name: null }),
                )
              : mine(id),
      ).list();
      expect(list.checkedFor).toEqual({
        accountId: 'acct-1',
        context: PERSONAL,
        revision,
      });
      expect(list.allowed.map((row) => [row.agent.id, row.remoteId])).toEqual([
        ['agent_model_local', null],
        [sharedId, 'r-shared'],
      ]);
      expect(
        list.denied.map((row) => [row.agentId, row.remoteId, row.reason]),
      ).toEqual([
        ['agent_model_forbidden', 'r-forbidden', null],
        ['agent_model_gone', 'r-gone', null],
        ['agent_model_other_org', 'r-org', 'context-mismatch'],
        ['agent_model_other_account', null, 'unknown-provenance'],
      ]);
      expect(list.unchecked).toEqual([
        'agent_model_outage',
        'agent_model_damaged',
      ]);
    });

    it('without denying a shared one while the account cannot be read or has not arrived', async () => {
      const rows = [agent('local'), agent('installed', 'r-1')];
      for (const custody of ['unavailable', 'absent'] as const) {
        const world = await open({
          custody,
          receipts: { 'acct-1': [owned('installed', PERSONAL)] },
        });
        expect(await accessOf(world, rows).list()).toMatchObject({
          allowed: [{ agent: { id: 'agent_model_local' } }],
          denied: [],
          unchecked: ['agent_model_installed'],
        });
      }
      await expect(
        accessOf(await open({ sync: null }), rows).list(),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    });

    it('only for the account and organization it started with', async () => {
      const world = await open();
      for (const change of [signOutAndIn, switchTo(ORG)]) {
        const whileReading = accessOf(world, shared, async (id) => {
          await change(world);
          return mine(id);
        });
        await expect(whileReading.list()).rejects.toThrow('context-mismatch');
        await world.store.set(PERSONAL);
        const refusal = await whileReading
          .get({ id: sharedId })
          .catch((error: unknown) => error);
        expect(refusal).toMatchObject({
          message: 'Agent unavailable (context-mismatch)',
        });
        expect(refusal).not.toHaveProperty('payload.details');
        await world.store.set(PERSONAL);
      }
      const whileRecording = accessOf(world, shared, mine, async () => {
        await world.sync();
      });
      await expect(whileRecording.list()).rejects.toThrow('context-mismatch');
    });

    it('and records a missing install for the account it checked, unless told not to', async () => {
      const world = await open();
      const recorded: object[] = [];
      const record = (input: object): Promise<void> => {
        recorded.push(input);
        return Promise.resolve();
      };
      const access = accessOf(world, shared, mine, record);
      expect(
        await access.get({ id: sharedId, recordMissingReceipt: false }),
      ).toMatchObject({ agent: { id: sharedId } });
      const withdrawn = new AbortController();
      await expect(
        accessOf(
          world,
          shared,
          (id) => {
            withdrawn.abort();
            return mine(id);
          },
          record,
        ).list(withdrawn.signal),
      ).rejects.toThrow();
      expect(recorded).toEqual([]);
      const { revision } = await world.store.get();
      await access.get({ id: sharedId });
      expect(recorded).toMatchObject([
        {
          localId: sharedId,
          detail: { id: 'r-1' },
          checkedFor: { accountId: 'acct-1', context: PERSONAL, revision },
        },
      ]);
      expect(
        await accessOf(world, shared, mine, () =>
          Promise.reject(new Error('disk full')),
        ).list(),
      ).toMatchObject({ allowed: [], unchecked: [sharedId] });
    });

    it.each<
      [
        string,
        WorkspaceContext,
        'linked' | 'unlinked' | 'unknown',
        string | null,
      ]
    >([
      ['mine', PERSONAL, 'unlinked', null],
      ['theirs', ORG, 'unlinked', null],
      ['mine', ORG, 'linked', null],
      ['app-advisor', ORG, 'unlinked', null],
      ['theirs', PERSONAL, 'unlinked', 'unsupported-target'],
      ['mine', ORG, 'unlinked', 'unsupported-target'],
      ['cowork', ORG, 'unlinked', 'unsupported-target'],
      ['gone', PERSONAL, 'unlinked', 'unsupported-target'],
      ['damaged', PERSONAL, 'unlinked', 'unknown-provenance'],
      ['mine', ORG, 'unknown', 'unknown-provenance'],
    ])(
      'in the project of the turn: %s in %j, %s',
      async (projectId, context, link, reason) => {
        const world = await open({ context });
        const at = join(world.root, 'workspaces');
        const projects: Record<string, object> = {
          mine: {},
          theirs: {
            owner: {
              type: 'organization',
              organizationId: ORG_A,
              projectId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              instanceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              bindingGeneration: 0,
            },
          },
          cowork: { type: 'cowork' },
          damaged: { owner: { type: 'organization' } },
        };
        await put(join(at, 'index.json'), {
          version: 1,
          workspaces: Object.entries(projects).map(([id, fields]) => ({
            id,
            name: id,
            type: 'single-repo',
            color: '#fff',
            ...('type' in fields && { type: fields.type }),
          })),
        });
        for (const [id, fields] of Object.entries(projects))
          await put(join(at, id, 'workspace.json'), {
            version: 1,
            type: 'single-repo',
            repoPath: '/r',
            repos: [],
            ...fields,
          });
        const answer = await accessOf(world, shared, mine, undefined, link)
          .get({ id: sharedId, projectId })
          .catch((error: unknown) => error);
        if (reason === null)
          expect(answer).toMatchObject({ agent: { id: sharedId } });
        else {
          expect(answer).toMatchObject({
            message: `Agent unavailable (${reason})`,
          });
          if (reason === 'unknown-provenance')
            expect(answer).not.toHaveProperty('payload.details');
          else
            expect(answer).toMatchObject({
              payload: {
                details: { access: 'denied', remoteId: null, reason },
              },
            });
        }
      },
    );
  });
});

describe('the app in front of the background service', () => {
  const mockInProcess = jest.fn();
  const mockReadSource = jest.fn();
  const mockNoteDelete = jest.fn();
  const mockNoteWrite = jest.fn();
  const mockRefreshInventory = jest.fn();
  const mockDiagnostic = jest.fn();
  const mockRecordInstall = jest.fn<Promise<void>, unknown[]>();
  const mockGetShared = jest.fn();
  const mockSubscribe = jest.fn();
  let mockLatched: boolean;
  let mockSameRoot: boolean;
  let mockAdvertised: boolean;
  let mockEnforced: boolean;
  let mockSelected: WorkspaceContext;
  let mockAccount: ResourceContextAccount;
  let mockEpochs: number[] = [];
  let mockContext: () => Promise<object>;
  let mockDial: () => Promise<object>;
  type Options = { signal?: AbortSignal; markDispatched?: () => void };
  let mockAnswer: (
    op: string,
    params?: unknown,
    options?: Options,
  ) => Promise<unknown>;
  let ClientError: typeof CanopyClientError;
  let markUnreachable: (error: Error, reason: 'connect_timeout') => Error;
  let translate: (definition: never, error: unknown) => { payload: object };
  let definitions: Record<string, unknown>;
  let route: typeof EntryRouteModule;
  let decide: (input: ResourceContextInput) => Promise<ResourceContextDecision>;

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../../local-only/hosted-features', () => ({
      organizationProjectsAvailable: (): boolean => true,
    }));
    jest.doMock('../../observability', () => ({
      getObservabilityService: (): object => ({
        recordSessionDiagnostic: mockDiagnostic,
      }),
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', () => ({
      readCanopyCloudAccountWithStatus: (): Promise<object> =>
        Promise.resolve(mockAccount),
    }));
    jest.doMock('../../collections/collection-store', () => ({
      readCollectionSharedSource: mockReadSource,
      noteCollectionEntryDeleteInDaemon: mockNoteDelete,
      noteCollectionEntryWriteInDaemon: mockNoteWrite,
    }));
    jest.doMock('../../plugins/invocable-inventory-service', () => ({
      refreshInvocableInventoryAfterMutation: mockRefreshInventory,
    }));
    jest.doMock('../../lib/resource-context', () => ({
      resourceContextEnabled: (): boolean => mockEnforced,
      resourceContextSnapshot: (): Promise<string> => Promise.resolve('epoch'),
      assertResourceContextSnapshot: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../../lib/workspace-context-service', () => ({
      getWorkspaceContextService: (): object => ({
        initialize: (): Promise<void> => Promise.resolve(),
        whenIdle: (): Promise<void> => Promise.resolve(),
        accountEpoch: (): number => mockEpochs.shift() ?? 1,
        getState: (): object => ({ context: mockSelected }),
      }),
    }));
    jest.doMock('../../lib/resource-install-context', () => ({
      recordResourceInstall: mockRecordInstall,
    }));
    jest.doMock('../../collections/canopy-server-client', () => ({
      getSharedCollection: mockGetShared,
    }));
    jest.doMock('../../canopy-cloud/shared-item-subscriptions', () => ({
      recordSharedItemInstall: mockSubscribe,
    }));
    jest.doMock('../../lib/daemon-mcp-curated-route', () => ({
      daemonHostPlatform: (): string => 'win32',
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: (): string => '/data',
      isSameDataRoot: (): Promise<boolean> => Promise.resolve(mockSameRoot),
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): object => ({
        isLatched: (): boolean => mockLatched,
        setConsumerEnabled: jest.fn(),
        noteFallback: jest.fn(),
      }),
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<object> => mockContext(),
      getElectronDaemonConnections: (): object => ({
        get: (): Promise<object> => mockDial(),
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({ markUnreachable } =
        await import('../../canopy-runtime/electron-daemon-connection'));
      ({ translateCanopyHandlerError: translate } =
        await import('@canopy/core-runtime'));
      const protocol = await import('@canopy/protocol/canopy-core');
      definitions = {
        ...protocol.CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
        ...protocol.CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
      };
      route =
        await import('../../canopy-runtime/daemon-collection-entry-route');
      const policy = await import('../resource-context-policy-service');
      decide = (input): Promise<ResourceContextDecision> =>
        policy.getResourceContextPolicyService().decide(input);
    });
    await import('../../canopy-runtime/collection-receipt-responder');
  }, 60_000);
  afterAll(() => {
    jest.resetModules();
  });

  const client = (openStream: (op: string) => Promise<object>): object => ({
    manifest: { has: (): boolean => mockAdvertised },
    openStream,
    signal: new AbortController().signal,
    query: (op: string, params: unknown) => mockAnswer(op, params),
    instruction: (op: string, params: unknown, options?: Options) =>
      mockAnswer(op, params, options),
  });
  const fail = (
    kind: CanopyClientError['payload']['kind'],
    message: string = kind,
    extra: object = {},
  ): (() => Promise<never>) => {
    return () =>
      Promise.reject(
        new ClientError({ kind, message, retry: { kind: 'never' }, ...extra }),
      );
  };
  const settled = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));
  const ranInApp = { inProcess: true };
  beforeEach(() => {
    jest.clearAllMocks();
    mockInProcess.mockReset().mockResolvedValue(ranInApp);
    mockReadSource.mockReset().mockResolvedValue(null);
    mockRecordInstall.mockReset().mockResolvedValue(undefined);
    mockEnforced = false;
    mockSelected = ORG;
    mockLatched = false;
    mockSameRoot = true;
    mockAdvertised = true;
    mockContext = (): Promise<object> =>
      Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' });
    mockDial = (): Promise<object> =>
      Promise.resolve({
        client: client(() =>
          Promise.resolve({ onFrame: jest.fn(), close: jest.fn() }),
        ),
      });
    mockAnswer = (): Promise<unknown> => Promise.resolve({ served: true });
  });

  it('decides every resource the way the background service does', async () => {
    const account = (
      capabilities: string[],
    ): NonNullable<ResourceContextAccount['entry']> => ({
      capabilities,
      personalOrganizationId: ORG_P,
      organizations: [{ id: ORG_A }],
      accountId: 'acct-1',
    });
    const accounts: Record<string, ResourceContextAccount> = {
      older: { status: 'ok', entry: account([]) },
      current: { status: 'ok', entry: account(['resource-context-v1']) },
      'signed-out': { status: 'ok', entry: null },
      unreadable: { status: 'unavailable', entry: null },
    };
    const organization = (id: string): unknown => ({
      type: 'organization',
      id,
      name: null,
    });
    const owners: Record<string, unknown> = {
      own: { type: 'user', id: 'local', name: null },
      organization: organization(ORG_A),
      personal: organization(ORG_P),
      left: organization(ORG_B),
      system: { type: 'system' },
      unknown: undefined,
    };
    const provenances = {
      'made-here': undefined,
      'from-personal': receipt(PERSONAL),
      'from-organization': receipt(ORG),
      'from-other': receipt(OTHER),
      'from-damaged': standIn<InstallReceipt>({ family: 'collections' }),
    };
    const invocations: Record<
      string,
      Omit<ResourceContextInput['invocation'], 'context'>
    > = {
      now: { mode: 'foreground' },
      later: { mode: 'background' },
      'later-in-organization': {
        mode: 'background',
        executionContext: serializeWorkspaceContext(ORG),
      },
      'later-in-nonsense': {
        mode: 'background',
        executionContext: 'nonsense',
      },
      'later-bound': { mode: 'background', boundBindingId: 'b1' },
    };
    const expected: Record<string, string> = {
      'current own made-here now Personal': 'allow',
      'current organization from-organization later-in-organization Personal':
        'allow',
      'current organization from-organization now Personal': 'context-mismatch',
      'current organization made-here later Organization': 'context-mismatch',
      'current left made-here now Organization': 'access-removed',
      'unreadable organization made-here now Organization': 'access-removed',
      'signed-out organization made-here later-in-organization Organization':
        'access-removed',
      'current organization from-organization later-in-organization Organization changed':
        'access-removed',
      'current own from-damaged now Personal': 'unknown-provenance',
      'current own made-here later-bound Personal': 'unsupported-target',
    };
    const decided: Record<string, string> = {};
    for (const [status, accountNow] of Object.entries(accounts))
      for (const [who, owner] of Object.entries(owners))
        for (const [source, provenance] of Object.entries(provenances))
          for (const [mode, invocation] of Object.entries(invocations))
            for (const [where, selected] of [
              ['Personal', PERSONAL],
              ['Organization', ORG],
            ] as const)
              for (const changed of [false, true]) {
                mockAccount = accountNow;
                mockSelected = selected;
                const input: ResourceContextInput = {
                  resource: {
                    owner,
                    ...(provenance && { provenance }),
                    subject: { kind: 'plugin', name: ' Team\u0007kit ' },
                  },
                  invocation: { ...invocation, context: mockSelected },
                };
                mockEpochs = changed ? [1, 2] : [1, 1];
                const app = await decide(input);
                const service = decideAccountResourceContext(
                  resourceContextPolicy,
                  input,
                  mockAccount,
                  mockSelected,
                  changed,
                );
                expect({ input, changed, decision: service }).toEqual({
                  input,
                  changed,
                  decision: app,
                });
                const row = [status, who, source, mode, where];
                decided[[...row, ...(changed ? ['changed'] : [])].join(' ')] =
                  app.allow ? 'allow' : app.reason;
              }
    expect(decided).toMatchObject(expected);
  });

  const desktop = { interfaceKind: 'desktop', authorityId: 'local-desktop' };
  const window = {
    ...desktop,
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
  };
  const mainWindow = {
    ...desktop,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:main-1',
  };
  const advisor = {
    ...desktop,
    principalId: 'local-desktop-renderer:app-advisor',
    clientInstanceId: 'renderer-relay:advisor-1',
  };
  const ctx = (caller: object, over: object = {}): never =>
    standIn({ caller, signal: new AbortController().signal, ...over });
  const entryId = `collection:${ID}`;
  let keys = 0;
  const newKey = (): string => String((keys += 1)).padStart(32, 'a');
  const get = async (caller: object = window): Promise<unknown> =>
    route.withDaemonCollectionEntryGet(mockInProcess)(
      { kind: 'collection', read: 'entry', entryId },
      ctx(caller),
    );
  const upsert = async (caller: object = window): Promise<unknown> =>
    route.withDaemonCollectionEntryUpsert(mockInProcess)(
      standIn({
        kind: 'collection',
        entryId: null,
        expectedRevision: null,
        name: 'Kit',
        description: '',
        members: { skills: [], plugins: [], mcpServers: [] },
        sharedRevision: null,
        _meta: { idempotencyKey: newKey() },
      }),
      ctx(caller),
    );
  const remove = async (
    caller: object = window,
    idempotencyKey = newKey(),
  ): Promise<unknown> =>
    route.withDaemonCollectionEntryDelete(mockInProcess)(
      standIn<never>({
        kind: 'collection',
        entryId,
        expectedRevision: 'rev-1',
        _meta: { idempotencyKey },
      }),
      ctx(caller),
    );
  const refusal = (code: string, message: string, effects?: string[]): Error =>
    new Error([code, message, ...(effects ?? [])].join(': '));
  const duplicate = (failClosed?: boolean): Promise<unknown> =>
    route.duplicateCollectionOnDaemon(ID, mockInProcess, refusal, {
      failClosed,
    });
  const update = (): Promise<unknown> =>
    route.applyCollectionSharedUpdateOnDaemon(
      { collectionId: ID, expectedRevision: 'rev-1' },
      mockInProcess,
      refusal,
      { failClosed: true },
    );
  const packageRef = { version: 1, digest: `pp:v1:${'a'.repeat(43)}` } as const;
  const install = async (
    target: object = { create: { name: 'Kit', description: '' } },
    idempotencyKey = newKey(),
    over: object = {},
  ): Promise<unknown> =>
    route.withDaemonCollectionEntryImport(mockInProcess)(
      standIn<never>({
        kind: 'collection',
        mode: 'install',
        remoteId: 'remote-1',
        fromPublicShare: false,
        expectedContentHash: 'a'.repeat(64),
        package: packageRef,
        target,
        _meta: { idempotencyKey },
      }),
      ctx(window, over),
    );

  const outages: Record<string, () => void> = {
    'was given up on': () => {
      mockLatched = true;
    },
    'cannot be set up': () => {
      mockContext = (): Promise<object> => Promise.reject(new Error('no host'));
    },
    'cannot be reached': () => {
      mockDial = (): Promise<object> =>
        Promise.reject(markUnreachable(new Error('dial'), 'connect_timeout'));
    },
    'uses another data folder': () => {
      mockSameRoot = false;
    },
    'no longer knows the app': () => {
      mockAnswer = fail('not_found', DAEMON_LEASE_REQUIRED_MESSAGE);
    },
  };
  it.each(Object.entries(outages))(
    'asks a window to try again, and changes nothing itself, when the service %s',
    async (what, breakIt) => {
      breakIt();
      const payload = (kind: string): object => ({
        kind: 'unavailable',
        message: "The app's background service isn't available. Try again.",
        retry: { kind },
      });
      const failed = (error: unknown): unknown => error;
      for (const caller of [window, mainWindow])
        for (const [op, run, retry] of [
          ['get', get, 'same_request'],
          ['upsert', upsert, 'same_idempotency_key'],
          ['delete', remove, 'same_idempotency_key'],
        ] as const) {
          const error = await run(caller).catch(failed);
          expect(error).toMatchObject({ payload: payload(retry) });
          expect(
            translate(
              standIn(
                Object.assign({}, definitions[`core.catalog.entry.${op}`]),
              ),
              error,
            ).payload,
          ).toEqual(payload(retry));
        }
      expect(await duplicate(true).catch(failed)).toMatchObject({
        payload: payload('never'),
      });
      expect(mockInProcess).not.toHaveBeenCalled();
      expect(mockNoteDelete).not.toHaveBeenCalled();
      if (what === 'no longer knows the app')
        await expect(get(advisor)).rejects.toMatchObject({
          payload: {
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
          },
        });
      else {
        expect(await get(advisor)).toEqual(ranInApp);
        expect(await duplicate()).toEqual(ranInApp);
      }
    },
  );

  it('passes on what the service answers, and does the work itself only when the service cannot', async () => {
    for (const run of [get, upsert, remove])
      expect(await run()).toEqual({ served: true });
    expect(mockNoteWrite).toHaveBeenCalled();
    expect(mockInProcess).not.toHaveBeenCalled();
    mockAnswer = fail('capability_unavailable');
    for (const run of [get, upsert, remove, duplicate])
      expect(await run()).toEqual(ranInApp);
    mockAdvertised = false;
    expect(await upsert()).toEqual(ranInApp);
  });

  it('reports a refusal as unreadable, notes a policy one, and never deletes past it', async () => {
    const code = 'core.catalog.entryUnreadable';
    mockAnswer = fail(
      'permission_denied',
      'Resource unavailable (context-mismatch)',
      { code },
    );
    await expect(remove()).rejects.toMatchObject({ payload: { code } });
    mockAnswer = fail(
      'failed_precondition',
      'Resource unavailable (receipt-unreadable)',
      { code },
    );
    await expect(remove()).rejects.toMatchObject({ payload: { code } });
    expect(mockDiagnostic.mock.calls).toMatchObject([
      [{ kind: 'resource_context_denied', reason: 'context-mismatch' }],
    ]);
    expect(mockInProcess).not.toHaveBeenCalled();
  });

  it.each([
    [
      'reply is lost',
      (): Promise<never> =>
        Promise.reject(markUnreachable(new Error('gone'), 'connect_timeout')),
    ],
    [
      'connection expires',
      (): Promise<never> => fail('not_found', 'The client lease expired.')(),
    ],
  ])(
    'says a change may have happened when its %s, and a retry of the delete settles it',
    async (_case, lose) => {
      const key = newKey();
      const source = { shareId: 'share-1' };
      mockReadSource.mockResolvedValueOnce(source);
      mockAnswer = lose;
      const message: unknown = expect.stringContaining(
        'stopped before it answered',
      );
      await expect(remove(window, key)).rejects.toMatchObject({
        message,
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      await expect(duplicate(true)).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      expect(mockInProcess).not.toHaveBeenCalled();
      expect(mockNoteDelete).toHaveBeenLastCalledWith(ID, undefined);
      mockAnswer = fail('capability_unavailable');
      expect(await remove(window, key)).toEqual(ranInApp);
      expect(mockNoteDelete).toHaveBeenLastCalledWith(ID, source);
    },
  );

  it('cancels an install before it is sent, and calls it unknown after', async () => {
    const sends = jest.fn();
    mockAnswer = (_op, _params, options): Promise<unknown> => {
      sends();
      options?.markDispatched?.();
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () =>
          fail('cancelled')().catch(reject),
        );
      });
    };
    const dial = mockDial;
    const markDispatched = jest.fn();
    const cancel = async (): Promise<unknown> => {
      const controller = new AbortController();
      const pending = install(undefined, undefined, {
        signal: controller.signal,
        markDispatched,
      }).catch((error: unknown) => error);
      await settled();
      controller.abort();
      return pending;
    };
    mockDial = (): Promise<object> => new Promise(() => undefined);
    expect(await cancel()).toMatchObject({ payload: { kind: 'cancelled' } });
    expect(sends).not.toHaveBeenCalled();
    expect(markDispatched).not.toHaveBeenCalled();
    mockDial = dial;
    expect(await cancel()).toMatchObject({
      payload: {
        kind: 'unavailable',
        message: 'The outcome is unknown.',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(markDispatched).toHaveBeenCalledTimes(1);
    expect(mockInProcess).not.toHaveBeenCalled();
    await settled();
    expect(mockRefreshInventory).toHaveBeenCalledWith(
      'core.catalog.entry.import',
    );
  });

  const source = {
    remoteId: 'remote-1',
    fetchedAt: NOW,
    fromPublicShare: false,
    contentHash: 'a'.repeat(64),
  };
  const collection = {
    id: ID,
    revision: 'rev-1',
    name: 'Org Kit',
    description: '',
    skills: [],
    plugins: [],
    mcpServers: [],
    createdAt: NOW,
    updatedAt: NOW,
    sharedSource: source,
  };

  it('offers the new slash commands after an update that changed anything', async () => {
    mockAnswer = (): Promise<unknown> => Promise.resolve({ collection });
    await update();
    await settled();
    expect(mockRefreshInventory).toHaveBeenCalledTimes(1);
    mockAnswer = fail('failed_precondition', 'Plugin failed', {
      code: 'core.catalog.collection.sharedUpdate.executionFailed',
      details: {
        updateCode: 'execution_failed',
        partialResourceEffects: ['Custom skill "new-slash"'],
      },
    });
    await expect(update()).rejects.toThrow('Custom skill "new-slash"');
    await settled();
    expect(mockRefreshInventory).toHaveBeenCalledTimes(2);
    mockAnswer = fail('capability_unavailable');
    expect(await update()).toEqual(ranInApp);
    await settled();
    expect(mockRefreshInventory).toHaveBeenCalledTimes(2);
  });

  it('records an install for the service only in the organization now selected', async () => {
    mockEnforced = true;
    const binding = {
      accountId: 'acct-1',
      localId: ID,
      remoteId: 'remote-1',
      hash: 'a'.repeat(64),
      ownerContext: ORG,
      shareScope: 'organization',
      fromPublicShare: false,
    };
    const responses: unknown[] = [];
    let emit: ((frame: object) => void) | undefined;
    const peer = client(() =>
      Promise.resolve({
        onFrame: (receive: (frame: object) => void): void => {
          emit = receive;
        },
        close: jest.fn(),
      }),
    );
    mockDial = (): Promise<object> => Promise.resolve({ client: peer });
    mockAnswer = (op, params): Promise<unknown> => {
      if (op === 'core.catalog.collection.receipt.respond') {
        responses.push(params);
        return Promise.resolve({});
      }
      for (const context of [PERSONAL, ORG])
        emit?.({
          kind: 'item',
          item: {
            requestId: context.kind,
            revision: REVISION,
            deadlineAtMs: Date.now() + 15000,
            binding: { ...binding, context },
          },
        });
      return Promise.resolve({ collection: { id: ID } });
    };
    await update();
    await settled();
    expect(responses).toMatchObject([
      { requestId: 'personal', revision: REVISION, ok: false },
      { requestId: 'organization', revision: REVISION, ok: true },
    ]);
    expect(mockRecordInstall.mock.calls).toEqual([
      [
        'collections',
        {
          id: 'remote-1',
          owner: { type: 'organization', id: ORG_A, name: null },
          contentHash: binding.hash,
          shareScope: 'organization',
        },
        [ID],
        undefined,
        undefined,
        expect.any(Function),
        { revision: REVISION, localId: ID, accountId: 'acct-1' },
      ],
    ]);
  });

  it('installs a shared skill only through a service that can record it', async () => {
    const request = {
      remoteId: 'remote-1',
      skillName: 'demo',
      primaryRootName: 'demo',
      packageRef,
    };
    const asked: unknown[] = [];
    const peer = client((op) => {
      asked.push(op);
      return Promise.resolve({ onFrame: jest.fn(), close: jest.fn() });
    });
    mockDial = (): Promise<object> => Promise.resolve({ client: peer });
    mockAnswer = (op, params): Promise<never> => {
      asked.push(op, params);
      return fail('capability_unavailable')();
    };
    await expect(
      route.installSkillPackageInDaemon(request),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    mockAdvertised = false;
    await expect(
      route.installSkillPackageInDaemon(request),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(asked).toEqual([
      'core.catalog.collection.receipt.requests',
      'core.catalog.skill.package.install',
      request,
    ]);
  });

  it('sends every install to the service and follows the shared Collection once, only while it is still the one installed', async () => {
    const sends: string[] = [];
    mockAnswer = (op): Promise<unknown> => {
      sends.push(op);
      return Promise.resolve(
        op === 'core.catalog.entry.import'
          ? { mode: 'install', entry: { entryId, sharedSource: source } }
          : { collection },
      );
    };
    const existing = { entryId, expectedRevision: 'rev-1' };
    const installPackage = (): Promise<unknown> =>
      route.installCollectionPackageOnDaemon(
        {
          collectionId: 'remote-1',
          createCollection: {
            name: 'Org Kit',
            description: '',
            sharedSource: {
              remoteId: 'remote-1',
              fetchedAt: NOW,
              fromPublicShare: false,
            },
          },
          packageRef,
          fromPublicShare: false,
        },
        mockInProcess,
        { failClosed: true },
      );
    for (mockEnforced of [true, false]) {
      sends.length = 0;
      for (const run of [
        installPackage,
        update,
        install,
        (): Promise<unknown> => install(existing),
      ])
        await run();
      expect(sends).toEqual([
        'core.catalog.collection.package.install',
        'core.catalog.collection.sharedUpdate.apply',
        'core.catalog.entry.import',
        'core.catalog.entry.import',
      ]);
    }
    expect(mockSubscribe).not.toHaveBeenCalled();
    mockReadSource.mockResolvedValue({
      ...source,
      contentHash: 'b'.repeat(64),
    });
    await install();
    expect(mockSubscribe).not.toHaveBeenCalled();
    mockReadSource.mockResolvedValue(source);
    await installPackage();
    await update();
    const key = newKey();
    await install(undefined, key);
    await install(undefined, key);
    expect(mockSubscribe.mock.calls).toEqual(
      Array(3).fill([
        {
          kind: 'collection',
          remoteId: 'remote-1',
          sourceKind: 'shared',
          contentHash: 'a'.repeat(64),
          localId: ID,
        },
      ]),
    );
    expect(mockInProcess).not.toHaveBeenCalled();
    expect(mockRecordInstall).not.toHaveBeenCalled();
    expect(mockGetShared).not.toHaveBeenCalled();
  });

  it('keeps an install record through a crash only once the install was published', async () => {
    const { createResourceInstallReceiptsStore, settleCollectionReceipt } =
      await import('../../lib/resource-install-receipts');
    const root = await newRoot();
    const store = createResourceInstallReceiptsStore('acct-1', root);

    const primary = 'custom:app/primary';
    const dependency = 'custom:app/dep';
    const skills = receipt(ORG, {
      family: 'skills',
      localResourceIds: [primary, dependency],
      localContentHashes: {
        [primary]: 'a'.repeat(64),
        [dependency]: 'b'.repeat(64),
      },
      localResourceRoles: { [primary]: 'primary', [dependency]: 'dependency' },
    });
    const reserveSkills = (): Promise<void> =>
      store.record(skills, undefined, { revision: REVISION, skills: true });
    await reserveSkills();
    expect(await store.findLocal('skills', dependency)).toBeUndefined();
    await settleCollectionReceipt(undefined, root);
    expect(await store.find('skills', 'remote-1')).toBeUndefined();
    await reserveSkills();
    await settleCollectionReceipt(REVISION, root, 'publish', () =>
      Promise.resolve(),
    );
    expect(await store.findLocal('skills', dependency)).toMatchObject({
      receipt: skills,
    });
    await expect(store.record(skills)).rejects.toThrow('awaiting publication');
    await settleCollectionReceipt(undefined, root);
    await store.record(skills);
    expect(await store.findLocal('skills', primary)).toMatchObject({
      receipt: skills,
    });

    const old = receipt(ORG, {
      hash: 'b'.repeat(64),
      localResourceIds: ['other'],
    });
    await store.record(old);
    const reserve = (): Promise<void> =>
      store.record(receipt(ORG), undefined, {
        revision: REVISION,
        localId: ID,
      });
    await reserve();
    expect(await store.findLocal('collections', ID)).toBeUndefined();
    await settleCollectionReceipt(REVISION, root);
    expect(await store.find('collections', 'remote-1')).toEqual(old);
    await reserve();
    const published = join(root, 'collections', `collection-${ID}.json`);
    await put(published, {
      version: 2,
      collection: { id: ID, revision: REVISION },
    });
    const restarted = createResourceInstallReceiptsStore('acct-1', root);
    expect(await restarted.findLocal('collections', ID)).toMatchObject({
      accountId: 'acct-1',
      receipt: receipt(ORG, { localResourceIds: ['other', ID] }),
    });
    await settleCollectionReceipt(undefined, root);
    await settleCollectionReceipt(REVISION, root);
    await rm(published);
    expect(await restarted.findLocal('collections', ID)).toMatchObject({
      receipt: { hash: 'a'.repeat(64) },
    });
  });
});
