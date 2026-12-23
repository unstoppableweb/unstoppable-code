/**
 * CAN-6900: a watcher's background authorization reads local inventories
 * (the plugin catalog, the skill inventory, the agent models file). One that
 * isn't ready is a transient refusal that is retried within a bound; one
 * that won't clear by itself refuses for good with copy naming the cause.
 * Neither is ever a grant, and neither reads as an unknown provenance.
 * CAN-4481: a damaged or newer plugin catalog is read as-is, so it never
 * refuses by itself; a plugin it can't decode is missing.
 * An organization's shared connection is in no local inventory: it is
 * authorized by its organization, so a watcher in that organization arms.
 *
 * CAN-9911 R1: the daemon's resource context guard. Main's policy service and
 * the daemon's copy of its account and membership check answer the same
 * verdicts on the same inputs; the daemon guard checks a local Collection's
 * management on its own workspace context and fails closed when its account
 * epoch moves; core.catalog.entry delete and the management read run it
 * before any effect; and main reads the daemon's typed refusal as its own,
 * recording resource_context_denied.
 *
 * CAN-9911 S-E2: the daemon also serves the entry read and upsert behind the
 * guard and a fence on its own account epoch, declines to main what only main
 * can check, and main's own check before the send is gone (cutover).
 */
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
const loadSkillsMock = jest.fn<SkillsResult, []>();
jest.mock('../../skills/skill-service', () => ({
  loadSkills: (): SkillsResult => loadSkillsMock(),
}));

import { backgroundExecutionDeniedMessage } from '@canopy/desktop-shared/node/background-execution-context';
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
import { bindHookExecutionContexts } from '@canopy/core-runtime/node/w5/workspace-metadata/hook-bindings';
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
  createCanopyDispatcher,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon-services';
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
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import {
  CATALOG_COLLECTION_STORE_GRANT,
  CATALOG_GRANTS,
  CORE_CATALOG_COLLECTION_DUPLICATE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_PACKAGE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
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
import { registerPluginIpcWriteOutageSuite } from '../../plugins/__tests__/plugin-ipc-write-outage-suite';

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

// The resolver loads the plugin inventory lazily, and that module graph is
// most of Electron main. Load it once here, under its own timeout, so the
// first case's 5 s budget measures the resolver and not a cold module load.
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

// First: it loads main's real plugin handlers before any test here mocks.
registerPluginIpcWriteOutageSuite();

describe('a watcher authorization inventory that is not ready (CAN-6900)', () => {
  const subjectNameMatcher: unknown = expect.any(String);

  it('a damaged catalog is read as-is: a plugin it cannot decode is missing, never a grant', async () => {
    writeData(
      'plugins-cache.json',
      JSON.stringify({
        version: 2,
        lastRefreshed: '2026-11-18T00:00:00Z',
        marketplaces: [null, { id: 'market', plugins: 'wrong' }],
      }),
    );
    await expect(
      createBackgroundCapabilityResolver(grant)(pluginSelected),
    ).resolves.toEqual({
      allow: false,
      reason: 'missing-dependency',
      subject: { kind: 'plugin', name: subjectNameMatcher },
    });
  });

  it('a catalog a newer build wrote is read as-is rather than refused', async () => {
    writeData(
      'plugins-cache.json',
      JSON.stringify({
        version: 3,
        lastRefreshed: '2026-11-18T00:00:00Z',
        marketplaces: [],
      }),
    );
    await expect(
      createBackgroundCapabilityResolver(grant)(pluginSelected),
    ).resolves.toEqual({
      allow: false,
      reason: 'missing-dependency',
      subject: { kind: 'plugin', name: subjectNameMatcher },
    });
  });

  it('a skill inventory that failed to load is retried', async () => {
    loadSkillsMock.mockReturnValue({ success: false, error: 'busy' });
    await expect(
      createBackgroundCapabilityResolver(grant)(skillSelected),
    ).resolves.toEqual(notReady);
  });

  it('an Agent core-daemon cannot read yet is retried, and its answer, never agent-models.json, decides (CAN-9909)', async () => {
    const routeModule =
      await import('../../canopy-runtime/daemon-agent-definitions-route');
    const get = jest.fn(
      (): Promise<{ agent: object | null }> =>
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
      // A daemon that can't answer (down, or its file unreadable) is retried.
      await expect(
        createBackgroundCapabilityResolver(grant)({ model: 'agent_model_a' }),
      ).resolves.toEqual(notReady);
      expect(get).toHaveBeenCalledWith({
        id: 'agent_model_a',
        resourceContextEnabled: false,
      });

      // Main never reads the file itself: a torn local file changes nothing
      // once the daemon answers.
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
  it('a newer-build refusal is not retried', async () => {
    expect(backgroundExecutionDeniedMessage('plugin-catalog-newer')).toBe(
      "The plugin catalog was written by a newer version of the app, so this didn't run. Update the app to run it.",
    );
    const decide = jest.fn(
      (): Promise<ResourceContextDecision> =>
        Promise.resolve({ allow: false, reason: 'plugin-catalog-newer' }),
    );
    const sleep = jest.fn((): Promise<void> => Promise.resolve());
    await expect(retryTransientAuthorization(decide, sleep)).resolves.toEqual({
      allow: false,
      reason: 'plugin-catalog-newer',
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

  it('a catalog still damaged after the budget is damaged, and refuses for good', async () => {
    await expect(
      retryTransientAuthorization(
        () =>
          Promise.resolve({
            allow: false,
            reason: 'plugin-catalog-damaged',
            transient: true,
          }),
        () => Promise.resolve(),
      ),
    ).resolves.toEqual({ allow: false, reason: 'plugin-catalog-damaged' });
    expect(backgroundExecutionDeniedMessage('plugin-catalog-damaged')).toBe(
      "The plugin catalog is damaged, so this didn't run.",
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

  /**
   * CAN-4413: a hook save the daemon serves binds new chat and pipeline actions
   * to a context Electron main captured and sent. That context grants nothing:
   * a pipeline hook is authorized again at launch against the workspace's
   * persisted owner (hook-pipeline.ts startReservedInvocation), so one bound
   * to another organization never starts. The daemon binds with core-runtime's
   * binder, which must bind exactly as main's does.
   */
  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const ORG_B = '22222222-2222-4222-8222-222222222222';

  /** A bundled pipeline: the system owns it, so only the context decides. */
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

    it('A1 refuses a pipeline hook bound to another organization', async () => {
      await expect(
        authorizeBackgroundExecution(`org:${ORG_B}`, BUNDLED, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        }),
      ).resolves.toEqual({ allow: false, reason: 'context-mismatch' });
    });

    it("A2 refuses one bound to Personal in an organization's project", async () => {
      await expect(
        authorizeBackgroundExecution('personal', BUNDLED, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        }),
      ).resolves.toEqual({ allow: false, reason: 'context-mismatch' });
    });

    it('A3 refuses a context that does not parse', async () => {
      await expect(
        authorizeBackgroundExecution('organization:not-a-uuid', BUNDLED, {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        }),
      ).resolves.toEqual({ allow: false, reason: 'unsupported-target' });
    });

    it("A4 passes the owner check when bound to the project's own organization", async () => {
      // The resource policy decides the rest; the owner check is what a bound
      // context can change, and here it neither mismatches nor fails to parse.
      const decision = await authorizeBackgroundExecution(
        `org:${ORG_A}`,
        BUNDLED,
        {
          projectId: 'golden-ws',
          worktreeId: 'golden-wt',
        },
      );
      expect(decision).not.toEqual({
        allow: false,
        reason: 'context-mismatch',
      });
      expect(decision).not.toEqual({
        allow: false,
        reason: 'unsupported-target',
      });
    });
  });

  describe('one hook binding, two hosts (CAN-9242)', () => {
    /*
     * CAN-9242: Electron main and the daemon run the same core-runtime
     * settings command and differ only in how each captures the execution
     * context. The same saves go through both captures and must store the same
     * hooks; neither host keeps its own binder or hook-map converter.
     */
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

    it("B1 stores the same bindings through main's capture and the daemon's", async () => {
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
      for (const { view, change, stored } of changes) {
        const main = await save(captureDesktopHookExecutionContext, view, {
          change,
        });
        const daemon = await save(captureDaemonHookExecutionContext, view, {
          change,
          hostExecutionContext: CONTEXT,
        });
        expect(main).toEqual(stored);
        expect(daemon).toEqual(main);
      }
    });

    it('B2 keeps an enabled action bound and binds only new ones', () => {
      expect(
        bindHookExecutionContexts(
          normalizeHookInputMap(next()),
          enabled,
          CONTEXT,
        ),
      ).toEqual(bound);
    });

    it('B3 refuses the same unstorable hook actions on both hosts', () => {
      // The daemon's guard, composed as apps/core-daemon/src/canopy-json-source.ts composes it.
      const daemonGuard = createWorkspaceConfigNormalizer({
        normalizeHookInputMap: desktopNormalizeHookInputMap,
        normalizePluginSelections,
        isChatTabPluginSelections,
      }).isStoredHookAction;
      const unstorable = [
        { type: 'chat', prompt: '   ' },
        { type: 'chat', prompt: 'p', model: 7 },
      ];
      const refusal = (save: () => unknown): unknown => {
        try {
          save();
        } catch (error) {
          return error;
        }
        return undefined;
      };
      for (const guard of [isStoredHookAction, daemonGuard]) {
        for (const action of unstorable)
          expect(
            refusal(() =>
              hooksChange(
                {
                  kind: 'replace',
                  hooks: { worktree_created: [action as never] },
                },
                guard,
              ),
            ),
          ).toMatchObject({
            reason: 'invalid-request',
            message: 'A hook action is not valid.',
          });
        expect(
          hooksChange({ kind: 'replace', hooks: next() as never }, guard),
        ).toEqual({ kind: 'replace', hooks: next() });
      }
    });

    it('R1 main keeps no hook binder or hook-map converter of its own', () => {
      const mainRoot = path.join(__dirname, '..', '..');
      const sources: string[] = [];
      const walk = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name !== '__tests__') walk(file);
          } else if (/\.tsx?$/.test(entry.name)) sources.push(file);
        }
      };
      walk(mainRoot);
      const copies = sources.filter((file) =>
        /function\s+(bindHook\w*|bindEnabledHookContexts|hookMap|hooksChange)\b/.test(
          fs.readFileSync(file, 'utf8'),
        ),
      );
      expect(copies.map((file) => path.relative(mainRoot, file))).toEqual([]);
      expect(
        fs.readFileSync(
          path.join(mainRoot, 'lib', 'workspace-guarded-host.ts'),
          'utf8',
        ),
      ).toContain(
        "from '@canopy/core-runtime/node/w5/workspace-metadata/hook-change'",
      );
    });
  });
});

const ORG_A = '6f1c2a3e-1111-4a2b-8c3d-000000000001';
const ORG_B = '6f1c2a3e-2222-4a2b-8c3d-000000000002';
const ORG_P = '6f1c2a3e-3333-4a2b-8c3d-000000000003';
const ORG: WorkspaceContext = { kind: 'organization', organizationId: ORG_A };
/** Execution-engine's policy core, as the daemon's ports pass it in. */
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

  it('pins both copies to the same verdict on every input', async () => {
    let rows = 0;
    const verdicts = new Set<string>();
    for (const [, account] of Object.entries(accounts))
      for (const [, owner] of Object.entries(owners))
        for (const [, provenance] of Object.entries(provenances))
          for (const [, invocation] of Object.entries(invocations))
            for (const [, selected] of Object.entries(selections))
              for (const epochMoved of [false, true]) {
                const input = {
                  resource: {
                    owner,
                    ...(provenance && { provenance }),
                    subject: { kind: 'plugin', name: ' Team\u0007kit ' },
                  },
                  invocation: { ...invocation, context: selected },
                } as ResourceContextInput;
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
                expect({ input, epochMoved, daemon }).toEqual({
                  input,
                  epochMoved,
                  daemon: main,
                });
                verdicts.add(main.allow ? 'allow' : (main.reason ?? ''));
                rows += 1;
              }
    expect(rows).toBe(4 * 6 * 5 * 5 * 2 * 2);
    // The table reaches every reason, not just one verdict.
    expect([...verdicts]).toEqual(
      expect.arrayContaining([
        'allow',
        'access-removed',
        'context-mismatch',
        'unknown-provenance',
        'unsupported-target',
      ]),
    );
  });

  it('pins the verdicts a membership change makes', () => {
    const local = { type: 'user', id: 'local', name: null };
    const of = (
      owner: unknown,
      account: ResourceContextAccount,
      selected: WorkspaceContext,
      provenance?: InstallReceipt,
    ): unknown =>
      decideAccountResourceContext(
        policy,
        {
          resource: { owner, ...(provenance && { provenance }) },
          invocation: { mode: 'foreground', context: selected },
        },
        account,
        selected,
        false,
      );
    expect(of(local, accounts.strict, PERSONAL_WORKSPACE_CONTEXT)).toEqual({
      allow: true,
    });
    expect(of(owners.departed, accounts.strict, ORG)).toEqual({
      allow: false,
      reason: 'access-removed',
    });
    expect(of(owners.member, accounts.outage, ORG)).toEqual({
      allow: false,
      reason: 'access-removed',
    });
    expect(
      of(
        owners.member,
        accounts.strict,
        PERSONAL_WORKSPACE_CONTEXT,
        provenances.member,
      ),
    ).toEqual({ allow: false, reason: 'context-mismatch' });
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
      /** The account main last synced to the daemon's context. */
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
    });
  };
  const refused = (byPolicy: boolean, reason: string): object => ({
    name: 'ResourceContextRefusal',
    message: `Resource unavailable (${reason})`,
    reason,
    policy: byPolicy,
  });

  it('allows a local Collection in Personal and a member organization install in its organization', async () => {
    await expect(guard().assertLocalCollectionManagement(ID)).resolves.toBe(
      undefined,
    );
    await expect(
      guard({
        snapshots: [snapshot(1, ORG)],
        findReceipt: () =>
          Promise.resolve({ accountId: 'acct-1', receipt: receipt(ORG) }),
      }).assertLocalCollectionManagement(ID),
    ).resolves.toBe(undefined);
  });

  it('declines to main before main ever synced the context, and checks nothing when organization projects are off', async () => {
    const findReceipt = jest.fn();
    await expect(
      guard({
        snapshots: [snapshot(0)],
        findReceipt,
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    await expect(
      guard({
        available: false,
        snapshots: [snapshot(1, ORG)],
        findReceipt,
      }).assertLocalCollectionManagement(ID),
    ).resolves.toBe(undefined);
    expect(findReceipt).not.toHaveBeenCalled();
  });

  it('declines to main while custody is absent or still on another account, and keeps a custody outage fail-closed', async () => {
    const findReceipt = jest.fn(() =>
      Promise.resolve({ accountId: 'acct-1', receipt: receipt(ORG) }),
    );
    const declined = { payload: { kind: 'capability_unavailable' } };
    // Context ready for acct-1 while custody is not provisioned yet.
    await expect(
      guard({
        snapshots: [snapshot(1, ORG)],
        account: () => Promise.resolve({ status: 'ok', entry: null }),
        findReceipt,
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(declined);
    // Context ready for acct-1 while custody still holds the previous account.
    await expect(
      guard({
        snapshots: [snapshot(1, ORG)],
        account: () =>
          Promise.resolve({
            status: 'ok',
            entry: { ...entry(['resource-context-v1']), accountId: 'acct-0' },
          }),
        findReceipt,
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(declined);
    // Context synced signed out while custody still holds an account.
    await expect(
      guard({ synced: null, findReceipt }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(declined);
    expect(findReceipt).not.toHaveBeenCalled();
    // A real custody outage stays a refusal, never a decline.
    await expect(
      guard({
        snapshots: [snapshot(1, ORG)],
        account: () => Promise.resolve({ status: 'unavailable', entry: null }),
        findReceipt,
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(false, 'access-removed'));
    // Signed out on both sides is coherent: the policy decides.
    await expect(
      guard({
        synced: null,
        account: () => Promise.resolve({ status: 'ok', entry: null }),
      }).assertLocalCollectionManagement(ID),
    ).resolves.toBe(undefined);
  });

  it('fails closed when its own account epoch moves while it reads the account', async () => {
    await expect(
      guard({
        snapshots: [snapshot(1), snapshot(2)],
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(true, 'access-removed'));
  });

  it('keeps the account epoch refusal when custody would decline to main', async () => {
    const findReceipt = jest.fn();
    for (const custody of [null, 'acct-0']) {
      await expect(
        guard({
          snapshots: [snapshot(1), snapshot(2)],
          account: () =>
            Promise.resolve({
              status: 'ok',
              entry:
                custody === null
                  ? null
                  : { ...entry(['resource-context-v1']), accountId: custody },
            }),
          findReceipt,
        }).assertLocalCollectionManagement(ID),
      ).rejects.toMatchObject(refused(true, 'access-removed'));
    }
    expect(findReceipt).not.toHaveBeenCalled();
  });

  it("establishes a same-account membership gain with the daemon's own refresh before a terminal membership denial", async () => {
    // Custody's membership list predates an accepted invitation to ORG_A.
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
    // The daemon's probe applied the gain: the management check passes.
    await expect(run('applied', true)).resolves.toBe(undefined);
    await expect(run('superseded', true)).resolves.toBe(undefined);
    // A verified membership list without it stays a terminal denial.
    await expect(run('applied', false)).rejects.toMatchObject(
      refused(true, 'access-removed'),
    );
    // A rejected or forbidden credential stays a terminal denial.
    for (const outcome of ['unauthenticated', 'forbidden'])
      await expect(run(outcome, true)).rejects.toMatchObject(
        refused(true, 'access-removed'),
      );
    // Freshness unknown: main checks the call itself.
    for (const outcome of ['offline', 'unavailable', 'stale-probe'])
      await expect(run(outcome, true)).rejects.toMatchObject(declined);
    // Custody moved to another account during the refresh: main checks.
    await expect(
      run('applied', true, [snapshot(1, ORG)], 'acct-2'),
    ).rejects.toMatchObject(declined);
    // The account epoch moved during the refresh: refused, never declined.
    for (const outcome of ['applied', 'offline'])
      await expect(
        run(outcome, true, [
          snapshot(1, ORG),
          snapshot(1, ORG),
          snapshot(2, ORG),
        ]),
      ).rejects.toMatchObject(refused(true, 'access-removed'));
    // The selection moved during the refresh.
    await expect(
      run('applied', true, [
        snapshot(1, ORG),
        snapshot(1, ORG),
        snapshot(1, PERSONAL_WORKSPACE_CONTEXT, 4),
      ]),
    ).rejects.toMatchObject(refused(false, 'context-mismatch'));
  });

  it('declines to main when the refresh answers an invalid snapshot or anything unknown, never a denial on stale custody (R1 review)', async () => {
    const stale = { ...entry(['resource-context-v1']), organizations: [] };
    for (const outcome of ['invalid-snapshot', 'no-key', 'inactive', 'new'])
      await expect(
        guard({
          snapshots: [snapshot(1, ORG)],
          account: () => Promise.resolve({ status: 'ok', entry: stale }),
          findReceipt: () =>
            Promise.resolve({ accountId: 'acct-1', receipt: receipt(ORG) }),
          refresh: () => Promise.resolve({ outcome }),
        }).assertLocalCollectionManagement(ID),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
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
    // A custody outage is strict and knows no membership.
    await expect(
      guard({
        snapshots: [snapshot(1, ORG)],
        account: () => Promise.reject(new Error('vault locked')),
        findReceipt: () =>
          Promise.resolve({ accountId: 'acct-1', receipt: receipt(ORG) }),
      }).assertLocalCollectionManagement(ID),
    ).rejects.toMatchObject(refused(false, 'access-removed'));
  });
});

describe('CAN-9911 R1: core.catalog.entry runs the daemon guard before any effect', () => {
  let root: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'canopy-r1-')));
    await mkdir(join(root, 'collections'), { recursive: true });
    await writeFile(
      join(root, 'collections', `collection-${ID}.json`),
      JSON.stringify({
        version: 2,
        collection: {
          revision: 'rev-1',
          id: ID,
          name: 'Team kit',
          description: '',
          skills: [],
          plugins: [],
          mcpServers: [],
          updatedAt: '2026-12-13T10:00:00.000Z',
        },
      }),
    );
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
  const compose = (
    read: () => Promise<unknown>,
    custody: (record: object) => object | null = (record) => record,
    refresh: () => Promise<object> = () =>
      Promise.resolve({ outcome: 'applied' }),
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
  const stored = (): Promise<string> =>
    readFile(join(root, 'collections', `collection-${ID}.json`), 'utf8');
  const manage = (daemon: Daemon): Promise<unknown> =>
    daemon.query(
      'core.catalog.entry.get',
      { kind: 'collection', read: 'management', entryId: `collection:${ID}` },
      { caller: peer },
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
      await store.syncAccount(sync);
      await store.set(ORG);
      await writeFile(
        join(root, 'resource-install-receipts.json'),
        JSON.stringify({ version: 1, byAccount: { 'acct-1': [receipt(ORG)] } }),
      );
      const declined = { payload: { kind: 'capability_unavailable' } };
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
    // Main synced the accepted invitation's organization; custody has not.
    await store.syncAccount(sync);
    await store.set(ORG);
    await writeFile(
      join(root, 'resource-install-receipts.json'),
      JSON.stringify({ version: 1, byAccount: { 'acct-1': [receipt(ORG)] } }),
    );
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
    await store.syncAccount(sync);
    await store.set(ORG);
    await writeFile(
      join(root, 'resource-install-receipts.json'),
      JSON.stringify({ version: 1, byAccount: { 'acct-1': [receipt(ORG)] } }),
    );
    await expect(
      daemon.query(
        'core.catalog.entry.get',
        { kind: 'collection', read: 'management', entryId: `collection:${ID}` },
        { caller: peer, signal: caller.signal },
      ),
    ).rejects.toBeDefined();
    expect(seen?.aborted).toBe(true);
    await expect(stored()).resolves.toContain('rev-1');
  });

  it('refuses a stale account epoch, deleting nothing, while custody is still on the previous account', async () => {
    let onRead = (): Promise<unknown> => Promise.resolve();
    const { daemon, store } = compose(
      () => onRead(),
      (record) => ({ ...record, accountId: 'acct-0' }),
    );
    await store.syncAccount(sync);
    await store.set(ORG);
    await writeFile(
      join(root, 'resource-install-receipts.json'),
      JSON.stringify({ version: 1, byAccount: { 'acct-1': [receipt(ORG)] } }),
    );
    // The account changes while the guard reads custody.
    onRead = (): Promise<unknown> => store.syncAccount(sync);
    await expect(remove(daemon, 'e'.repeat(32))).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.entryUnreadable',
        message: 'Resource unavailable (access-removed)',
      },
    });
    await expect(stored()).resolves.toContain('rev-1');
  });

  it('refuses an organization install in Personal and a stale account epoch, deleting nothing, and declines before any sync', async () => {
    let onRead = (): Promise<unknown> => Promise.resolve();
    const { daemon, store } = compose(() => onRead());
    await expect(remove(daemon, 'a'.repeat(32))).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
    await store.syncAccount(sync);
    await writeFile(
      join(root, 'resource-install-receipts.json'),
      JSON.stringify({ version: 1, byAccount: { 'acct-1': [receipt(ORG)] } }),
    );
    await expect(
      daemon.query(
        'core.catalog.entry.get',
        { kind: 'collection', read: 'management', entryId: `collection:${ID}` },
        { caller: peer },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.entryUnreadable',
        message: 'Resource unavailable (context-mismatch)',
      },
    });
    await store.set(ORG);
    // The account changes while the guard reads custody.
    onRead = (): Promise<unknown> => store.syncAccount(sync);
    await expect(remove(daemon, 'b'.repeat(32))).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.entryUnreadable',
        message: 'Resource unavailable (access-removed)',
      },
    });
    await expect(stored()).resolves.toContain('rev-1');
    onRead = (): Promise<unknown> => Promise.resolve();
    await expect(remove(daemon, 'c'.repeat(32))).resolves.toMatchObject({
      deleted: true,
    });
  });
});

describe('CAN-9911 R1: main reads the daemon guard refusal as its own', () => {
  const mockRecord = jest.fn();
  const mockInProcess = jest.fn();
  let mockRefusal: Error;
  // The route's own copy of the client error class.
  let ClientError: typeof CanopyClientError;
  let withDelete: typeof EntryRouteModule.withDaemonCollectionEntryDelete;

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../../observability', () => ({
      getObservabilityService: (): object => ({
        recordSessionDiagnostic: mockRecord,
      }),
    }));
    jest.doMock('../../collections/collection-store', () => ({
      readCollectionSharedSource: (): Promise<null> => Promise.resolve(null),
      noteCollectionEntryDeleteInDaemon: jest.fn(),
    }));
    jest.doMock('../../lib/daemon-mcp-curated-route', () => ({
      selectDaemonMcpCurated: (): boolean => true,
      daemonHostPlatform: (): string => 'linux',
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: (): string => '/data',
      isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): object => ({
        isLatched: (): boolean => false,
        setConsumerEnabled: jest.fn(),
        noteFallback: jest.fn(),
      }),
    }));
    jest.doMock('../../canopy-runtime/daemon-routable-caller', () => ({
      isDaemonRoutableCaller: (): boolean => true,
      isDaemonRoutableWindowCaller: (): boolean => false,
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<object> =>
        Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' }),
      getElectronDaemonConnections: (): object => ({
        get: (): Promise<object> =>
          Promise.resolve({
            client: {
              manifest: { has: (): boolean => true },
              signal: new AbortController().signal,
              instruction: (): Promise<never> => Promise.reject(mockRefusal),
            },
          }),
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      ({ withDaemonCollectionEntryDelete: withDelete } =
        await import('../../canopy-runtime/daemon-collection-entry-route'));
    });
  });
  afterAll(() => {
    jest.resetModules();
  });

  const call = async (key: string): Promise<unknown> =>
    withDelete(mockInProcess)(
      {
        kind: 'collection',
        entryId: `collection:${ID}`,
        expectedRevision: 'rev-1',
        _meta: { idempotencyKey: key },
      } as never,
      { caller: { grants: [] }, signal: new AbortController().signal } as never,
    );

  it('answers entryUnreadable, records a policy denial once and never runs the delete in process', async () => {
    mockRefusal = new ClientError({
      kind: 'permission_denied',
      code: 'core.catalog.entryUnreadable',
      message: 'Resource unavailable (context-mismatch)',
      retry: { kind: 'never' },
    });
    await expect(call('d'.repeat(32))).rejects.toMatchObject({
      payload: { code: 'core.catalog.entryUnreadable' },
    });
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'resource_context_denied',
        sessionKey: 'resource-context-policy',
        reason: 'context-mismatch',
      }),
    );
    mockRefusal = new ClientError({
      kind: 'failed_precondition',
      code: 'core.catalog.entryUnreadable',
      message: 'Resource unavailable (receipt-unreadable)',
      retry: { kind: 'never' },
    });
    await expect(call('e'.repeat(32))).rejects.toMatchObject({
      payload: { code: 'core.catalog.entryUnreadable' },
    });
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockInProcess).not.toHaveBeenCalled();
  });
});

describe('CAN-9911 S-E2: the daemon guard on a Collection entry read or write', () => {
  const at = (
    accountEpoch: number,
    context: WorkspaceContext = PERSONAL_WORKSPACE_CONTEXT,
  ): CoreWorkspaceContextSnapshot => ({
    context,
    revision: 3,
    organizations: [],
    accountEpoch,
  });
  const guard = (
    snapshots: CoreWorkspaceContextSnapshot[],
    installed = false,
  ): ReturnType<typeof createDaemonResourceContextGuard> =>
    createDaemonResourceContextGuard({
      policy,
      context: {
        get: () =>
          Promise.resolve(
            (snapshots.length > 1 ? snapshots.shift() : snapshots[0]) ?? at(1),
          ),
        organizationProjectsAvailable: () => true,
        accountId: () => 'acct-1',
      },
      account: () =>
        Promise.resolve({
          status: 'ok',
          entry: entry(['resource-context-v1']),
        }),
      findReceipt: () =>
        Promise.resolve(
          installed
            ? {
                accountId: 'acct-1',
                receipt: receipt(PERSONAL_WORKSPACE_CONTEXT),
              }
            : undefined,
        ),
      refresh: () => Promise.resolve({ outcome: 'applied' }),
    });

  it('declines an installed Collection to main, whose hosted share main re-reads', async () => {
    await expect(
      guard([at(1)], true).assertLocalCollectionEntry(ID),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
  });

  it('fences the call: its check refuses once the account epoch or selection moved', async () => {
    const still = await guard([at(1)]).assertLocalCollectionEntry(ID);
    await expect(still()).resolves.toBe(undefined);
    const epoch = await guard([at(1), at(1), at(2)]).assertLocalCollectionEntry(
      ID,
    );
    await expect(epoch()).rejects.toMatchObject({
      name: 'ResourceContextRefusal',
      reason: 'access-removed',
      policy: true,
    });
    const moved = await guard([
      at(1),
      at(1),
      at(1, ORG),
    ]).assertLocalCollectionEntry(ID);
    await expect(moved()).rejects.toMatchObject({
      reason: 'context-mismatch',
      policy: false,
    });
  });
});

describe('CAN-9911 S-E2: core.catalog.entry read and upsert on the daemon under enforcement', () => {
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
  const services: OperationService[] = [];
  afterEach(() => {
    for (const service of services.splice(0)) service.close();
  });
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
  type Daemon = CanopyDispatcher<
    typeof CORE_CATALOG_COLLECTION_QUERY_DEFINITIONS,
    Pick<
      typeof CORE_CATALOG_COLLECTION_INSTRUCTION_DEFINITIONS,
      'core.catalog.entry.delete' | 'core.catalog.entry.upsert'
    >,
    Record<never, never>
  >;
  const compose = async (): Promise<{
    daemon: Daemon;
    store: DaemonWorkspaceContextStore;
  }> => {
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
        read: (): Promise<object> =>
          Promise.resolve({ kind: 'ok', document: { record } }),
      },
      refresher: {
        refresh: (): Promise<object> => Promise.resolve({ outcome: 'applied' }),
      },
    } as unknown as DaemonCloudAccountServices;
    // The daemon's installed catalog, which resolves the skill member too.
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
        pluginReads,
      }).handlers,
    } as never) as unknown as Daemon;
    const store = workspaceContextStoreOf(workspaceContext);
    if (!store) throw new Error('The context module has no store.');
    await store.syncAccount({
      accountId: 'acct-1',
      personalOrganizationId: ORG_P,
      organizations: [{ id: ORG_A, name: 'A', role: 'MEMBER' as const }],
      organizationProjectsAvailable: true,
    });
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
  const remove = (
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
  const declined = { payload: { kind: 'capability_unavailable' } };
  const stored = (): Promise<string> => readFile(file(), 'utf8');

  it('serves a local Collection in Personal: its entry read, a replace and a create', async () => {
    const { daemon } = await compose();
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
    const { daemon } = await compose();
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
    const { daemon, store } = await compose();
    onList = (): Promise<unknown> =>
      store.syncAccount({
        accountId: 'acct-1',
        personalOrganizationId: ORG_P,
        organizations: [{ id: ORG_A, name: 'A', role: 'MEMBER' as const }],
        organizationProjectsAvailable: true,
      });
    await expect(upsert(daemon, 'e'.repeat(32))).rejects.toMatchObject({
      payload: {
        kind: 'permission_denied',
        code: 'core.catalog.entryUnreadable',
        message: 'Resource unavailable (access-removed)',
      },
    });
    await expect(stored()).resolves.toContain('"rev-1"');
  });

  it('refuses the stored bytes modes and declines a shared source to main, deleting nothing (cutover)', async () => {
    const { daemon } = await compose();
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
      remove(daemon, 'f'.repeat(32), {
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
      remove(daemon, '0'.repeat(32), { expectedRevision: 'rev-1' }),
    ).rejects.toMatchObject(declined);
    await expect(stored()).resolves.toContain('"rev-1"');
  });
});

describe('CAN-9911 S-E2: main sends the entry write and read to the daemon with no check of its own', () => {
  const mockInProcess = jest.fn();
  const mockNoted = jest.fn();
  let mockAnswer: () => Promise<unknown>;
  let ClientError: typeof CanopyClientError;
  let route: typeof EntryRouteModule;

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock('../../observability', () => ({
      getObservabilityService: (): object => ({
        recordSessionDiagnostic: jest.fn(),
      }),
    }));
    jest.doMock('../../collections/collection-store', () => ({
      // Main's former check refuses: the cutover never asks it.
      checkCollectionEntryBeforeDaemon: (): Promise<object> =>
        Promise.resolve({ refused: true }),
      readCollectionSharedSource: (): Promise<null> => Promise.resolve(null),
      noteCollectionEntryDeleteInDaemon: jest.fn(),
      noteCollectionEntryWriteInDaemon: mockNoted,
    }));
    jest.doMock('../../lib/daemon-mcp-curated-route', () => ({
      selectDaemonMcpCurated: (): boolean => true,
      daemonHostPlatform: (): string => 'linux',
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: (): string => '/data',
      isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): object => ({
        isLatched: (): boolean => false,
        setConsumerEnabled: jest.fn(),
        noteFallback: jest.fn(),
      }),
    }));
    jest.doMock('../../canopy-runtime/daemon-routable-caller', () => ({
      isDaemonRoutableCaller: (): boolean => true,
      isDaemonRoutableWindowCaller: (): boolean => false,
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<object> =>
        Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' }),
      getElectronDaemonConnections: (): object => ({
        get: (): Promise<object> =>
          Promise.resolve({
            client: {
              manifest: { has: (): boolean => true },
              signal: new AbortController().signal,
              query: (): Promise<unknown> => mockAnswer(),
              instruction: (): Promise<unknown> => mockAnswer(),
            },
          }),
      }),
    }));
    await jest.isolateModulesAsync(async () => {
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      route =
        await import('../../canopy-runtime/daemon-collection-entry-route');
    });
  });
  afterAll(() => {
    jest.resetModules();
  });
  const context = {
    caller: { grants: [] },
    signal: new AbortController().signal,
  } as never;
  const answer = { entry: { entryId: `collection:${ID}`, name: 'Kit' } };
  const params = {
    kind: 'collection',
    entryId: null,
    expectedRevision: null,
    name: 'Kit',
    description: '',
    members: { skills: [], plugins: [], mcpServers: [] },
    sharedRevision: null,
    _meta: { idempotencyKey: 'a'.repeat(32) },
  } as never;

  it('answers an upsert the daemon wrote, notes the inventory, and runs one in process only when declined', async () => {
    mockAnswer = (): Promise<unknown> => Promise.resolve(answer);
    await expect(
      route.withDaemonCollectionEntryUpsert(mockInProcess)(params, context),
    ).resolves.toEqual(answer);
    expect(mockNoted).toHaveBeenCalledTimes(1);
    expect(mockInProcess).not.toHaveBeenCalled();
    mockAnswer = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'This Collection operation runs in the desktop app.',
          retry: { kind: 'never' },
        }),
      );
    mockInProcess.mockResolvedValue(answer);
    await expect(
      route.withDaemonCollectionEntryUpsert(mockInProcess)(params, context),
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
        context,
      ),
    ).resolves.toEqual(management);
    mockAnswer = (): Promise<unknown> =>
      Promise.resolve({ read: 'entry', ...answer });
    await expect(
      get(
        { kind: 'collection', read: 'entry', entryId: `collection:${ID}` },
        context,
      ),
    ).resolves.toEqual({ read: 'entry', ...answer });
    expect(mockInProcess).not.toHaveBeenCalled();
  });
});

/**
 * CAN-9913 evict8: a call from this computer's own window (window IPC or the
 * main surface's relay) to the Collection entry read, upsert, delete or
 * duplicate refuses `unavailable` when the daemon can't take it (latched,
 * host setup or dial failed, another data root, a lapsed lease), never
 * running the op in process; the refusal passes each op's own error contract
 * through the dispatcher. The App Advisor relay and a duplicate without
 * `failClosed` keep the in-process fallback, as do an unadvertised op and a
 * `capability_unavailable` decline.
 */
describe('CAN-9913 evict8: Collection entries fail closed for this computer’s windows', () => {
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
    // The real window and relay caller checks, not an earlier suite's mock.
    jest.dontMock('../../canopy-runtime/daemon-routable-caller');
    jest.doMock('../../observability', () => ({
      getObservabilityService: (): object => ({
        recordSessionDiagnostic: jest.fn(),
      }),
    }));
    jest.doMock('../../collections/collection-store', () => ({
      readCollectionSharedSource: mockReadSource,
      noteCollectionEntryDeleteInDaemon: mockNoteDelete,
      noteCollectionEntryWriteInDaemon: jest.fn(),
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
    // The route loads its receipt responder on first use, after the isolated
    // registry above is gone, so that whole module graph loads again. Load it
    // here, under this hook's own timeout, so the first receipt case doesn't
    // spend its budget on a cold module load.
    await import('../../canopy-runtime/collection-receipt-responder');
  }, 60_000);
  afterAll(() => {
    jest.resetModules();
  });

  const client = (): object => ({
    manifest: { has: (): boolean => mockAdvertised },
    openStream: () =>
      Promise.resolve({
        onFrame: () => () => undefined,
        close: jest.fn(),
      }),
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
    mockInProcess.mockReset().mockResolvedValue({ inProcess: true });
    mockReadSource.mockReset().mockResolvedValue(null);
    mockNoteDelete.mockReset();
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

  // Main's window IPC caller, its main surface relay, and App Advisor's relay.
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
  it.each(cases)(
    'a %s’s %s refuses unavailable on %s, never in process',
    async (who, op, outage) => {
      outages[outage]();
      const error = await ops[op](callers[who]).catch((e: unknown) => e);
      const payload = {
        kind: 'unavailable',
        message: "The app's background service isn't available. Try again.",
        retry: { kind: retry[op] },
      };
      expect(error).toMatchObject({ payload });
      expect((error as { payload: object }).payload).toEqual(payload);
      // The dispatcher keeps it: the op's own error contract admits it.
      expect(translate(definitions[op] as never, error).payload).toEqual(
        payload,
      );
      expect(mockInProcess).not.toHaveBeenCalled();
      // A delete reads its source only once a session was taken (a lapsed
      // lease answers the send), and notes no removal for a call never admitted.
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
    mockAnswer = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'This Collection operation runs in the desktop app.',
          retry: { kind: 'never' },
        }),
      );
    await expect(
      ops['core.catalog.entry.delete'](callers.window),
    ).resolves.toEqual({ inProcess: true });
    expect(mockInProcess).toHaveBeenCalledTimes(2);
  });

  it('a window’s sent delete whose reply is lost keeps its existing answer', async () => {
    mockAnswer = (): Promise<unknown> =>
      Promise.reject(markUnreachable(new Error('gone'), 'connect_timeout'));
    const error = await ops['core.catalog.entry.delete'](callers.window).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect((error as { message: string }).message).toContain(
      'stopped before it answered',
    );
    expect(mockReadSource).toHaveBeenCalledTimes(1);
    expect(mockNoteDelete).toHaveBeenCalledTimes(1);
    expect(mockInProcess).not.toHaveBeenCalled();
  });

  const leaseExpired = (): Promise<never> =>
    Promise.reject(
      new ClientError({
        kind: 'not_found',
        message: 'The client lease expired.',
        retry: { kind: 'never' },
      }),
    );
  it('a window’s delete whose lease expired after admission may have run: its same-key replay confirms the removal', async () => {
    // Its own key: no earlier test's unknown outcome; the source reads once.
    const key = 'e'.repeat(32);
    const source = { shareId: 'share-1' };
    mockReadSource.mockResolvedValueOnce(source);
    mockAnswer = leaseExpired;
    const error = await ops['core.catalog.entry.delete'](
      callers.window,
      key,
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect((error as { message: string }).message).toContain(
      'stopped before it answered',
    );
    expect(mockNoteDelete).toHaveBeenNthCalledWith(1, ID, undefined);
    // The same key, declined to main: its unknown outcome confirms the source.
    mockAnswer = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'This Collection operation runs in the desktop app.',
          retry: { kind: 'never' },
        }),
      );
    await expect(
      ops['core.catalog.entry.delete'](callers.window, key),
    ).resolves.toEqual({ inProcess: true });
    expect(mockReadSource).toHaveBeenCalledTimes(2);
    expect(mockNoteDelete).toHaveBeenNthCalledWith(2, ID, source);
  });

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
        (e: unknown) => e,
      );
      expect((error as { payload: object }).payload).toEqual({
        kind: 'unavailable',
        message: "The app's background service isn't available. Try again.",
        retry: { kind: 'never' },
      });
      expect(mockInProcess).not.toHaveBeenCalled();
    },
  );

  it('a window’s duplicate whose reply is lost answers unavailable, retry never', async () => {
    mockAnswer = (): Promise<unknown> =>
      Promise.reject(markUnreachable(new Error('gone'), 'connect_timeout'));
    await expect(duplicate({ failClosed: true })).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(mockInProcess).not.toHaveBeenCalled();
  });

  it('a window’s duplicate whose lease expired after admission answers unavailable, retry never', async () => {
    mockAnswer = leaseExpired;
    await expect(duplicate({ failClosed: true })).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'never' } },
    });
    expect(mockInProcess).not.toHaveBeenCalled();
  });

  it.each([undefined, { failClosed: false }])(
    'a duplicate without failClosed (%p) still runs in process when latched',
    async (options) => {
      mockLatched = true;
      await expect(duplicate(options)).resolves.toEqual({ inProcess: true });
      expect(mockInProcess).toHaveBeenCalledTimes(1);
    },
  );

  it('I3: cancelling core.catalog.entry.import during session acquisition aborts with cancelled and never sends or falls back', async () => {
    let dialStartedResolve: (() => void) | null = null;
    const dialStarted = new Promise<void>((resolve) => {
      dialStartedResolve = resolve;
    });
    mockDial = (): Promise<object> => {
      dialStartedResolve?.();
      return new Promise<object>(() => undefined);
    };
    const instructionCalled = jest.fn();
    mockAnswer = (): Promise<unknown> => {
      instructionCalled();
      return Promise.resolve({ served: true });
    };
    const controller = new AbortController();
    const markDispatched = jest.fn();
    const pending = route.withDaemonCollectionEntryImport(mockInProcess)(
      {
        kind: 'collection',
        mode: 'install',
        remoteId: 'share-1',
        fromPublicShare: false,
        expectedContentHash: 'a'.repeat(64),
        package: { version: 1, digest: `pp:v1:${'a'.repeat(43)}` },
        target: { create: { name: 'Kit', description: '' } },
        _meta: { idempotencyKey: 'c'.repeat(32) },
      } as never,
      {
        caller: callers.window,
        signal: controller.signal,
        markDispatched,
      } as never,
    );
    await dialStarted;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    expect(markDispatched).not.toHaveBeenCalled();
    expect(instructionCalled).not.toHaveBeenCalled();
    expect(mockInProcess).not.toHaveBeenCalled();
  });

  it('I3: cancelling core.catalog.entry.import after dispatch forwards signal + markDispatched and reports outcome unknown', async () => {
    const controller = new AbortController();
    const markDispatched = jest.fn();
    let forwardedSignal: AbortSignal | undefined;
    mockAnswer = (_op, _params, options): Promise<unknown> => {
      forwardedSignal = options?.signal;
      options?.markDispatched?.();
      return new Promise<unknown>((_resolve, reject) => {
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
        );
      });
    };
    const pending = route.withDaemonCollectionEntryImport(mockInProcess)(
      {
        kind: 'collection',
        mode: 'install',
        remoteId: 'share-1',
        fromPublicShare: false,
        expectedContentHash: 'a'.repeat(64),
        package: { version: 1, digest: `pp:v1:${'a'.repeat(43)}` },
        target: { create: { name: 'Kit', description: '' } },
        _meta: { idempotencyKey: 'd'.repeat(32) },
      } as never,
      {
        caller: callers.window,
        signal: controller.signal,
        markDispatched,
      } as never,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        message: 'The outcome is unknown.',
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(forwardedSignal).toBe(controller.signal);
    expect(markDispatched).toHaveBeenCalledTimes(1);
    expect(mockInProcess).not.toHaveBeenCalled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockRefreshInventory).toHaveBeenCalledWith(
      'core.catalog.entry.import',
    );
  });

  it('I5: refreshes desktop invocable inventory after daemon sharedUpdate.apply success and on partial-effect failures, not on pre-write hand-off', async () => {
    const request = {
      collectionId: ID,
      expectedRevision: 'rev-1',
    };
    mockAnswer = (): Promise<unknown> =>
      Promise.resolve({
        collection: {
          id: ID,
          revision: 'rev-2',
          name: 'Kit',
          description: '',
          skills: [{ sourceId: 'custom:app', skillName: 'new-slash' }],
          plugins: [],
          mcpServers: [],
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
        preservedLegacyMcpRefs: false,
      });

    await route.applyCollectionSharedUpdateOnDaemon(
      request,
      mockInProcess,
      (code, message) => new Error(`${code}: ${message}`),
      { failClosed: true },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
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
    await expect(
      route.applyCollectionSharedUpdateOnDaemon(
        request,
        mockInProcess,
        (code, message, partial) =>
          new Error(`${code}: ${message} [${(partial ?? []).join(',')}]`),
        { failClosed: true },
      ),
    ).rejects.toThrow(/Custom skill "new-slash"/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockRefreshInventory).toHaveBeenCalledWith(
      'collections:apply-shared-update',
    );

    // Pre-write capability_unavailable hand-off must NOT trigger a premature refresh.
    mockRefreshInventory.mockClear();
    mockAnswer = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'Runs in desktop app.',
          retry: { kind: 'never' },
        }),
      );
    await expect(
      route.applyCollectionSharedUpdateOnDaemon(
        request,
        mockInProcess,
        (code, message) => new Error(`${code}: ${message}`),
        { failClosed: true },
      ),
    ).resolves.toEqual({ inProcess: true });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockRefreshInventory).not.toHaveBeenCalled();
  });

  it('answers on the installing client only after main validates the selected context and records the reserved ID', async () => {
    mockResourceContextEnabled = true;
    const revision = '00112233-4455-4677-8899-aabbccddeeff';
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
    let emit: ((frame: object) => void) | undefined;
    const peer = {
      ...client(),
      openStream: (): Promise<object> =>
        Promise.resolve({
          onFrame: (receive: (frame: object) => void): void => {
            emit = receive;
          },
          close: jest.fn(),
        }),
    };
    mockDial = (): Promise<object> => Promise.resolve({ client: peer });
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
    await route.applyCollectionSharedUpdateOnDaemon(
      { collectionId: ID, expectedRevision: 'rev-1' },
      mockInProcess,
      (code, message) => new Error(code + message),
      { failClosed: true },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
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
    const subscribed: string[] = [];
    const peer = {
      ...client(),
      openStream: (op: string): Promise<object> => {
        subscribed.push(op);
        return Promise.resolve({ onFrame: jest.fn(), close: jest.fn() });
      },
    };
    mockDial = (): Promise<object> => Promise.resolve({ client: peer });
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

  it('drops a lost skill bind, recovers a publishing group on attach and releases both aliases', async () => {
    const { createResourceInstallReceiptsStore, settleCollectionReceipt } =
      await import('../../lib/resource-install-receipts');
    const root = await mkdtemp(join(tmpdir(), 'skill-receipts-'));
    try {
      const store = createResourceInstallReceiptsStore('acct-1', root);
      const primary = 'custom:app/primary',
        dependency = 'custom:app/dep';
      const receipt = {
        family: 'skills',
        remoteId: 'remote-1',
        shareScope: 'organization' as const,
        ownerContext: ORG,
        authorizedAt: new Date().toISOString(),
        hash: 'a'.repeat(64),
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
        revision: '00112233-4455-4677-8899-aabbccddeeff',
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
      await settleCollectionReceipt(reservation.revision, root, 'publish', () =>
        Promise.resolve(),
      );
      await expect(
        store.findLocal('skills', dependency),
      ).resolves.toMatchObject({ receipt });
      await expect(store.record(receipt)).rejects.toThrow(
        'awaiting publication',
      );
      await settleCollectionReceipt(undefined, root);
      await expect(store.record(receipt)).resolves.toBeUndefined();
      await expect(store.findLocal('skills', primary)).resolves.toMatchObject({
        receipt,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('recovers the exact Collection publication across a lost acknowledgement and drops abandoned reservations without losing older aliases', async () => {
    const { createResourceInstallReceiptsStore, settleCollectionReceipt } =
      await import('../../lib/resource-install-receipts');
    const root = await mkdtemp(join(tmpdir(), 'receipt-port-'));
    try {
      const account = 'acct-1';
      const revision = '00112233-4455-4677-8899-aabbccddeeff';
      const store = createResourceInstallReceiptsStore(account, root);
      const old = {
        family: 'collections',
        remoteId: 'remote-1',
        shareScope: 'organization' as const,
        ownerContext: ORG,
        authorizedAt: new Date().toISOString(),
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
      await expect(store.findLocal('collections', ID)).resolves.toBeUndefined();
      await settleCollectionReceipt(revision, root);
      await expect(store.find('collections', 'remote-1')).resolves.toEqual(old);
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('Receipt port (SEC-I1 + I-R4.1): under enforcement all three installs reach the daemon; off it the route makes no receipt write or Cloud read, and records the subscription once with the effect, never on a keyed replay, after a delete or for a changed source', async () => {
    const sends: string[] = [];
    const source = {
      remoteId: 'remote-1',
      fetchedAt: '2026-12-20T00:00:00.000Z',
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
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      sharedSource: source,
    };
    mockAnswer = (op): Promise<unknown> => {
      sends.push(op ?? '');
      if (op === 'core.catalog.entry.import')
        return Promise.resolve({
          kind: 'collection',
          mode: 'install',
          entry: { entryId: `collection:${ID}`, sharedSource: source },
          installedSkills: [],
          unmetRequirements: [],
          uninstalledResourceLabels: [],
          keptLocalFiles: [],
        });
      if (op === 'core.catalog.collection.sharedUpdate.apply')
        return Promise.resolve({ collection, preservedLegacyMcpRefs: false });
      return Promise.resolve({
        collection,
        supportingFileCount: 0,
        installedSkills: [],
        mcpServerRefs: [],
        unmetRequirements: [],
        uninstalledResourceLabels: [],
        keptLocalFiles: [],
        keptLocalFilesTruncated: false,
      });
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
    const importOnDaemon = route.withDaemonCollectionEntryImport(mockInProcess);
    const refusal = (code: string, message: string): Error =>
      new Error(`${code}: ${message}`);

    // Hosted installs now use the same proven peer for the receipt and install.
    mockResourceContextEnabled = true;
    await route.installCollectionPackageOnDaemon(createRequest, mockInProcess, {
      failClosed: true,
    });
    await route.applyCollectionSharedUpdateOnDaemon(
      { collectionId: ID, expectedRevision: 'rev-1' },
      mockInProcess,
      refusal,
      { failClosed: true },
    );
    await importOnDaemon(importParams('a'.repeat(32)), ctx(callers.window));
    await importOnDaemon(
      importParams('b'.repeat(32), {
        entryId: `collection:${ID}`,
        expectedRevision: 'rev-1',
      }),
      ctx(callers.window),
    );
    expect(sends).toEqual([
      'core.catalog.collection.package.install',
      'core.catalog.collection.sharedUpdate.apply',
      'core.catalog.entry.import',
      'core.catalog.entry.import',
    ]);
    expect(mockInProcess).not.toHaveBeenCalled();
    sends.length = 0;
    // An unshared local target saves no shared source: still the daemon's.
    mockReadSource.mockResolvedValueOnce(null);
    await importOnDaemon(
      importParams('c'.repeat(32), {
        entryId: `collection:${ID}`,
        expectedRevision: 'rev-1',
      }),
      ctx(callers.window),
    );
    expect(sends).toEqual(['core.catalog.entry.import']);

    // 2. Policy plane off: a refused receipt store and a 503 detail read can
    //    no longer fail a committed install, because the route calls neither.
    mockResourceContextEnabled = false;
    sends.length = 0;
    mockInProcess.mockClear();
    mockRecordSubscription.mockClear();
    mockRecordResourceInstall.mockRejectedValue(
      new Error('receipt store rejected'),
    );
    mockGetSharedCollection.mockRejectedValue(
      Object.assign(new Error('Service Unavailable'), { status: 503 }),
    );
    mockReadSource.mockResolvedValue(source);
    await expect(
      route.installCollectionPackageOnDaemon(createRequest, mockInProcess, {
        failClosed: true,
      }),
    ).resolves.toMatchObject({ collection: { id: ID } });
    await expect(
      route.applyCollectionSharedUpdateOnDaemon(
        { collectionId: ID, expectedRevision: 'rev-1' },
        mockInProcess,
        refusal,
        { failClosed: true },
      ),
    ).resolves.toMatchObject({ collection: { id: ID } });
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

    // 3. A keyed import records it once; the same key's replay records
    //    nothing, nor does a replay once the copy is deleted or updated.
    mockRecordSubscription.mockClear();
    const keyed = 'd'.repeat(32);
    await importOnDaemon(importParams(keyed), ctx(callers.window));
    await importOnDaemon(importParams(keyed), ctx(callers.window));
    expect(mockRecordSubscription).toHaveBeenCalledTimes(1);
    mockReadSource.mockResolvedValue(null);
    await importOnDaemon(importParams('e'.repeat(32)), ctx(callers.window));
    mockReadSource.mockResolvedValue({
      ...source,
      contentHash: 'b'.repeat(64),
    });
    await importOnDaemon(importParams('f'.repeat(32)), ctx(callers.window));
    expect(mockRecordSubscription).toHaveBeenCalledTimes(1);
    expect(mockRecordResourceInstall).not.toHaveBeenCalled();
    expect(mockGetSharedCollection).not.toHaveBeenCalled();
  });
});
