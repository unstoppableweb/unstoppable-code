import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type * as WorkspacePersistence from '../../lib/workspace-persistence';
import { getDataDir } from '../../lib/paths';

jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { isEnabled: () => boolean } => ({
    isEnabled: (): boolean => true,
  }),
}));

type SkillsResult = { success: boolean; data?: unknown[]; error?: string };
const anyString: unknown = expect.any(String);
const containing = (reason: string): unknown => expect.stringContaining(reason);
const loadSkillsMock = jest.fn<SkillsResult, []>();
jest.mock('../../skills/skill-service', () => ({
  loadSkills: (): SkillsResult => loadSkillsMock(),
}));

import {
  decideResourceContext,
  normalizeResourceContextSubjectName,
  type InstallReceipt,
  type ResourceContextDecision,
  type ResourceContextInput,
} from '@canopy/execution-engine/lib/resource-context-policy';
import { createBackgroundCapabilityResolver } from '../background-capability-context';
import { authorizeBackgroundExecution } from '../background-execution-context';
import {
  retryTransientAuthorization,
  WATCHER_AUTHORIZATION_RETRY_DELAYS_MS,
} from '../background-authorization-retry';
import type { HookInputMap, HookOverrides } from '@canopy/desktop-shared/hooks';
import type * as WorkspaceContextServiceModule from '../../lib/workspace-context-service';
import { isStoredHookAction } from '../../lib/workspace-persistence';
import { captureDesktopHookExecutionContext } from '../../lib/workspace-script-hook-settings';
import { captureDaemonHookExecutionContext } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { hooksChange } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-change';
import type {
  W5ManifestEdit,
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
import { createWorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import {
  isChatTabPluginSelections,
  normalizeHookInputMap as desktopNormalizeHookInputMap,
  normalizePluginSelections,
} from '@canopy/desktop-shared/node/lib/canopy-json';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
import { createStoredAgentAccess } from '@canopy/core-runtime/node/agent/sharing';
import { OperationService } from '@canopy/core-runtime/node/operations';
import { OperationLedger } from '@canopy/core-runtime/node/operations/ledger';
import {
  createCoreWorkspaceContextModule,
  workspaceContextStoreOf,
  type DaemonWorkspaceContextStore,
} from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  createDaemonResourceContextGuard,
  decideAccountResourceContext,
  type DaemonResourceContextGuardOptions,
  type ResourceContextAccount,
} from '@canopy/core-runtime/node/workspace/resource-context-guard';
import { createResourceContextTargetResolver } from '@canopy/core-runtime/node/workspace/resource-context-target';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import {
  CATALOG_COLLECTION_STORE_GRANT,
  CATALOG_GRANTS,
  CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_PACKAGE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreAgentDefinition,
  type CoreAgentSharingDetail,
  type CoreWorkspaceContextSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  serializeWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { createDaemonCollectionStore } from '../../../../../core-daemon/src/catalog-collections';
import { createDaemonCatalogCollectionEntries } from '../../../../../core-daemon/src/catalog-collection-entries';
import type * as EntryRouteModule from '../../canopy-runtime/daemon-collection-entry-route';
import { createDataRootInvocableInventoryRuntime } from '@canopy/core-runtime/node/catalog/invocable-inventory-data-root';
import { installedItemKey } from '@canopy/protocol/installed-items';
import { registerPluginCatalogReuseSuite } from '../../plugins/__tests__/plugin-catalog-reuse-suite';
import { registerPluginIpcWriteOutageSuite } from '../../plugins/__tests__/plugin-ipc-write-outage-suite';
import { registerDaemonGitRouteRefusalSuite } from '../../canopy-runtime/__tests__/daemon-git-route-refusal-suite';

const grant = (): Promise<ResourceContextDecision> =>
  Promise.resolve({ allow: true });

function writeData(name: string, content: string): void {
  fs.mkdirSync(getDataDir(), { recursive: true });
  fs.writeFileSync(path.join(getDataDir(), name), content);
}

const pluginSelected = {
  selections: {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [{ marketplaceId: 'market', pluginName: 'plugin' }],
  },
};
const skillSelected = {
  selections: {
    collectionIds: [],
    skillRefs: [{ sourceId: 'local', skillName: 'notes' }],
    pluginRefs: [],
  },
};

const notReady: ResourceContextDecision = {
  allow: false,
  reason: 'unknown-provenance',
  transient: true,
};

beforeAll(async () => {
  await import('../../plugins/plugin-service');
}, 60_000);

beforeEach(() => {
  for (const name of [
    'plugins-cache.json',
    'plugin-cache-index.json',
    'agent-models.json',
  ])
    fs.rmSync(path.join(getDataDir(), name), { force: true });
  loadSkillsMock.mockReset();
  loadSkillsMock.mockReturnValue({ success: true, data: [] });
});

registerPluginIpcWriteOutageSuite();
registerPluginCatalogReuseSuite();
registerDaemonGitRouteRefusalSuite();

describe('a watcher authorization inventory that is not ready (CAN-6900)', () => {
  it.each([
    { version: 2, marketplaces: [null, { id: 'market', plugins: 'wrong' }] },
    { version: 3, marketplaces: [] },
  ])(
    'a damaged or newer catalog cannot grant a missing plugin (v$version)',
    async (catalog) => {
      writeData(
        'plugins-cache.json',
        JSON.stringify({ ...catalog, lastRefreshed: '2026-11-18T00:00:00Z' }),
      );
      await expect(
        createBackgroundCapabilityResolver(grant)(pluginSelected),
      ).resolves.toEqual({
        allow: false,
        reason: 'missing-dependency',
        subject: { kind: 'plugin', name: anyString },
      });
    },
  );

  it('a skill inventory that failed to load is retried', async () => {
    loadSkillsMock.mockReturnValue({ success: false, error: 'busy' });
    await expect(
      createBackgroundCapabilityResolver(grant)(skillSelected),
    ).resolves.toEqual(notReady);
  });

  it('an Agent core-daemon cannot read yet is retried, and its answer, never agent-models.json, decides (CAN-9909)', async () => {
    const routeModule =
      await import('../../canopy-runtime/daemon-agent-definitions-route');
    const get = jest.fn((): Promise<{ agent: object | null }> =>
      Promise.reject(new Error('The Agent service is unavailable.')),
    );
    routeModule.setDaemonAgentDefinitionsRouteForTests({
      get,
      subscribeEvents: () => (): void => undefined,
      close: (): void => undefined,
    } as unknown as Parameters<
      typeof routeModule.setDaemonAgentDefinitionsRouteForTests
    >[0]);
    try {
      await expect(
        createBackgroundCapabilityResolver(grant)({ model: 'agent_model_a' }),
      ).resolves.toEqual(notReady);
      expect(get).toHaveBeenCalledWith({
        id: 'agent_model_a',
        resourceContextEnabled: false,
      });

      writeData('agent-models.json', '{"version":1,"agents":[');
      get.mockResolvedValueOnce({ agent: null });
      await expect(
        createBackgroundCapabilityResolver(grant)({ model: 'agent_model_a' }),
      ).resolves.toEqual({ allow: false, reason: 'missing-dependency' });

      get.mockResolvedValueOnce({
        agent: {
          id: 'agent_model_a',
          name: 'A',
          baseModel: 'default',
          instructions: '',
          pluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
          createdAt: '2026-12-19T00:00:00.000Z',
          updatedAt: '2026-12-19T00:00:00.000Z',
        },
      });
      await expect(
        createBackgroundCapabilityResolver(grant)({ model: 'agent_model_a' }),
      ).resolves.toEqual({ allow: true });
    } finally {
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
    }
  });

  it('an agent models file core-daemon cannot read is retried, never read as a missing Agent (CAN-9909)', async () => {
    const routeModule =
      await import('../../canopy-runtime/daemon-agent-definitions-route');
    const { createAgentDefinitionsStore } =
      await import('@canopy/core-runtime/node/agent/definitions');
    const daemonStore = createAgentDefinitionsStore({ dataRoot: getDataDir() });
    routeModule.setDaemonAgentDefinitionsRouteForTests({
      get: async (params: {
        id: string;
        resourceContextEnabled?: boolean;
      }) => ({
        agent: await daemonStore.get(params.id, params),
      }),
      subscribeEvents: () => (): void => undefined,
      close: (): void => undefined,
    } as unknown as Parameters<
      typeof routeModule.setDaemonAgentDefinitionsRouteForTests
    >[0]);
    try {
      writeData('agent-models.json', '{"version":1,"agents":[');
      await expect(
        createBackgroundCapabilityResolver(grant)({ model: 'agent_model_a' }),
      ).resolves.toEqual(notReady);
      writeData('agent-models.json', '{"version":1,"agents":[]}');
      await expect(
        createBackgroundCapabilityResolver(grant)({ model: 'agent_model_a' }),
      ).resolves.toEqual({ allow: false, reason: 'missing-dependency' });
    } finally {
      routeModule.setDaemonAgentDefinitionsRouteForTests(undefined);
    }
  });

  it('reaches the watcher as a transient refusal, not a final unknown provenance', async () => {
    const decision = await authorizeBackgroundExecution(
      undefined,
      [
        {
          owner: undefined,
          requiresHostAuthorization: true,
          capabilities: { model: 'agent_model_a' },
        },
      ],
      { scope: 'global' },
    );
    expect(decision).toEqual(notReady);
  });
});

describe('a watcher authorization inventory that will not clear by itself (CAN-6900)', () => {
  it('does not retry a missing dependency', async () => {
    const decide = jest.fn((): Promise<ResourceContextDecision> =>
      Promise.resolve({ allow: false, reason: 'missing-dependency' }),
    );
    const sleep = jest.fn((): Promise<void> => Promise.resolve());
    await expect(retryTransientAuthorization(decide, sleep)).resolves.toEqual({
      allow: false,
      reason: 'missing-dependency',
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('bounded retries for a watcher authorization (CAN-6900)', () => {
  it('asks again with backoff and takes the answer once the inventory is ready', async () => {
    const answers: ResourceContextDecision[] = [
      notReady,
      notReady,
      { allow: true },
    ];
    const sleeps: number[] = [];
    await expect(
      retryTransientAuthorization(
        () => Promise.resolve(answers.shift() ?? notReady),
        (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      ),
    ).resolves.toEqual({ allow: true });
    expect(sleeps).toEqual(WATCHER_AUTHORIZATION_RETRY_DELAYS_MS.slice(0, 2));
  });

  it('reports the refusal once the budget is spent', async () => {
    const decide = jest.fn(() => Promise.resolve(notReady));
    await expect(
      retryTransientAuthorization(decide, () => Promise.resolve()),
    ).resolves.toEqual(notReady);
    expect(decide).toHaveBeenCalledTimes(
      WATCHER_AUTHORIZATION_RETRY_DELAYS_MS.length + 1,
    );
  });
});

describe("an organization's shared connection (CAN-6246)", () => {
  const inContext =
    (
      context:
        | { kind: 'personal' }
        | { kind: 'organization'; organizationId: string },
    ) =>
    (resource: { owner: unknown }): Promise<ResourceContextDecision> =>
      Promise.resolve(
        decideResourceContext({
          resource,
          invocation: { mode: 'background', context },
        }),
      );
  const sharedConnection = {
    selections: {
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [
        {
          serverId: 'context7',
          configId: 'org-config',
          owner: { type: 'organization' as const, organizationId: 'org-a' },
        },
      ],
    },
  };

  it('is authorized in its organization without a device or account row', async () => {
    await expect(
      createBackgroundCapabilityResolver(
        inContext({ kind: 'organization', organizationId: 'org-a' }),
      )(sharedConnection),
    ).resolves.toEqual({ allow: true });
  });

  it('is refused in another organization or Personal', async () => {
    for (const context of [
      { kind: 'organization' as const, organizationId: 'org-b' },
      { kind: 'personal' as const },
    ])
      await expect(
        createBackgroundCapabilityResolver(inContext(context))(
          sharedConnection,
        ),
      ).resolves.toEqual({ allow: false, reason: 'context-mismatch' });
  });
});

describe('hook contexts bound by a daemon save (CAN-4413)', () => {
  let readWorkspaceConfigDetailed: jest.SpyInstance;
  beforeEach(() => {
    readWorkspaceConfigDetailed = jest.spyOn(
      jest.requireActual<typeof WorkspacePersistence>(
        '../../lib/workspace-persistence',
      ),
      'readWorkspaceConfigDetailed',
    );
  });
  afterEach(() => {
    readWorkspaceConfigDetailed.mockRestore();
  });

  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const ORG_B = '22222222-2222-4222-8222-222222222222';

  const BUNDLED = [{ owner: { type: 'system' as const } }];

  function ownedBy(organizationId: string): unknown {
    return {
      authority: 'ok',
      ownerMalformed: false,
      memoryMalformed: false,
      config: {
        type: 'multi-repo',
        repos: [],
        owner: { type: 'organization', organizationId },
      },
    };
  }

  describe('a bound hook context is authorized again at launch (CAN-4413)', () => {
    beforeEach(() => {
      readWorkspaceConfigDetailed.mockReset();
      readWorkspaceConfigDetailed.mockResolvedValue(ownedBy(ORG_A));
    });

    it('authorizes a saved hook against the project owner at launch', async () => {
      const authorize = (context: string): Promise<ResourceContextDecision> =>
        authorizeBackgroundExecution(context, BUNDLED, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        });
      for (const [context, reason] of [
        [`org:${ORG_B}`, 'context-mismatch'],
        ['personal', 'context-mismatch'],
        ['organization:not-a-uuid', 'unsupported-target'],
      ] as const)
        await expect(authorize(context)).resolves.toEqual({
          allow: false,
          reason,
        });
      const decision = await authorize(`org:${ORG_A}`);
      for (const reason of ['context-mismatch', 'unsupported-target'])
        expect(decision).not.toEqual({ allow: false, reason });
    });
  });

  describe('one hook binding, two hosts (CAN-9242)', () => {
    const CONTEXT = `org:${ORG_A}`;

    const normalizeHookInputMap = (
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
        ) {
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
        normalizeHookInputMap,
        captureHookExecutionContext: capture,
      }).updateHooks({ workspaceId: 'ws', source: 'desktop', ...request });
      return edits;
    }

    let workspaceContextService: jest.SpyInstance;
    beforeEach(() => {
      workspaceContextService = jest
        .spyOn(
          jest.requireActual<typeof WorkspaceContextServiceModule>(
            '../../lib/workspace-context-service',
          ),
          'getWorkspaceContextService',
        )
        .mockReturnValue({
          initialize: () => Promise.resolve(),
          whenIdle: () => Promise.resolve(),
          getState: () => ({
            context: { kind: 'organization', organizationId: ORG_A },
          }),
        } as unknown as WorkspaceContextServiceModule.WorkspaceContextService);
    });
    afterEach(() => {
      workspaceContextService.mockRestore();
    });

    const enabled: HookOverrides = {
      worktree_created: [
        {
          type: 'pipeline',
          source: 'local',
          id: 'kept',
          executionContext: 'personal',
        },
        { type: 'chat', prompt: ' same prompt ', executionContext: 'personal' },
      ],
    };
    const next = (): HookInputMap => ({
      worktree_created: [
        { type: 'pipeline', source: 'local', id: 'kept' },
        { type: 'pipeline', source: 'project', id: 'kept' },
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
    const bound: HookOverrides = {
      worktree_created: [
        {
          type: 'pipeline',
          source: 'local',
          id: 'kept',
          executionContext: 'personal',
        },
        {
          type: 'pipeline',
          source: 'project',
          id: 'kept',
          executionContext: CONTEXT,
        },
        { type: 'chat', prompt: 'same prompt', executionContext: 'personal' },
        { type: 'chat', prompt: 'new prompt', executionContext: CONTEXT },
        { type: 'command', command: 'echo' },
      ],
      pull_request_opened: null,
    };

    it('binds hooks and refuses unstorable actions on both hosts', async () => {
      const replaceView: W5WorkspaceManifestView = {
        type: 'single-repo',
        repos: [],
        hooks: enabled,
      };
      const repo = { id: 'a', name: 'a', repoPath: '/a', hooks: enabled };
      const reposView: W5WorkspaceManifestView = {
        type: 'multi-repo',
        repos: [repo],
      };
      const changes = [
        {
          view: replaceView,
          change: { kind: 'replace' as const, hooks: next() },
          stored: [{ hooks: bound }],
        },
        {
          view: reposView,
          change: {
            kind: 'repositories' as const,
            repos: [{ repoId: 'a', hooks: next() }],
          },
          stored: [{ repos: [{ ...repo, hooks: bound }] }],
        },
      ];
      const daemonGuard = createWorkspaceConfigNormalizer({
        normalizeHookInputMap: desktopNormalizeHookInputMap,
        normalizePluginSelections,
        isChatTabPluginSelections,
      }).isStoredHookAction;
      const unstorable = [
        { type: 'chat', prompt: '   ' },
        { type: 'chat', prompt: 'p', model: 7 },
      ];
      for (const [capture, guard, options] of [
        [captureDesktopHookExecutionContext, isStoredHookAction, {}],
        [
          captureDaemonHookExecutionContext,
          daemonGuard,
          { hostExecutionContext: CONTEXT },
        ],
      ] as const) {
        for (const { view, change, stored } of changes)
          await expect(
            save(capture, view, { change, ...options }),
          ).resolves.toEqual(stored);
        for (const action of unstorable)
          await expect(
            Promise.resolve().then(() =>
              hooksChange(
                {
                  kind: 'replace',
                  hooks: { worktree_created: [action as never] },
                },
                guard,
              ),
            ),
          ).rejects.toMatchObject({ reason: 'invalid-request' });
        expect(
          hooksChange({ kind: 'replace', hooks: next() as never }, guard),
        ).toEqual({ kind: 'replace', hooks: next() });
      }
    });

    it('R1 main keeps no hook binder or hook-map converter of its own', () => {
      const root = join(__dirname, '..', '..');
      const read = (file: string): string =>
        fs.readFileSync(join(root, file), 'utf8');
      const copies = fs
        .readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter(
          (file: string) =>
            /\.tsx?$/.test(file) &&
            !file.split(path.sep).includes('__tests__') &&
            /function\s+(bindHook\w*|bindEnabledHookContexts|hookMap|hooksChange)\b/.test(
              read(file),
            ),
        );
      expect(copies).toEqual([]);
    });
  });
});

const ORG_A = '6f1c2a3e-1111-4a2b-8c3d-000000000001';
const ORG_B = '6f1c2a3e-2222-4a2b-8c3d-000000000002';
const ORG_P = '6f1c2a3e-3333-4a2b-8c3d-000000000003';
const ORG: WorkspaceContext = { kind: 'organization', organizationId: ORG_A };
const policy = {
  classifyResourceOwner,
  decideResourceContext,
  normalizeResourceContextSubjectName,
};
const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const receipt = (
  ownerContext: WorkspaceContext,
  extra: Partial<InstallReceipt> = {},
): InstallReceipt => ({
  family: 'collections',
  remoteId: 'remote-1',
  shareScope: ownerContext.kind === 'personal' ? 'private' : 'organization',
  ownerContext,
  hash: 'h1',
  authorizedAt: '2026-12-13T10:00:00.000Z',
  localResourceIds: [ID],
  ...extra,
});
const entry = (
  capabilities: string[],
): NonNullable<ResourceContextAccount['entry']> => ({
  capabilities,
  personalOrganizationId: ORG_P,
  organizations: [{ id: ORG_A }],
  accountId: 'acct-1',
});

describe('CAN-9911 R1: main and daemon resource context policy parity', () => {
  const accounts: Record<string, ResourceContextAccount> = {
    legacy: { status: 'ok', entry: entry([]) },
    strict: { status: 'ok', entry: entry(['resource-context-v1']) },
    signedOut: { status: 'ok', entry: null },
    outage: { status: 'unavailable', entry: null },
  };
  const owners: Record<string, unknown> = {
    local: { type: 'user', id: 'local', name: null },
    member: { type: 'organization', id: ORG_A, name: null },
    personalOrg: { type: 'organization', id: ORG_P, name: null },
    departed: { type: 'organization', id: ORG_B, name: null },
    system: { type: 'system' },
    missing: undefined,
  };
  const provenances: Record<string, InstallReceipt | undefined> = {
    none: undefined,
    personal: receipt(PERSONAL_WORKSPACE_CONTEXT),
    member: receipt(ORG),
    departed: receipt({ kind: 'organization', organizationId: ORG_B }),
    unreadable: { family: 'collections' } as unknown as InstallReceipt,
  };
  const invocations: Record<
    string,
    Omit<ResourceContextInput['invocation'], 'context'>
  > = {
    foreground: { mode: 'foreground' },
    background: { mode: 'background' },
    backgroundOrg: {
      mode: 'background',
      executionContext: serializeWorkspaceContext(ORG),
    },
    backgroundBad: { mode: 'background', executionContext: 'nonsense' },
    backgroundBound: { mode: 'background', boundBindingId: 'b1' },
  };
  const selections: Record<string, WorkspaceContext> = {
    personal: PERSONAL_WORKSPACE_CONTEXT,
    org: ORG,
  };

  const mockRecord = jest.fn();
  let mockAccount: ResourceContextAccount;
  let mockSelected: WorkspaceContext;
  let mockEpochs: number[];
  let decide: (
    input: ResourceContextInput,
  ) => Promise<{ allow: boolean; reason?: string }>;

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../../local-only/hosted-features', () => ({
      organizationProjectsAvailable: (): boolean => true,
    }));
    jest.doMock('../../observability', () => ({
      getObservabilityService: (): object => ({
        recordSessionDiagnostic: mockRecord,
      }),
    }));
    jest.doMock('../../lib/canopy-cloud-account-store', () => ({
      readCanopyCloudAccountWithStatus: (): Promise<object> =>
        Promise.resolve(
          mockAccount.status === 'ok'
            ? { status: 'ok', entry: mockAccount.entry }
            : { status: 'unavailable', error: new Error('locked') },
        ),
    }));
    jest.doMock('../../lib/workspace-context-service', () => ({
      getWorkspaceContextService: (): object => ({
        initialize: (): Promise<void> => Promise.resolve(),
        whenIdle: (): Promise<void> => Promise.resolve(),
        accountEpoch: (): number => mockEpochs.shift() ?? 1,
        getState: (): object => ({ context: mockSelected }),
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      const policy = await import('../resource-context-policy-service');
      decide = (input): Promise<{ allow: boolean; reason?: string }> =>
        policy.getResourceContextPolicyService().decide(input);
    });
  });
  afterAll(() => {
    jest.resetModules();
  });

  it('checks membership and execution context decisions in main and the daemon', async () => {
    const pins: Record<string, string> = {
      'strict local none foreground personal false': 'allow',
      'strict departed none foreground org false': 'access-removed',
      'outage member none foreground org false': 'access-removed',
      'strict member member foreground personal false': 'context-mismatch',
      'strict member member backgroundOrg personal false': 'allow',
      'strict member none background org false': 'context-mismatch',
      'strict local none backgroundBound personal false': 'unsupported-target',
      'strict local unreadable foreground personal false': 'unknown-provenance',
      'signedOut member none backgroundOrg org false': 'access-removed',
      'strict member member backgroundOrg org true': 'access-removed',
    };
    const checked = new Set<string>();
    for (const [status, account] of Object.entries(accounts))
      for (const [who, owner] of Object.entries(owners))
        for (const [source, provenance] of Object.entries(provenances))
          for (const [mode, invocation] of Object.entries(invocations))
            for (const [scope, selected] of Object.entries(selections))
              for (const epochMoved of [false, true]) {
                const input: ResourceContextInput = {
                  resource: {
                    owner,
                    ...(provenance && { provenance }),
                    subject: { kind: 'plugin', name: ' Team\u0007kit ' },
                  },
                  invocation: { ...invocation, context: selected },
                };
                mockAccount = account;
                mockSelected = selected;
                mockEpochs = epochMoved ? [1, 2] : [1, 1];
                const main = await decide(input);
                const daemon = decideAccountResourceContext(
                  policy,
                  input,
                  account,
                  selected,
                  epochMoved,
                );
                const row = [status, who, source, mode, scope, epochMoved].join(
                  ' ',
                );
                expect({ row, daemon }).toEqual({ row, daemon: main });
                const verdict = main.allow ? 'allow' : main.reason;
                if (row in pins) {
                  expect({ row, verdict }).toEqual({ row, verdict: pins[row] });
                  checked.add(row);
                }
              }
    expect(checked).toEqual(new Set(Object.keys(pins)));
  });
});

describe('CAN-9911 R1: the daemon resource context guard', () => {
  const snapshot = (
    accountEpoch: number,
    context: WorkspaceContext = PERSONAL_WORKSPACE_CONTEXT,
    revision = 3,
  ): CoreWorkspaceContextSnapshot => ({
    context,
    revision,
    organizations: [],
    accountEpoch,
  });
  const guard = (
    over: Partial<DaemonResourceContextGuardOptions<InstallReceipt>> & {
      snapshots?: CoreWorkspaceContextSnapshot[];
      available?: boolean;
      synced?: string | null;
    } = {},
  ): ReturnType<typeof createDaemonResourceContextGuard> => {
    const snapshots = over.snapshots ?? [snapshot(1)];
    return createDaemonResourceContextGuard({
      policy,
      context: {
        get: () =>
          Promise.resolve(
            (snapshots.length > 1 ? snapshots.shift() : snapshots[0]) ??
              snapshot(1),
          ),
        organizationProjectsAvailable: () => over.available ?? true,
        accountId: () => ('synced' in over ? (over.synced ?? null) : 'acct-1'),
      },
      account:
        over.account ??
        (() =>
          Promise.resolve({
            status: 'ok',
            entry: entry(['resource-context-v1']),
          })),
      findReceipt: over.findReceipt ?? (() => Promise.resolve(undefined)),
      refresh: over.refresh ?? (() => Promise.resolve({ outcome: 'applied' })),
      ...(over.resolveTarget ? { resolveTarget: over.resolveTarget } : {}),
    });
  };
  const refused = (byPolicy: boolean, reason: string): object => ({
    name: 'ResourceContextRefusal',
    reason,
    policy: byPolicy,
  });

  it('checks Collection custody and epoch before reading receipts', async () => {
    const declined = { payload: { kind: 'capability_unavailable' } };
    const orgReceipt = { accountId: 'acct-1', receipt: receipt(ORG) };
    const findReceipt = jest.fn(() => Promise.resolve(orgReceipt));
    const org = snapshot(1, ORG);
    const check = (options: Parameters<typeof guard>[0]): Promise<void> =>
      guard(options).assertLocalCollectionManagement(ID);
    await expect(
      check({ snapshots: [snapshot(0)], findReceipt }),
    ).rejects.toMatchObject(declined);
    await expect(
      check({ available: false, snapshots: [org], findReceipt }),
    ).resolves.toBeUndefined();
    await expect(check({ synced: null, findReceipt })).rejects.toMatchObject(
      declined,
    );
    for (const custody of [null, 'acct-0']) {
      const account = (): Promise<ResourceContextAccount> =>
        Promise.resolve({
          status: 'ok',
          entry:
            custody === null
              ? null
              : { ...entry(['resource-context-v1']), accountId: custody },
        });
      await expect(
        check({ snapshots: [org], account, findReceipt }),
      ).rejects.toMatchObject(declined);
      await expect(
        check({ snapshots: [snapshot(1), snapshot(2)], account, findReceipt }),
      ).rejects.toMatchObject(refused(true, 'access-removed'));
    }
    expect(findReceipt).not.toHaveBeenCalled();
    await expect(
      check({ snapshots: [snapshot(1), snapshot(2)] }),
    ).rejects.toMatchObject(refused(true, 'access-removed'));
    await expect(
      check({
        snapshots: [org],
        account: () => Promise.resolve({ status: 'unavailable', entry: null }),
        findReceipt,
      }),
    ).rejects.toMatchObject(refused(false, 'access-removed'));
    await expect(
      check({
        synced: null,
        account: () => Promise.resolve({ status: 'ok', entry: null }),
      }),
    ).resolves.toBeUndefined();
    await expect(check({})).resolves.toBeUndefined();
    await expect(
      check({ snapshots: [org], findReceipt }),
    ).resolves.toBeUndefined();
  });
  it("establishes a same-account membership gain with the daemon's own refresh before a terminal membership denial", async () => {
    const stale = { ...entry(['resource-context-v1']), organizations: [] };
    const run = (
      outcome: string,
      gained: boolean,
      snapshots = [snapshot(1, ORG)],
      custody = 'acct-1',
    ): Promise<void> => {
      let refreshed = false;
      return guard({
        snapshots,
        account: () =>
          Promise.resolve({
            status: 'ok',
            entry:
              refreshed && gained
                ? { ...entry(['resource-context-v1']), accountId: custody }
                : stale,
          }),
        findReceipt: () =>
          Promise.resolve({ accountId: 'acct-1', receipt: receipt(ORG) }),
        refresh: () => {
          refreshed = true;
          return Promise.resolve({ outcome });
        },
      }).assertLocalCollectionManagement(ID);
    };
    const declined = { payload: { kind: 'capability_unavailable' } };
    await expect(run('applied', true)).resolves.toBe(undefined);
    await expect(run('superseded', true)).resolves.toBe(undefined);
    await expect(run('applied', false)).rejects.toMatchObject(
      refused(true, 'access-removed'),
    );
    for (const outcome of ['unauthenticated', 'forbidden'])
      await expect(run(outcome, true)).rejects.toMatchObject(
        refused(true, 'access-removed'),
      );
    for (const outcome of [
      'offline',
      'unavailable',
      'stale-probe',
      'invalid-snapshot',
      'no-key',
      'inactive',
      'new',
    ])
      await expect(run(outcome, true)).rejects.toMatchObject(declined);
    await expect(
      run('applied', true, [snapshot(1, ORG)], 'acct-2'),
    ).rejects.toMatchObject(declined);
    for (const outcome of ['applied', 'offline'])
      await expect(
        run(outcome, true, [
          snapshot(1, ORG),
          snapshot(1, ORG),
          snapshot(2, ORG),
        ]),
      ).rejects.toMatchObject(refused(true, 'access-removed'));
    await expect(
      run('applied', true, [
        snapshot(1, ORG),
        snapshot(1, ORG),
        snapshot(1, PERSONAL_WORKSPACE_CONTEXT, 4),
      ]),
    ).rejects.toMatchObject(refused(false, 'context-mismatch'));
  });

  it('refuses a moved selection, another account install, an organization install in Personal and unreadable receipts', async () => {
    await expect(
      guard({
        snapshots: [
          snapshot(1, PERSONAL_WORKSPACE_CONTEXT, 3),
          snapshot(1, ORG, 4),
        ],
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(false, 'context-mismatch'));
    await expect(
      guard({
        findReceipt: () =>
          Promise.resolve({ accountId: 'acct-2', receipt: receipt(ORG) }),
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(false, 'access-removed'));
    await expect(
      guard({
        findReceipt: () =>
          Promise.resolve({ accountId: 'acct-1', receipt: receipt(ORG) }),
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(true, 'context-mismatch'));
    await expect(
      guard({
        findReceipt: () => Promise.reject(new Error('Unreadable receipt')),
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(false, 'receipt-unreadable'));
    await expect(
      guard({
        snapshots: [snapshot(1, ORG)],
        account: () => Promise.reject(new Error('vault locked')),
        findReceipt: () =>
          Promise.resolve({ accountId: 'acct-1', receipt: receipt(ORG) }),
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(false, 'access-removed'));
  });

  describe('who may see and use a stored Agent (CAN-9905)', () => {
    const row = (id: string, remoteId?: string): CoreAgentDefinition => ({
      id: `agent_model_${id}`,
      name: id,
      baseModel: 'default',
      instructions: '',
      pluginSelections: { collectionIds: [], skillRefs: [], pluginRefs: [] },
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
      ...(remoteId ? { importedFromRemoteId: remoteId } : {}),
    });
    const detail = (id: string, owner: object): CoreAgentSharingDetail =>
      ({ id, owner }) as unknown as CoreAgentSharingDetail;
    const user = { type: 'user', id: 'acct-1', name: null };
    const orgOwner = { type: 'organization', id: ORG_A, name: null };
    const accessOf = (
      over: Parameters<typeof guard>[0],
      rows: CoreAgentDefinition[],
      readShared: (
        id: string,
        signal?: AbortSignal,
      ) => Promise<CoreAgentSharingDetail> = (id) =>
        Promise.resolve(detail(id, user)),
      recordInstall: (input: object) => Promise<void> = () => Promise.resolve(),
    ): ReturnType<typeof createStoredAgentAccess> =>
      createStoredAgentAccess({
        guard: guard(over),
        store: {
          list: () => Promise.resolve(rows),
          get: (id) =>
            Promise.resolve(rows.find((agent) => agent.id === id) ?? null),
        },
        readShared,
        recordInstall,
      });
    const cloudAnswer = (kind: 'permission_denied' | 'not_found'): Error =>
      new CanopyOperationError({
        kind,
        code:
          kind === 'not_found'
            ? 'core.agentSharing.notFound'
            : 'core.agentSharing.unauthorized',
        message: 'refused',
        retry: { kind: 'never' },
      });

    it('sorts each Agent into allowed, denied or unchecked, and names whose answer it is', async () => {
      const rows = [
        row('local'),
        row('shared', 'r-shared'),
        row('forbidden', 'r-forbidden'),
        row('gone', 'r-gone'),
        row('outage', 'r-outage'),
        row('other_org', 'r-org'),
        row('other_account'),
        row('damaged'),
      ];
      const list = await accessOf(
        {
          findReceipt: (_family, localId) =>
            localId === 'agent_model_other_account'
              ? Promise.resolve({
                  accountId: 'acct-2',
                  receipt: receipt(PERSONAL_WORKSPACE_CONTEXT),
                })
              : localId === 'agent_model_damaged'
                ? Promise.reject(new Error('Unreadable receipt'))
                : Promise.resolve(undefined),
        },
        rows,
        (id) =>
          id === 'r-forbidden'
            ? Promise.reject(cloudAnswer('permission_denied'))
            : id === 'r-gone'
              ? Promise.reject(cloudAnswer('not_found'))
              : id === 'r-outage'
                ? Promise.reject(new Error('socket hang up'))
                : Promise.resolve(detail(id, id === 'r-org' ? orgOwner : user)),
      ).list();
      expect(list.checkedFor).toEqual({
        accountId: 'acct-1',
        context: PERSONAL_WORKSPACE_CONTEXT,
        revision: 3,
      });
      expect(
        list.allowed.map(({ agent, remoteId }) => [agent.id, remoteId]),
      ).toEqual([
        ['agent_model_local', null],
        ['agent_model_shared', 'r-shared'],
      ]);
      expect(list.denied).toEqual([
        {
          agentId: 'agent_model_forbidden',
          remoteId: 'r-forbidden',
          reason: null,
        },
        { agentId: 'agent_model_gone', remoteId: 'r-gone', reason: null },
        {
          agentId: 'agent_model_other_org',
          remoteId: 'r-org',
          reason: 'context-mismatch',
        },
        {
          agentId: 'agent_model_other_account',
          remoteId: null,
          reason: 'unknown-provenance',
        },
      ]);
      expect(list.unchecked).toEqual([
        'agent_model_outage',
        'agent_model_damaged',
      ]);
    });

    it('leaves shared Agents unchecked, never denied, while the account cannot be read or has not arrived', async () => {
      const rows = [row('local'), row('installed', 'r-1')];
      const findReceipt = (
        _family: string,
        localId: string,
      ): Promise<{ accountId: string; receipt: InstallReceipt } | undefined> =>
        Promise.resolve(
          localId === 'agent_model_installed'
            ? {
                accountId: 'acct-1',
                receipt: receipt(PERSONAL_WORKSPACE_CONTEXT),
              }
            : undefined,
        );
      for (const account of [
        (): Promise<ResourceContextAccount> =>
          Promise.reject(new Error('vault locked')),
        (): Promise<ResourceContextAccount> =>
          Promise.resolve({ status: 'ok', entry: null }),
      ]) {
        const list = await accessOf({ account, findReceipt }, rows).list();
        expect(list.allowed.map(({ agent }) => agent.id)).toEqual([
          'agent_model_local',
        ]);
        expect(list.denied).toEqual([]);
        expect(list.unchecked).toEqual(['agent_model_installed']);
      }
      await expect(
        accessOf({ snapshots: [snapshot(0)] }, rows).list(),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    });

    it('answers nothing when the account or context changes during a check', async () => {
      for (const moved of [snapshot(2), snapshot(1, ORG, 4)]) {
        const snapshots = [snapshot(1)];
        const readShared = (id: string): Promise<CoreAgentSharingDetail> => {
          snapshots.splice(0, 1, moved);
          return Promise.resolve(detail(id, user));
        };
        const rows = [row('local'), row('shared', 'r-1')];
        await expect(
          accessOf({ snapshots }, rows, readShared).list(),
        ).rejects.toThrow(/context-mismatch/);
        snapshots.splice(0, 1, snapshot(1));
        const refusal = await accessOf({ snapshots }, rows, readShared)
          .get({ id: 'agent_model_shared' })
          .catch((error: unknown) => error);
        expect(refusal).toMatchObject({
          message: containing('context-mismatch'),
        });
        expect(refusal).not.toHaveProperty('payload.details');
      }
    });

    it('has a missing receipt recorded for the context it decided in, and checks again after the write', async () => {
      const rows = [row('shared', 'r-1')];
      const record = jest.fn<Promise<void>, [object]>(() => Promise.resolve());
      const access = accessOf({}, rows, undefined, record);
      await expect(
        access.get({ id: 'agent_model_shared', recordMissingReceipt: false }),
      ).resolves.toMatchObject({ agent: { id: 'agent_model_shared' } });
      expect(record).not.toHaveBeenCalled();
      await access.get({ id: 'agent_model_shared' });
      expect(record).toHaveBeenCalledTimes(1);
      expect(record.mock.calls[0]?.[0]).toMatchObject({
        localId: 'agent_model_shared',
        detail: { id: 'r-1' },
        checkedFor: {
          accountId: 'acct-1',
          context: PERSONAL_WORKSPACE_CONTEXT,
          revision: 3,
        },
      });
      const failing = jest.fn(() => Promise.reject(new Error('disk full')));
      expect(await accessOf({}, rows, undefined, failing).list()).toMatchObject(
        { allowed: [], unchecked: ['agent_model_shared'] },
      );
      const snapshots = [snapshot(1)];
      const moving = jest.fn(() => {
        snapshots.splice(0, 1, snapshot(2));
        return Promise.resolve();
      });
      await expect(
        accessOf({ snapshots }, rows, undefined, moving).list(),
      ).rejects.toThrow(/context-mismatch/);
    });

    it('asks for no receipt once the request was withdrawn', async () => {
      const withdrawn = new AbortController();
      const record = jest.fn(() => Promise.resolve());
      await expect(
        accessOf(
          {},
          [row('shared', 'r-1')],
          (id) => {
            withdrawn.abort();
            return Promise.resolve(detail(id, user));
          },
          record,
        ).list(withdrawn.signal),
      ).rejects.toThrow();
      expect(record).not.toHaveBeenCalled();
    });

    it('checks the project of a turn, whose refusal says nothing about the shared Agent elsewhere', async () => {
      const resolver = (
        link: 'linked' | 'unlinked' | 'unknown',
      ): ReturnType<typeof createResourceContextTargetResolver> =>
        createResourceContextTargetResolver({
          workspaces: () =>
            Promise.resolve([
              { id: 'personal-repo', type: 'single-repo', repoPath: '/r' },
              { id: 'personal-cowork', type: 'cowork' },
              {
                id: 'org-repo',
                type: 'single-repo',
                repoPath: '/o',
                owner: {
                  type: 'organization',
                  organizationId: ORG_A,
                  projectId: 'p-1',
                },
              },
              {
                id: 'damaged',
                type: 'single-repo',
                repoPath: '/d',
                owner: { type: 'malformed' },
              },
            ]),
          personalOrgLink: () => Promise.resolve(link),
        });
      const use = (
        projectId: string,
        context: WorkspaceContext,
        link: 'linked' | 'unlinked' | 'unknown' = 'unlinked',
      ): Promise<unknown> =>
        accessOf(
          {
            snapshots: [snapshot(1, context)],
            resolveTarget: resolver(link),
          },
          [row('shared', 'r-1')],
        ).get({ id: 'agent_model_shared', projectId });
      const allowed = { agent: { id: 'agent_model_shared' } };
      const personal = PERSONAL_WORKSPACE_CONTEXT;
      await expect(use('personal-repo', personal)).resolves.toMatchObject(
        allowed,
      );
      await expect(use('org-repo', ORG)).resolves.toMatchObject(allowed);
      await expect(use('personal-repo', ORG, 'linked')).resolves.toMatchObject(
        allowed,
      );
      await expect(use('app-advisor', ORG)).resolves.toMatchObject(allowed);
      for (const [projectId, context] of [
        ['org-repo', personal],
        ['personal-repo', ORG],
        ['personal-cowork', ORG],
        ['missing', personal],
      ] as const)
        await expect(use(projectId, context)).rejects.toMatchObject({
          message: containing('unsupported-target'),
          payload: {
            details: {
              access: 'denied',
              remoteId: null,
              reason: 'unsupported-target',
            },
          },
        });
      for (const refusal of [
        use('damaged', personal),
        use('personal-repo', ORG, 'unknown'),
      ]) {
        const error = await refusal.catch((thrown: unknown) => thrown);
        expect(error).toMatchObject({
          message: containing('unknown-provenance'),
        });
        expect(error).not.toHaveProperty('payload.details');
      }
    });
  });
  it('declines an installed Collection to main, whose hosted share main re-reads', async () => {
    await expect(
      guard({
        findReceipt: () =>
          Promise.resolve({
            accountId: 'acct-1',
            receipt: receipt(PERSONAL_WORKSPACE_CONTEXT),
          }),
      }).assertLocalCollectionEntry(ID),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
  });

  it('fences the call: its check refuses once the account epoch or selection moved', async () => {
    const still = await guard().assertLocalCollectionEntry(ID);
    await expect(still()).resolves.toBe(undefined);
    const epoch = await guard({
      snapshots: [snapshot(1), snapshot(1), snapshot(2)],
    }).assertLocalCollectionEntry(ID);
    await expect(epoch()).rejects.toMatchObject({
      name: 'ResourceContextRefusal',
      reason: 'access-removed',
      policy: true,
    });
    const moved = await guard({
      snapshots: [snapshot(1), snapshot(1), snapshot(1, ORG)],
    }).assertLocalCollectionEntry(ID);
    await expect(moved()).rejects.toMatchObject({
      reason: 'context-mismatch',
      policy: false,
    });
  });
});

describe('CAN-9911 R1: core.catalog.entry runs the daemon guard before any effect', () => {
  const SKILL = { sourceId: 'custom:app', skillName: 'kit' };
  let root: string;
  let onList: () => Promise<unknown>;
  const file = (): string => join(root, 'collections', `collection-${ID}.json`);
  const write = (extra: object = {}, revision = 'rev-1'): Promise<void> =>
    writeFile(
      file(),
      JSON.stringify({
        version: 2,
        collection: {
          revision,
          id: ID,
          name: 'Team kit',
          description: '',
          skills: [],
          plugins: [],
          mcpServers: [],
          updatedAt: '2026-12-13T10:00:00.000Z',
          ...extra,
        },
      }),
    );
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'canopy-se2-')));
    await mkdir(join(root, 'collections'), { recursive: true });
    onList = (): Promise<unknown> => Promise.resolve();
    await write();
  });
  afterEach(() => rm(root, { recursive: true, force: true }));
  const peer: CanopyCallerDescriptor = {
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
  const sync = {
    accountId: 'acct-1',
    personalOrganizationId: ORG_P,
    organizations: [{ id: ORG_A, name: 'A', role: 'MEMBER' as const }],
    organizationProjectsAvailable: true,
  };
  const services: OperationService[] = [];
  afterEach(() => {
    for (const service of services.splice(0)) service.close();
  });
  type Daemon = CanopyDispatcher<
    typeof CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
    Pick<
      typeof CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
      'core.catalog.entry.delete' | 'core.catalog.entry.upsert'
    >,
    Record<never, never>
  >;
  const declined = { payload: { kind: 'capability_unavailable' } };
  const compose = (
    read: () => Promise<unknown>,
    custody: (record: object) => object | null = (record) => record,
    refresh: () => Promise<object> = () =>
      Promise.resolve({ outcome: 'applied' }),
    pluginReads?: Parameters<
      typeof createDaemonCatalogCollectionEntries
    >[0]['pluginReads'],
  ): { daemon: Daemon; store: DaemonWorkspaceContextStore } => {
    const operations = new OperationService({
      openLedger: (): OperationLedger =>
        OperationLedger.open(join(root, 'operations.sqlite')),
    });
    services.push(operations);
    const workspaceContext = createCoreWorkspaceContextModule({
      dataRoot: root,
    });
    const record = {
      accountId: 'acct-1',
      personalOrganizationId: ORG_P,
      entry: {
        capabilities: ['resource-context-v1'],
        organizations: [{ id: ORG_A, name: 'A' }],
      },
    };
    const cloudAccount = {
      custody: {
        read: async (): Promise<object> => {
          await read();
          return { kind: 'ok', document: { record: custody(record) } };
        },
      },
      refresher: { refresh },
    } as unknown as DaemonCloudAccountServices;
    const daemon: Daemon = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
        instructions: {
          'core.catalog.entry.delete':
            CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[
              'core.catalog.entry.delete'
            ],
          'core.catalog.entry.upsert':
            CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[
              'core.catalog.entry.upsert'
            ],
          'core.catalog.entry.import':
            CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS[
              'core.catalog.entry.import'
            ],
          ...CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
          ...CORE_CATALOG_COLLECTION_PACKAGE_INSTRUCTION_DEFINITIONS,
        },
        streams: {},
      },
      handlers: createDaemonCatalogCollectionEntries({
        store: createDaemonCollectionStore({
          dataRoot: root,
          platform: { flushDirectory: () => Promise.resolve(undefined) },
        }),
        operations,
        workspaceContext,
        cloudAccount,
        dataRoot: root,
        ...(pluginReads && { pluginReads }),
      }).handlers,
    });
    const store = workspaceContextStoreOf(workspaceContext);
    if (!store) throw new Error('The context module has no store.');
    return { daemon, store };
  };
  const remove = (daemon: Daemon, key: string): Promise<unknown> =>
    daemon.instruction(
      'core.catalog.entry.delete',
      {
        kind: 'collection',
        entryId: `collection:${ID}`,
        expectedRevision: 'rev-1',
        _meta: { idempotencyKey: key },
      },
      { caller: peer, metadata: { idempotencyKey: key } },
    );

  const stored = (): Promise<string> => readFile(file(), 'utf8');
  const installed = async (
    store: DaemonWorkspaceContextStore,
    select = true,
  ): Promise<void> => {
    await store.syncAccount(sync);
    if (select) await store.set(ORG);
    await writeFile(
      join(root, 'resource-install-receipts.json'),
      JSON.stringify({ version: 1, byAccount: { 'acct-1': [receipt(ORG)] } }),
    );
  };
  const denied = (reason: string): object => ({
    payload: {
      kind: 'permission_denied',
      code: 'core.catalog.entryUnreadable',
      message: containing(reason),
    },
  });
  const manage = (daemon: Daemon, signal?: AbortSignal): Promise<unknown> =>
    daemon.query(
      'core.catalog.entry.get',
      { kind: 'collection', read: 'management', entryId: `collection:${ID}` },
      { caller: peer, ...(signal && { signal }) },
    );

  it.each([
    ['absent', (): null => null],
    [
      'still on the previous account',
      (record: object): object => ({ ...record, accountId: 'acct-0' }),
    ],
  ])(
    'declines to main, deleting nothing, while the context is ready but custody is %s',
    async (_, custody) => {
      const { daemon, store } = compose(() => Promise.resolve(), custody);
      await installed(store);
      await expect(manage(daemon)).rejects.toMatchObject(declined);
      await expect(remove(daemon, 'd'.repeat(32))).rejects.toMatchObject(
        declined,
      );
      await expect(stored()).resolves.toContain('rev-1');
    },
  );

  it("serves an invitation accepted on the same account once the daemon's own refresh confirms the membership, deleting only then", async () => {
    let gained = false;
    const refresh = jest.fn(() => {
      gained = true;
      return Promise.resolve({ outcome: 'applied' });
    });
    const { daemon, store } = compose(
      () => Promise.resolve(),
      (record) =>
        gained
          ? record
          : {
              ...record,
              entry: {
                capabilities: ['resource-context-v1'],
                organizations: [],
              },
            },
      refresh,
    );
    await installed(store);
    await expect(manage(daemon)).resolves.toBeDefined();
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect(remove(daemon, 'f'.repeat(32))).resolves.toMatchObject({
      deleted: true,
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stops the daemon's account refresh when the caller goes away, not only at its 15 s bound (R1 review)", async () => {
    const caller = new AbortController();
    let seen: AbortSignal | undefined;
    const { daemon, store } = compose(
      () => Promise.resolve(),
      (record) => ({
        ...record,
        entry: { capabilities: ['resource-context-v1'], organizations: [] },
      }),
      ((signal: AbortSignal) => {
        seen = signal;
        caller.abort();
        return Promise.resolve({ outcome: 'offline' });
      }) as never,
    );
    await installed(store);
    await expect(manage(daemon, caller.signal)).rejects.toBeDefined();
    expect(seen?.aborted).toBe(true);
    await expect(stored()).resolves.toContain('rev-1');
  });

  it('refuses a stale account epoch, deleting nothing, while custody is still on the previous account', async () => {
    let onRead = (): Promise<unknown> => Promise.resolve();
    const { daemon, store } = compose(
      () => onRead(),
      (record) => ({ ...record, accountId: 'acct-0' }),
    );
    await installed(store);
    onRead = (): Promise<unknown> => store.syncAccount(sync);
    await expect(remove(daemon, 'e'.repeat(32))).rejects.toMatchObject(
      denied('access-removed'),
    );
    await expect(stored()).resolves.toContain('rev-1');
  });

  it('refuses an organization install in Personal and a stale account epoch, deleting nothing, and declines before any sync', async () => {
    let onRead = (): Promise<unknown> => Promise.resolve();
    const { daemon, store } = compose(() => onRead());
    await expect(remove(daemon, 'a'.repeat(32))).rejects.toMatchObject(
      declined,
    );
    await installed(store, false);
    await expect(manage(daemon)).rejects.toMatchObject(
      denied('context-mismatch'),
    );
    await store.set(ORG);
    onRead = (): Promise<unknown> => store.syncAccount(sync);
    await expect(remove(daemon, 'b'.repeat(32))).rejects.toMatchObject(
      denied('access-removed'),
    );
    await expect(stored()).resolves.toContain('rev-1');
    onRead = (): Promise<unknown> => Promise.resolve();
    await expect(remove(daemon, 'c'.repeat(32))).resolves.toMatchObject({
      deleted: true,
    });
  });
  const composeForWrites = async (): Promise<ReturnType<typeof compose>> => {
    const pluginReads = {
      name: 'core.catalog.plugin.read',
      plane: 'core',
      definitions: { queries: {}, instructions: {}, streams: {} },
      handlers: {
        queries: {
          'core.catalog.plugin.catalog.list': async (): Promise<object> => {
            await onList();
            return {
              collections: [],
              skills: [{ ...SKILL, name: SKILL.skillName }],
              plugins: [],
              mcpServers: [],
              deviceMcpServerIds: [],
            };
          },
        },
        instructions: {},
        streams: {},
      },
    } as never;
    const { daemon, store } = compose(
      () => Promise.resolve(),
      undefined,
      undefined,
      pluginReads,
    );
    await store.syncAccount(sync);
    return { daemon, store };
  };
  const read = (
    daemon: Daemon,
    mode: 'entry' | 'management' = 'entry',
  ): Promise<unknown> =>
    daemon.query(
      'core.catalog.entry.get',
      { kind: 'collection', read: mode, entryId: `collection:${ID}` },
      { caller: peer },
    );
  const upsert = (
    daemon: Daemon,
    key: string,
    over: object = {},
  ): Promise<unknown> =>
    daemon.instruction(
      'core.catalog.entry.upsert',
      {
        kind: 'collection',
        entryId: `collection:${ID}`,
        expectedRevision: 'rev-1',
        name: 'Renamed kit',
        description: '',
        members: { skills: [], plugins: [], mcpServers: [] },
        sharedRevision: null,
        _meta: { idempotencyKey: key },
        ...over,
      } as never,
      { caller: peer, metadata: { idempotencyKey: key } },
    );
  const removeByCondition = (
    daemon: Daemon,
    key: string,
    over: object,
  ): Promise<unknown> =>
    daemon.instruction(
      'core.catalog.entry.delete',
      {
        kind: 'collection',
        entryId: `collection:${ID}`,
        _meta: { idempotencyKey: key },
        ...over,
      } as never,
      { caller: peer, metadata: { idempotencyKey: key } },
    );
  it('serves a local Collection in Personal: its entry read, a replace and a create', async () => {
    const { daemon } = await composeForWrites();
    await expect(read(daemon)).resolves.toMatchObject({
      read: 'entry',
      entry: {
        entryId: `collection:${ID}`,
        revision: 'rev-1',
        unresolvedMembers: [],
      },
    });
    await expect(upsert(daemon, 'a'.repeat(32))).resolves.toMatchObject({
      entry: { name: 'Renamed kit', unresolvedMembers: [] },
    });
    await expect(stored()).resolves.toContain('Renamed kit');
    await expect(
      upsert(daemon, 'b'.repeat(32), {
        entryId: null,
        expectedRevision: null,
        name: 'New kit',
      }),
    ).resolves.toMatchObject({
      entry: { name: 'New kit', sharedSource: null },
    });
  });

  it('declines a shared source, skill members and an installed Collection to main, writing nothing', async () => {
    const { daemon } = await composeForWrites();
    await expect(
      upsert(daemon, 'c'.repeat(32), {
        members: { skills: [SKILL], plugins: [], mcpServers: [] },
      }),
    ).rejects.toMatchObject(declined);
    await expect(stored()).resolves.toContain('"rev-1"');
    await write({
      sharedSource: {
        remoteId: 'remote-1',
        fetchedAt: '2026-12-13T10:00:00.000Z',
      },
    });
    await expect(read(daemon)).rejects.toMatchObject(declined);
    await expect(upsert(daemon, 'd'.repeat(32))).rejects.toMatchObject(
      declined,
    );
    await expect(stored()).resolves.toContain('"rev-1"');
    await write();
    await writeFile(
      join(root, 'resource-install-receipts.json'),
      JSON.stringify({
        version: 1,
        byAccount: { 'acct-1': [receipt(PERSONAL_WORKSPACE_CONTEXT)] },
      }),
    );
    await expect(read(daemon)).rejects.toMatchObject(declined);
  });

  it('writes nothing when its account epoch moves before the write', async () => {
    const { daemon, store } = await composeForWrites();
    onList = (): Promise<unknown> => store.syncAccount(sync);
    await expect(upsert(daemon, 'e'.repeat(32))).rejects.toMatchObject(
      denied('access-removed'),
    );
    await expect(stored()).resolves.toContain('"rev-1"');
  });

  it('refuses the stored bytes modes and declines a shared source to main, deleting nothing (cutover)', async () => {
    const { daemon } = await composeForWrites();
    const bytes = '{"version":2,"collection":';
    await writeFile(file(), bytes);
    const unreadable = {
      payload: {
        kind: 'failed_precondition',
        code: 'core.catalog.entryUnreadable',
      },
    };
    await expect(read(daemon, 'management')).rejects.toMatchObject(unreadable);
    await expect(
      removeByCondition(daemon, 'f'.repeat(32), {
        expectedStoredBytesHash: createHash('sha256')
          .update(bytes)
          .digest('hex'),
      }),
    ).rejects.toMatchObject(unreadable);
    await expect(stored()).resolves.toBe(bytes);
    await write({
      sharedSource: {
        remoteId: 'remote-1',
        fetchedAt: '2026-12-13T10:00:00.000Z',
      },
    });
    await expect(read(daemon, 'management')).rejects.toMatchObject(declined);
    await expect(
      removeByCondition(daemon, '0'.repeat(32), { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject(declined);
    await expect(stored()).resolves.toContain('"rev-1"');
  });
});

describe('Collection entry routing, guard refusals and install receipts (CAN-9913)', () => {
  const mockRecord = jest.fn();
  const mockNoted = jest.fn();
  const mockInProcess = jest.fn();
  const mockReadSource = jest.fn();
  const mockNoteDelete = jest.fn();
  const mockRefreshInventory = jest.fn();
  let mockLatched = false;
  let mockSameRoot = true;
  let mockAdvertised = true;
  let mockContext: () => Promise<object>;
  let mockDial: () => Promise<object>;
  let mockAnswer: (
    op?: string,
    params?: unknown,
    options?: { signal?: AbortSignal; markDispatched?: () => void },
  ) => Promise<unknown>;
  let mockResourceContextEnabled = false;
  const mockRecordResourceInstall = jest.fn<Promise<void>, unknown[]>();
  const mockGetSharedCollection = jest.fn<Promise<object>, [string]>();
  const mockRecordSubscription = jest.fn();
  let ClientError: typeof CanopyClientError;
  let markUnreachable: (error: Error, reason: 'connect_timeout') => Error;
  let translate: (definition: never, error: unknown) => { payload: object };
  let definitions: Record<string, unknown>;
  let route: typeof EntryRouteModule;

  beforeAll(async () => {
    jest.resetModules();
    jest.dontMock('../../canopy-runtime/daemon-routable-caller');
    jest.doMock('../../observability', () => ({
      getObservabilityService: (): object => ({
        recordSessionDiagnostic: mockRecord,
      }),
    }));
    jest.doMock('../../collections/collection-store', () => ({
      readCollectionSharedSource: mockReadSource,
      noteCollectionEntryDeleteInDaemon: mockNoteDelete,
      noteCollectionEntryWriteInDaemon: mockNoted,
    }));
    jest.doMock('../../plugins/invocable-inventory-service', () => ({
      refreshInvocableInventoryAfterMutation: mockRefreshInventory,
    }));
    jest.doMock('../../lib/resource-context', () => ({
      resourceContextEnabled: (): boolean => mockResourceContextEnabled,
      resourceContextSnapshot: (): Promise<string> => Promise.resolve('epoch'),
      assertResourceContextSnapshot: (): Promise<void> => Promise.resolve(),
    }));
    jest.doMock('../../lib/workspace-context-service', () => ({
      getWorkspaceContextService: (): object => ({
        getState: (): object => ({ context: ORG }),
      }),
    }));
    jest.doMock('../../lib/resource-install-context', () => ({
      recordResourceInstall: (...args: unknown[]): Promise<void> =>
        mockRecordResourceInstall(...args),
    }));
    jest.doMock('../../collections/canopy-server-client', () => ({
      getSharedCollection: (id: string): Promise<object> =>
        mockGetSharedCollection(id),
    }));
    jest.doMock('../../canopy-cloud/shared-item-subscriptions', () => ({
      recordSharedItemInstall: (...args: unknown[]): void => {
        mockRecordSubscription(...args);
      },
    }));
    jest.doMock('../../lib/daemon-mcp-curated-route', () => ({
      selectDaemonMcpCurated: (): boolean => !mockLatched,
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
    });
    await import('../../canopy-runtime/collection-receipt-responder');
  }, 60_000);
  afterAll(() => {
    jest.resetModules();
  });
  let emit: ((frame: object) => void) | undefined;
  const subscribed: string[] = [];
  const client = (): object => ({
    manifest: { has: (): boolean => mockAdvertised },
    openStream: (op: string): Promise<object> => {
      subscribed.push(op);
      return Promise.resolve({
        onFrame: (receive: (frame: object) => void): (() => void) => {
          emit = receive;
          return (): void => undefined;
        },
        close: jest.fn(),
      });
    },
    signal: new AbortController().signal,
    query: (op: string, params: unknown): Promise<unknown> =>
      mockAnswer(op, params),
    instruction: (
      op: string,
      params: unknown,
      options?: { signal?: AbortSignal; markDispatched?: () => void },
    ): Promise<unknown> => mockAnswer(op, params, options),
  });
  beforeEach(() => {
    emit = undefined;
    subscribed.length = 0;
    mockInProcess.mockReset().mockResolvedValue({ inProcess: true });
    mockReadSource.mockReset().mockResolvedValue(null);
    mockNoteDelete.mockReset();
    mockNoted.mockReset();
    mockRecord.mockReset();
    mockRefreshInventory.mockReset();
    mockRecordSubscription.mockReset();
    mockResourceContextEnabled = false;
    mockRecordResourceInstall.mockReset().mockResolvedValue(undefined);
    mockGetSharedCollection.mockReset().mockResolvedValue({
      id: 'remote-1',
      contentHash: 'a'.repeat(64),
      owner: { type: 'organization', id: 'org-a', name: 'Org A' },
      shareScope: 'organization',
    });
    mockLatched = false;
    mockSameRoot = true;
    mockAdvertised = true;
    mockContext = (): Promise<object> =>
      Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' });
    mockDial = (): Promise<object> => Promise.resolve({ client: client() });
    mockAnswer = (): Promise<unknown> => Promise.resolve({ served: true });
  });

  const desktop = { interfaceKind: 'desktop', authorityId: 'local-desktop' };
  const callers = {
    window: {
      ...desktop,
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
    },
    'main relay': {
      ...desktop,
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: 'renderer-relay:main-1',
    },
  };
  const advisorCaller = {
    ...desktop,
    principalId: 'local-desktop-renderer:app-advisor',
    clientInstanceId: 'renderer-relay:advisor-1',
  };
  const ctx = (caller: object): never =>
    ({ caller, signal: new AbortController().signal }) as never;

  const outages: Record<string, () => void> = {
    latched: () => {
      mockLatched = true;
    },
    'host setup failed': () => {
      mockContext = (): Promise<object> => Promise.reject(new Error('no host'));
    },
    'dial failed': () => {
      mockDial = (): Promise<object> =>
        Promise.reject(markUnreachable(new Error('dial'), 'connect_timeout'));
    },
    'another data root': () => {
      mockSameRoot = false;
    },
    'a lapsed lease': () => {
      mockAnswer = (): Promise<never> =>
        Promise.reject(
          new ClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        );
    },
  };
  const ops = {
    'core.catalog.entry.get': async (caller: object): Promise<unknown> =>
      route.withDaemonCollectionEntryGet(mockInProcess)(
        { kind: 'collection', read: 'entry', entryId: `collection:${ID}` },
        ctx(caller),
      ),
    'core.catalog.entry.upsert': async (caller: object): Promise<unknown> =>
      route.withDaemonCollectionEntryUpsert(mockInProcess)(
        {
          kind: 'collection',
          entryId: null,
          expectedRevision: null,
          name: 'Kit',
          description: '',
          members: { skills: [], plugins: [], mcpServers: [] },
          sharedRevision: null,
          _meta: { idempotencyKey: 'f'.repeat(32) },
        } as never,
        ctx(caller),
      ),
    'core.catalog.entry.delete': async (
      caller: object,
      key = 'f'.repeat(32),
    ): Promise<unknown> =>
      route.withDaemonCollectionEntryDelete(mockInProcess)(
        {
          kind: 'collection',
          entryId: `collection:${ID}`,
          expectedRevision: 'rev-1',
          _meta: { idempotencyKey: key },
        } as never,
        ctx(caller),
      ),
  };
  const retry = {
    'core.catalog.entry.get': 'same_request',
    'core.catalog.entry.upsert': 'same_idempotency_key',
    'core.catalog.entry.delete': 'same_idempotency_key',
  };

  const cases = Object.keys(callers).flatMap((who) =>
    Object.keys(outages).flatMap((outage) =>
      (Object.keys(ops) as (keyof typeof ops)[]).map(
        (op) => [who as keyof typeof callers, op, outage] as const,
      ),
    ),
  );
  it('answers entryUnreadable, records a policy denial once and never runs the delete in process', async () => {
    for (const [kind, reason, key] of [
      ['permission_denied', 'context-mismatch', 'd'],
      ['failed_precondition', 'receipt-unreadable', 'e'],
    ] as const) {
      mockAnswer = (): Promise<unknown> =>
        Promise.reject(
          new ClientError({
            kind,
            code: 'core.catalog.entryUnreadable',
            message: `Resource unavailable (${reason})`,
            retry: { kind: 'never' },
          }),
        );
      await expect(
        ops['core.catalog.entry.delete'](advisorCaller, key.repeat(32)),
      ).rejects.toMatchObject({
        payload: { code: 'core.catalog.entryUnreadable' },
      });
      expect(mockRecord).toHaveBeenCalledTimes(1);
    }
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'resource_context_denied',
        sessionKey: 'resource-context-policy',
        reason: 'context-mismatch',
      }),
    );
    expect(mockInProcess).not.toHaveBeenCalled();
  });
  const answer = { entry: { entryId: `collection:${ID}`, name: 'Kit' } };
  const decline = (): Promise<unknown> =>
    Promise.reject(
      new ClientError({
        kind: 'capability_unavailable',
        message: 'This Collection operation runs in the desktop app.',
        retry: { kind: 'never' },
      }),
    );
  it('answers an upsert the daemon wrote, notes the inventory, and runs one in process only when declined', async () => {
    mockAnswer = (): Promise<unknown> => Promise.resolve(answer);
    await expect(
      ops['core.catalog.entry.upsert'](advisorCaller),
    ).resolves.toEqual(answer);
    expect(mockNoted).toHaveBeenCalledTimes(1);
    expect(mockInProcess).not.toHaveBeenCalled();
    mockAnswer = decline;
    mockInProcess.mockResolvedValue(answer);
    await expect(
      ops['core.catalog.entry.upsert'](advisorCaller),
    ).resolves.toEqual(answer);
    expect(mockInProcess).toHaveBeenCalledTimes(1);
  });

  it('sends the entry read and passes the management answer through, with no check of its own', async () => {
    const management = {
      read: 'management',
      entryId: `collection:${ID}`,
      storedBytesHash: 'a'.repeat(64),
    };
    mockAnswer = (): Promise<unknown> => Promise.resolve(management);
    mockInProcess.mockClear();
    const get = route.withDaemonCollectionEntryGet(mockInProcess);
    await expect(
      get(
        { kind: 'collection', read: 'management', entryId: `collection:${ID}` },
        ctx(advisorCaller),
      ),
    ).resolves.toEqual(management);
    mockAnswer = (): Promise<unknown> =>
      Promise.resolve({ read: 'entry', ...answer });
    await expect(
      get(
        { kind: 'collection', read: 'entry', entryId: `collection:${ID}` },
        ctx(advisorCaller),
      ),
    ).resolves.toEqual({ read: 'entry', ...answer });
    expect(mockInProcess).not.toHaveBeenCalled();
  });
  it.each(cases)(
    'a %s’s %s refuses unavailable on %s, never in process',
    async (who, op, outage) => {
      outages[outage]();
      const error = await ops[op](callers[who]).catch((e: unknown) => e);
      const payload = {
        kind: 'unavailable',
        message: anyString,
        retry: { kind: retry[op] },
      };
      expect(error).toMatchObject({ payload });
      expect(translate(definitions[op] as never, error).payload).toEqual(
        payload,
      );
      expect(mockInProcess).not.toHaveBeenCalled();
      expect(mockReadSource).toHaveBeenCalledTimes(
        op === 'core.catalog.entry.delete' && outage === 'a lapsed lease'
          ? 1
          : 0,
      );
      expect(mockNoteDelete).not.toHaveBeenCalled();
    },
  );

  it.each(Object.keys(outages).filter((o) => o !== 'a lapsed lease'))(
    'the App Advisor relay keeps the in-process read on %s',
    async (outage) => {
      outages[outage]();
      await expect(
        ops['core.catalog.entry.get'](advisorCaller),
      ).resolves.toEqual({ inProcess: true });
      expect(mockInProcess).toHaveBeenCalledTimes(1);
    },
  );

  it('the App Advisor relay keeps the daemon’s own lapsed-lease answer', async () => {
    outages['a lapsed lease']();
    await expect(
      ops['core.catalog.entry.get'](advisorCaller),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', message: DAEMON_LEASE_REQUIRED_MESSAGE },
    });
    expect(mockInProcess).not.toHaveBeenCalled();
  });

  it('a window’s unadvertised op or capability_unavailable decline still runs in process', async () => {
    mockAdvertised = false;
    await expect(
      ops['core.catalog.entry.upsert'](callers.window),
    ).resolves.toEqual({ inProcess: true });
    mockAdvertised = true;
    mockAnswer = decline;
    await expect(
      ops['core.catalog.entry.delete'](callers.window),
    ).resolves.toEqual({ inProcess: true });
    expect(mockInProcess).toHaveBeenCalledTimes(2);
  });

  const leaseExpired = (): Promise<never> =>
    Promise.reject(
      new ClientError({
        kind: 'not_found',
        message: 'The client lease expired.',
        retry: { kind: 'never' },
      }),
    );
  const duplicate = (options?: { failClosed?: boolean }): Promise<unknown> =>
    route.duplicateCollectionOnDaemon(
      ID,
      mockInProcess,
      (code, message) => new Error(`${code}: ${message}`),
      options,
    );
  it.each(Object.keys(outages))(
    'a window’s collections:duplicate-collection (core.catalog.collection.duplicate) refuses with retry never on %s',
    async (outage) => {
      outages[outage]();
      const error = await duplicate({ failClosed: true }).catch(
        (cause: unknown) => cause,
      );
      expect(error).toHaveProperty('payload', {
        kind: 'unavailable',
        message: anyString,
        retry: { kind: 'never' },
      });
      expect(mockInProcess).not.toHaveBeenCalled();
    },
  );

  it.each(['lost reply', 'lease expiry'])(
    'a %s after dispatch never repeats a delete or duplicate',
    async (failure) => {
      const key = (failure === 'lost reply' ? 'f' : 'e').repeat(32);
      const source = { shareId: 'share-1' };
      mockReadSource.mockResolvedValueOnce(source);
      const refuse = jest.fn(
        failure === 'lost reply'
          ? (): Promise<never> =>
              Promise.reject(
                markUnreachable(new Error('gone'), 'connect_timeout'),
              )
          : leaseExpired,
      );
      mockAnswer = refuse;
      await expect(
        ops['core.catalog.entry.delete'](callers.window, key),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(mockReadSource).toHaveBeenCalledTimes(1);
      expect(mockNoteDelete).toHaveBeenCalledTimes(1);
      expect(mockNoteDelete).toHaveBeenNthCalledWith(1, ID, undefined);
      expect(refuse).toHaveBeenCalledTimes(1);
      expect(mockInProcess).not.toHaveBeenCalled();
      await expect(duplicate({ failClosed: true })).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      expect(refuse).toHaveBeenCalledTimes(2);
      expect(mockInProcess).not.toHaveBeenCalled();
      if (failure === 'lease expiry') {
        mockAnswer = decline;
        await expect(
          ops['core.catalog.entry.delete'](callers.window, key),
        ).resolves.toEqual({ inProcess: true });
        expect(mockReadSource).toHaveBeenCalledTimes(2);
        expect(mockNoteDelete).toHaveBeenCalledTimes(2);
        expect(mockNoteDelete).toHaveBeenNthCalledWith(2, ID, source);
      }
    },
  );
  it.each([{ failClosed: false }])(
    'a duplicate without failClosed (%p) still runs in process when latched',
    async (options) => {
      mockLatched = true;
      await expect(duplicate(options)).resolves.toEqual({ inProcess: true });
      expect(mockInProcess).toHaveBeenCalledTimes(1);
    },
  );

  const importParams = (
    idempotencyKey: string,
    target: object = { create: { name: 'Kit', description: '' } },
  ): never =>
    ({
      kind: 'collection',
      mode: 'install',
      remoteId: 'remote-1',
      fromPublicShare: false,
      expectedContentHash: 'a'.repeat(64),
      package: { version: 1, digest: `pp:v1:${'a'.repeat(43)}` },
      target,
      _meta: { idempotencyKey },
    }) as never;
  const revision = '00112233-4455-4677-8899-aabbccddeeff';
  const tick = (): Promise<void> =>
    new Promise<void>((resolve) => setImmediate(resolve));
  const apply = (): Promise<unknown> =>
    route.applyCollectionSharedUpdateOnDaemon(
      { collectionId: ID, expectedRevision: 'rev-1' },
      mockInProcess,
      (code, _message, partial) => Object.assign(new Error(code), { partial }),
      { failClosed: true },
    );
  it.each(['before', 'after'])(
    'cancelling an import %s dispatch preserves the correct retry decision',
    async (stage) => {
      const controller = new AbortController();
      const markDispatched = jest.fn();
      let ready = (): void => undefined;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      if (stage === 'before')
        mockDial = (): Promise<object> => {
          ready();
          return new Promise<object>(() => undefined);
        };
      let sends = 0;
      mockAnswer = (_op, _params, options): Promise<unknown> => {
        sends++;
        options?.markDispatched?.();
        ready();
        return new Promise((_resolve, reject) =>
          options?.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new ClientError({
                  kind: 'cancelled',
                  message: 'Cancelled',
                  retry: { kind: 'never' },
                }),
              ),
            { once: true },
          ),
        );
      };
      const pending = route.withDaemonCollectionEntryImport(mockInProcess)(
        importParams((stage === 'before' ? 'c' : 'd').repeat(32)),
        {
          caller: callers.window,
          signal: controller.signal,
          markDispatched,
        } as never,
      );
      await started;
      controller.abort();
      const sent = stage === 'after';
      await expect(pending).rejects.toMatchObject({
        payload: sent
          ? { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } }
          : { kind: 'cancelled' },
      });
      expect(sends).toBe(Number(sent));
      expect(markDispatched).toHaveBeenCalledTimes(Number(sent));
      expect(mockInProcess).not.toHaveBeenCalled();
      await tick();
      if (sent)
        expect(mockRefreshInventory).toHaveBeenCalledWith(
          'core.catalog.entry.import',
        );
    },
  );
  it('refreshes shared updates with full or partial effects and skips a handoff', async () => {
    mockAnswer = (): Promise<unknown> =>
      Promise.resolve({
        collection: { id: ID },
        preservedLegacyMcpRefs: false,
      });
    await apply();
    await tick();
    expect(mockRefreshInventory).toHaveBeenCalledWith(
      'collections:apply-shared-update',
    );
    mockRefreshInventory.mockClear();
    mockAnswer = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'failed_precondition',
          code: 'core.catalog.collection.sharedUpdate.executionFailed',
          message: 'Plugin member failed after raw skill write.',
          details: {
            updateCode: 'execution_failed',
            partialResourceEffects: ['Custom skill "new-slash"'],
          },
          retry: { kind: 'never' },
        }),
      );
    await expect(apply()).rejects.toMatchObject({
      partial: ['Custom skill "new-slash"'],
    });
    await tick();
    expect(mockRefreshInventory).toHaveBeenCalledWith(
      'collections:apply-shared-update',
    );
    mockRefreshInventory.mockClear();
    mockAnswer = decline;
    await expect(apply()).resolves.toEqual({ inProcess: true });
    await tick();
    expect(mockRefreshInventory).not.toHaveBeenCalled();
  });
  it('answers on the installing client only after main validates the selected context and records the reserved ID', async () => {
    mockResourceContextEnabled = true;
    const binding = {
      accountId: 'acct-1',
      localId: ID,
      remoteId: 'remote-1',
      hash: 'a'.repeat(64),
      context: ORG,
      ownerContext: ORG,
      shareScope: 'organization',
      fromPublicShare: false,
    };
    const responses: unknown[] = [];
    mockAnswer = (op, params): Promise<unknown> => {
      if (op === 'core.catalog.collection.receipt.respond') {
        responses.push(params);
        return Promise.resolve({});
      }
      for (const [requestId, context] of [
        ['stale', { kind: 'personal' }],
        ['current', ORG],
      ]) {
        emit?.({
          kind: 'item',
          item: {
            requestId,
            revision,
            deadlineAtMs: Date.now() + 15000,
            binding: { ...binding, context },
          },
        });
      }
      return Promise.resolve({ collection: { id: ID } });
    };
    await apply();
    await tick();
    expect(responses).toMatchObject([
      { requestId: 'stale', revision, ok: false },
      { requestId: 'current', revision, ok: true },
    ]);
    expect(mockRecordResourceInstall).toHaveBeenCalledTimes(1);
    expect(mockRecordResourceInstall).toHaveBeenCalledWith(
      'collections',
      {
        id: binding.remoteId,
        owner: { type: 'organization', id: ORG_A, name: null },
        contentHash: binding.hash,
        shareScope: 'organization',
      },
      [ID],
      undefined,
      undefined,
      expect.any(Function),
      { revision, localId: ID, accountId: binding.accountId },
    );
  });

  it('sends skills:package-install on the receipt lease and never retries a refused install in main', async () => {
    const request = {
      remoteId: 'remote-1',
      skillName: 'demo',
      primaryRootName: 'demo',
      packageRef: { version: 1, digest: 'pp:v1:' + 'a'.repeat(43) },
    } as const;
    const sent: string[] = [];
    mockAnswer = (op, params): Promise<never> => {
      expect(params).toEqual(request);
      sent.push(String(op));
      return Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'unavailable',
          retry: { kind: 'never' },
        }),
      );
    };
    await expect(
      route.installSkillPackageInDaemon(request),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    mockAdvertised = false;
    await expect(
      route.installSkillPackageInDaemon(request),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    expect(subscribed).toEqual(['core.catalog.collection.receipt.requests']);
    expect(sent).toEqual(['core.catalog.skill.package.install']);
  });

  it.each(['skills', 'collections'])(
    'recovers published %s receipts and releases abandoned reservations',
    async (family) => {
      const { createResourceInstallReceiptsStore, settleCollectionReceipt } =
        await import('../../lib/resource-install-receipts');
      const root = await mkdtemp(join(tmpdir(), 'receipt-port-'));
      try {
        const account = 'acct-1';
        const store = createResourceInstallReceiptsStore(account, root);
        const common = {
          remoteId: 'remote-1',
          shareScope: 'organization' as const,
          ownerContext: ORG,
          authorizedAt: new Date().toISOString(),
          hash: 'a'.repeat(64),
        };
        if (family === 'skills') {
          const primary = 'custom:app/primary',
            dependency = 'custom:app/dep';
          const receipt = {
            family: 'skills',
            ...common,
            localResourceIds: [primary, dependency],
            localContentHashes: {
              [primary]: 'a'.repeat(64),
              [dependency]: 'b'.repeat(64),
            },
            localResourceRoles: {
              [primary]: 'primary' as const,
              [dependency]: 'dependency' as const,
            },
          };
          const reservation = {
            revision,
            skills: true as const,
          };
          await store.record(receipt, undefined, reservation);
          await expect(
            store.findLocal('skills', dependency),
          ).resolves.toBeUndefined();
          await settleCollectionReceipt(undefined, root);
          await expect(
            store.find('skills', receipt.remoteId),
          ).resolves.toBeUndefined();
          await store.record(receipt, undefined, reservation);
          await settleCollectionReceipt(
            reservation.revision,
            root,
            'publish',
            () => Promise.resolve(),
          );
          await expect(
            store.findLocal('skills', dependency),
          ).resolves.toMatchObject({ receipt });
          await expect(store.record(receipt)).rejects.toThrow(/publication/);
          await settleCollectionReceipt(undefined, root);
          await expect(store.record(receipt)).resolves.toBeUndefined();
          await expect(
            store.findLocal('skills', primary),
          ).resolves.toMatchObject({
            receipt,
          });
        } else {
          const old = {
            ...common,
            family: 'collections',
            hash: 'b'.repeat(64),
            localResourceIds: ['other'],
          };
          await store.record(old);
          const candidate = {
            ...old,
            localResourceIds: [ID],
            hash: 'a'.repeat(64),
          };
          await store.record(candidate, undefined, { revision, localId: ID });
          await expect(
            store.findLocal('collections', ID),
          ).resolves.toBeUndefined();
          await settleCollectionReceipt(revision, root);
          await expect(store.find('collections', 'remote-1')).resolves.toEqual(
            old,
          );
          await store.record(candidate, undefined, { revision, localId: ID });
          await mkdir(join(root, 'collections'));
          const path = join(root, 'collections', `collection-${ID}.json`);
          await writeFile(
            path,
            JSON.stringify({ version: 2, collection: { id: ID, revision } }),
          );
          const recovered = createResourceInstallReceiptsStore(account, root);
          await expect(
            recovered.findLocal('collections', ID),
          ).resolves.toMatchObject({
            accountId: account,
            receipt: { ...candidate, localResourceIds: ['other', ID] },
          });
          await settleCollectionReceipt(undefined, root);
          await settleCollectionReceipt(revision, root);
          await rm(path);
          await expect(
            recovered.findLocal('collections', ID),
          ).resolves.toMatchObject({
            accountId: account,
            receipt: { hash: candidate.hash },
          });
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('Receipt port (SEC-I1 + I-R4.1): under enforcement all three installs reach the daemon; off it the route makes no receipt write or Cloud read, and records the subscription once with the effect, never on a keyed replay, after a delete or for a changed source', async () => {
    const sends: string[] = [];
    const source = {
      remoteId: 'remote-1',
      fetchedAt: '2026-12-20T00:00:00.000Z',
      fromPublicShare: false,
      contentHash: 'a'.repeat(64),
    };
    const collection = { id: ID, sharedSource: source };
    mockAnswer = (op): Promise<unknown> => {
      sends.push(op ?? '');
      if (op === 'core.catalog.entry.import')
        return Promise.resolve({
          kind: 'collection',
          mode: 'install',
          entry: { entryId: `collection:${ID}`, sharedSource: source },
        });
      if (op === 'core.catalog.collection.sharedUpdate.apply')
        return Promise.resolve({ collection, preservedLegacyMcpRefs: false });
      return Promise.resolve({ collection });
    };
    const createRequest = {
      collectionId: 'remote-1',
      createCollection: {
        name: 'Org Kit',
        description: '',
        sharedSource: {
          remoteId: 'remote-1',
          fetchedAt: '2026-12-20T00:00:00.000Z',
          fromPublicShare: false,
        },
      },
      packageRef: { version: 1, digest: `pp:v1:${'a'.repeat(43)}` },
      fromPublicShare: false,
    };

    const install = (): Promise<unknown> =>
      route.installCollectionPackageOnDaemon(createRequest, mockInProcess, {
        failClosed: true,
      });
    const importOnDaemon = route.withDaemonCollectionEntryImport(mockInProcess);
    const send = async (key: string, target?: object): Promise<unknown> =>
      importOnDaemon(importParams(key.repeat(32), target), ctx(callers.window));
    const target = { entryId: `collection:${ID}`, expectedRevision: 'rev-1' };
    mockResourceContextEnabled = true;
    await install();
    await apply();
    await send('a');
    await send('b', target);
    mockReadSource.mockResolvedValueOnce(null);
    await send('c', target);
    expect(sends).toEqual([
      'core.catalog.collection.package.install',
      'core.catalog.collection.sharedUpdate.apply',
      'core.catalog.entry.import',
      'core.catalog.entry.import',
      'core.catalog.entry.import',
    ]);
    expect(mockInProcess).not.toHaveBeenCalled();

    mockResourceContextEnabled = false;
    mockRecordSubscription.mockClear();
    mockRecordResourceInstall.mockRejectedValue(
      new Error('receipt store rejected'),
    );
    mockGetSharedCollection.mockRejectedValue(
      Object.assign(new Error('Service Unavailable'), { status: 503 }),
    );
    mockReadSource.mockResolvedValue(source);
    for (const run of [install, apply])
      await expect(run()).resolves.toMatchObject({ collection: { id: ID } });
    expect(mockRecordResourceInstall).not.toHaveBeenCalled();
    expect(mockGetSharedCollection).not.toHaveBeenCalled();
    expect(mockInProcess).not.toHaveBeenCalled();
    expect(mockRecordSubscription).toHaveBeenCalledTimes(2);
    expect(mockRecordSubscription).toHaveBeenLastCalledWith({
      kind: 'collection',
      remoteId: 'remote-1',
      sourceKind: 'shared',
      contentHash: 'a'.repeat(64),
      localId: ID,
    });

    mockRecordSubscription.mockClear();
    await send('d');
    await send('d');
    expect(mockRecordSubscription).toHaveBeenCalledTimes(1);
    mockReadSource.mockResolvedValue(null);
    await send('e');
    mockReadSource.mockResolvedValue({
      ...source,
      contentHash: 'b'.repeat(64),
    });
    await send('f');
    expect(mockRecordSubscription).toHaveBeenCalledTimes(1);
    expect(mockRecordResourceInstall).not.toHaveBeenCalled();
    expect(mockGetSharedCollection).not.toHaveBeenCalled();
  });
});

describe('the daemon disabled-item policy over the plugin catalog (CAN-9913)', () => {
  const MARKER = 'catalog-read-marker';
  let root = '';

  const saveCatalog = (content: string): void => {
    const staged = join(root, 'plugins-cache.json.tmp');
    fs.writeFileSync(staged, content);
    fs.renameSync(staged, join(root, 'plugins-cache.json'));
  };
  const catalog = (id: string): string =>
    JSON.stringify({
      version: 2,
      lastRefreshed: MARKER,
      marketplaces: [
        { id, name: 'team-tools', plugins: [{ name: 'linter' }] },
        { id: 'other', name: 'Other', plugins: [{ name: 'linter' }] },
      ],
    });
  const plugin = (
    marketplaceId: string,
  ): Parameters<typeof installedItemKey>[0] => ({
    kind: 'plugin',
    marketplaceId,
    pluginName: 'linter',
  });
  const start = (): ReturnType<
    typeof createDataRootInvocableInventoryRuntime
  > =>
    createDataRootInvocableInventoryRuntime({
      dataRoot: root,
      environment: { HOME: root },
      os: 'linux',
    });

  const countCatalogParses = (): (() => number) => {
    const parse = jest.spyOn(JSON, 'parse');
    return () =>
      parse.mock.calls.filter(([text]) => String(text).includes(MARKER)).length;
  };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'inventory-policy-')));
    await writeFile(
      join(root, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: {
          disabledInstalledItems: [installedItemKey(plugin('team-tools'))],
        },
      }),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it('uses the replaced catalog at the next policy check', async () => {
    saveCatalog(catalog('first'));
    const runtime = start();
    const parses = countCatalogParses();

    const policies = await Promise.all([
      runtime.readDisabledPolicy(),
      runtime.readDisabledPolicy(),
    ]);
    policies.push(await runtime.readDisabledPolicy());
    for (const policy of policies) {
      expect(policy.isDisabled(plugin('first'))).toBe(true);
      expect(policy.isDisabled(plugin('other'))).toBe(false);
    }
    expect(parses()).toBe(1);

    saveCatalog(catalog('second'));
    const replaced = await runtime.readDisabledPolicy();
    expect(replaced.isDisabled(plugin('second'))).toBe(true);
    expect(replaced.isDisabled(plugin('first'))).toBe(false);
    expect(parses()).toBe(2);
  });

  it('holds back every plugin while the catalog is damaged, and none of that once it is gone or repaired', async () => {
    const runtime = start();
    saveCatalog(catalog('first'));
    await runtime.readDisabledPolicy();

    saveCatalog('{"version":2,');
    const damaged = await runtime.readDisabledPolicy();
    expect(damaged.isDisabled(plugin('other'))).toBe(true);

    fs.rmSync(join(root, 'plugins-cache.json'));
    const absent = await runtime.readDisabledPolicy();
    expect(absent.isDisabled(plugin('other'))).toBe(false);

    saveCatalog(catalog('first'));
    const repaired = await runtime.readDisabledPolicy();
    expect(repaired.isDisabled(plugin('first'))).toBe(true);
    expect(repaired.isDisabled(plugin('other'))).toBe(false);
  });

  it('applies a preference change with an unchanged catalog', async () => {
    saveCatalog(catalog('first'));
    const runtime = start();
    const parses = countCatalogParses();
    await runtime.readDisabledPolicy();

    await writeFile(
      join(root, 'preferences.json'),
      JSON.stringify({
        version: 1,
        preferences: {
          disabledInstalledItems: [installedItemKey(plugin('Other'))],
        },
      }),
    );
    const changed = await runtime.readDisabledPolicy();
    expect(changed.isDisabled(plugin('other'))).toBe(true);
    expect(changed.isDisabled(plugin('first'))).toBe(false);
    expect(parses()).toBe(1);
  });
});
