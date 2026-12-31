import { createHash, randomUUID } from 'node:crypto';
import type * as LegacyStorage from '../lib/__tests__/fixtures/w5-legacy-storage';
jest.mock('@canopy/core-runtime/storage', () =>
  jest
    .requireActual<typeof LegacyStorage>(
      '../lib/__tests__/fixtures/w5-legacy-storage',
    )
    .createLegacyW5StorageMock(),
);
import type * as FsPromises from 'node:fs/promises';
import type * as TsxWorkerThreads from '../ledger/__tests__/fixtures/tsx-worker-threads';
import type * as HistoryRoute from '../canopy-runtime/daemon-chat-history-route';
import type * as ExternalProjectLedger from '../external-projects/ledger';
import type * as RecordClient from '../terminal/record-client';
import type * as CoworkChatProjectRoute from '../lib/daemon-cowork-chat-project-route';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';

const ENTRY_WORKTREE_ID = deriveWorktreeUuid(
  'a',
  'entry',
  '2026-11-01T00:00:00Z',
);

jest.mock('../canopy-runtime/daemon-chat-history-route', () => ({
  ...jest.requireActual<typeof HistoryRoute>(
    '../canopy-runtime/daemon-chat-history-route',
  ),
  scaffoldChatHistoryOnDaemon: async (
    params: { workspaceId: string },
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted();
    const { getDataDir } = await import('../lib/paths');
    const { historyDaemonForGolden } =
      await import('./helpers/chat-history-daemon');
    await historyDaemonForGolden(getDataDir()).instruction(
      'core.chat.history.scaffold',
      params,
    );
  },
}));
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof TsxWorkerThreads>(
      '../ledger/__tests__/fixtures/tsx-worker-threads',
    )
    .createTsxWorkerThreads(),
);

let mockTruncateNextIndexRead = false;
let mockStalledDiscovery:
  | { path: string; wait: Promise<void>; started: () => void }
  | undefined;
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return {
    ...actual,
    readFile: jest.fn(
      async (...args: Parameters<typeof actual.readFile>): Promise<unknown> => {
        const [target] = args;
        const stalled = mockStalledDiscovery;
        if (stalled && stalled.path === target) {
          stalled.started();
          await stalled.wait;
        }
        if (
          mockTruncateNextIndexRead &&
          typeof target === 'string' &&
          target.endsWith('index.json')
        ) {
          mockTruncateNextIndexRead = false;
          return '{"version": 1, "workspa';
        }
        return actual.readFile(...args);
      },
    ),
  };
});

const mockRecordAppDiagnostic = jest.fn();
jest.mock('../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: mockRecordAppDiagnostic,
  })),
}));
jest.mock('../lib/desktop-telemetry', () => ({
  ...jest.requireActual<typeof DesktopTelemetry>('../lib/desktop-telemetry'),
  recordStandaloneProjectCrudTelemetry: jest.fn(),
}));
jest.mock('../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
import type * as DesktopTelemetry from '../lib/desktop-telemetry';
import type * as AgentSessionModule from '@canopy/core-runtime/node/agent/session';
jest.mock('@canopy/core-runtime/node/agent/session', () => {
  const subscribe = (): (() => void) => (): void => undefined;
  return {
    ...jest.requireActual<typeof AgentSessionModule>(
      '@canopy/core-runtime/node/agent/session',
    ),
    getActiveChatIds: (): string[] => [],
    subscribeChatSessionActivity: subscribe,
    subscribeLiveBackgroundTasks: subscribe,
    subscribeSteeringEligibility: subscribe,
  };
});
jest.mock('../terminal/record-client', () => {
  const actual = jest.requireActual<typeof RecordClient>(
    '../terminal/record-client',
  );
  const unavailable = (): Promise<never> =>
    Promise.reject(new Error('No terminal record authority in this test'));
  const daemonTerminalRecordClient: RecordClient.TerminalRecordClientPort = {
    peekAvailable: () => false,
    available: () => Promise.resolve(false),
    open: unavailable,
    historyRead: unavailable,
    apply: unavailable,
    retire: unavailable,
    shutdown: unavailable,
  };
  return { ...actual, daemonTerminalRecordClient };
});
jest.mock('../pipelines/execution-runtime', () => ({}));
const mockExternalProjectScan = jest.fn<Promise<unknown>, []>();
jest.mock(
  '../external-projects/daemon-external-project-discovery-route',
  () => ({
    scanExternalProjectsInDaemon: (): Promise<unknown> =>
      mockExternalProjectScan(),
  }),
);
const mockImportStep = jest.fn<Promise<unknown>, [unknown]>();
jest.mock('../external-projects/ledger', () => ({
  ...jest.requireActual<typeof ExternalProjectLedger>(
    '../external-projects/ledger',
  ),
  markExternalProjectScan: (): Promise<void> => Promise.resolve(),
  runExternalProjectImportStep: (action: unknown): Promise<unknown> =>
    mockImportStep(action),
}));
jest.mock('../ledger/lifecycle', () => ({}));

import fsPromises, {
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { CanopyClientError, createCanopyClient } from '@canopy/core-client';
import { getCanopyJsonPath } from '../lib/canopy-json';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  createRuntimeProfileGraph,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type PlatformByteStream,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { serveCanopyControlStream } from '@canopy/core-runtime/node/daemon/control-plane';
import { createDaemonCoworkChatProjectModule } from '../../../../core-daemon/src/cowork-chat-project';
import { createDaemonCoworkDerivedDirModule } from '../../../../core-daemon/src/cowork-derived-dir';
import {
  ensureCoworkDerivedDirInDaemon,
  resetDaemonCoworkDerivedRouteForTests,
} from '../lib/daemon-cowork-derived-route';
import { createW5HostedWorktreeSettingsModule } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import {
  withWorkEntryRegistryLock,
  workEntryRegistryRetiredPath,
} from '@canopy/core-runtime/node/work-entries';
import * as coreStorage from '@canopy/core-runtime/storage';
import { duplexPair } from 'node:stream';
import { createElectronDaemonConnectionService } from '../canopy-runtime/electron-daemon-connection';
import {
  ELECTRON_DAEMON_BASE_DEFINITIONS,
  ELECTRON_DAEMON_BASE_STREAMS,
  ELECTRON_DAEMON_WORKSPACE_SETTINGS_INSTRUCTIONS,
} from '../canopy-runtime/electron-daemon-definitions/electron-daemon-lanes';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import { registerDesktopDaemonWorktreeSettingsRoute } from '../canopy-runtime/electron-daemon-worktree-settings-access';
import * as electronDaemonOwner from '../canopy-runtime/electron-daemon-owner';
import * as chatProjectUtilsModule from '../lib/chat-project-utils';
import * as workEntryRepositoryModule from '../lib/work-entry-repository';
import {
  retireWorkEntryRegistryDurably,
  workEntryRepository,
} from '../lib/work-entry-repository';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  CORE_COWORK_CHAT_PROJECT_GRANTS,
  CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_ITEM_INSTRUCTIONS,
  CORE_WORKSPACE_ITEM_QUERIES,
  CoreWorkspacePersonalUpgradeListResultSchema,
  type CoreWorkspacePersonalUpgradeProject,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  projectedWorkspaceMetadataCommands,
  runWorkspaceMetadataProjection,
  takeWorkspaceMetadataProjection,
  WorkspaceMetadataProjectionAnswered,
} from '../canopy-runtime/workspace-metadata-dispatch';
import { projectedWorkspaceGuardedCommands } from '../canopy-runtime/workspace-guarded-dispatch';
import {
  closeDaemonCoworkCreates,
  drainDaemonCoworkCreates,
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
} from '../lib/daemon-worktree-settings-route';
import {
  createDaemonWorkspaceMetadataRoute,
  forwardedIdempotencyKey,
  mayHaveBeenSaved,
  registerDaemonWorkspaceMetadataRoute,
  routeWorkspaceRepositoryAdd,
  routeWorkspaceRepositoryRemove,
  WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE,
  WORKSPACE_METADATA_DAEMON_UNSERVED_CODE,
  WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE,
} from '../lib/daemon-workspace-metadata-route';
import { READ_ONLY_SCOPE_ERROR } from '../lib/read-only-scope';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import { onScriptActionsRepositoryAdd } from '../services/script-actions-lifecycle';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import {
  DEFAULT_COWORK_WORKSPACE_ID,
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type CoworkSidebarItem,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import {
  serializeChatProjectOperation,
  serializeWorkspaceMutation,
} from '../lib/chat-project-operation-queue';
import { registerChatProjectHandlers } from '../ipc/chat-projects';
import { mainAdvisorChatReadHost } from '../app-advisor/advisor-chat-read-host';
import { sidebarItemGroupsService } from '../services/sidebar-item-groups-service';
import { getSidebarItemGroupsFilePath } from '../lib/paths';
import { listCoworkWorkspacesAsChatProjects } from '../lib/cowork-workspace-crud';
import {
  coworkMigrationMapTestExports,
  writeCoworkMigrationMap,
} from '../lib/cowork-migration-map';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import * as appErrorPolicy from '../ipc/app-error-policy';
import { registerIpcHandler } from '../ipc/register';
import { registerWorkspaceItemHandlers } from '../ipc/workspace-items';
import {
  createCoreWorkspaceItemsAdapter,
  desktopWorkspaceItemScopeHost,
} from '../canopy-runtime/core-workspace-items-adapter';
import { createDesktopWorkspaceTextItemProviders } from '../canopy-runtime/core-workspace-note-items-host';
import { createDaemonWorkspaceItemsHost } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import { createDaemonWorkspaceTextItemsHost } from '@canopy/core-runtime/node/workspace/daemon-workspace-text-items';
import { createCoreWorkspaceItemHandlers } from '@canopy/core-runtime/node/workspace/workspace-items';
import { createWorkspaceTextItemProviders } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { installItemFile } from '@canopy/core-platform/item-file-install';
import {
  getCoworkManagedDir,
  getCoworkManagedSubdir,
} from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import {
  assertCoworkChatRootPresent,
  assertCoworkWorkspaceRootPresent,
  withWorkspaceDirectoryWrite,
} from '../lib/cowork-folder-guard';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  getAppAdvisorHomeDir,
  getArchivedContainerManifestPath,
  getDataDir,
  getWorkspaceConfigPath,
  getWorkspaceDir,
  getWorkspaceHomeDir,
  getWorkspaceWorkEntriesFilePath,
  getOrgProjectSetupsDir,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreesFilePath,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import { withW5RepositoryLock } from '../lib/w5-repository-locks';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  markWorkspaceWorktreeRecentlyRemoved,
  readAttachedRepositories,
  readWorkspaceWorktreesUnlocked,
  removeWorkspaceWorktrees,
  setBeforeProjectPluginDefaultsChangeHandler,
  updateWorkspaceOwnership,
} from '../lib/workspace-persistence';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import * as hostPlatform from '@canopy/core-platform/host-platform';
import {
  createCoreExternalProjectLedgerModule,
  createExternalProjectLedgerStore,
} from '@canopy/core-runtime/node/external-projects/ledger-store';
import {
  createProjectTaskLookup,
  type ProjectTaskAnswer,
} from '@canopy/core-runtime/node/workspace/project-task-lookup';
import { createTaskRunCheck } from '@canopy/core-runtime/node/workspace/task-run-check';
import { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
import { discoverExternalProjects } from '../external-projects/discovery';
import { importExternalProjects } from '../external-projects/import';
import { getOrgMemberFolderInspector } from '../lib/org-member-folder-inspection';
import { createDaemonPersonalUpgradeListModule } from '../../../../core-daemon/src/personal-upgrade-list';
import { flushPreferencesWrites } from '../lib/preferences-store';
import * as sidebarItemsModule from '../lib/sidebar-items';
import {
  __resetSidebarItemsStateForTests,
  readAllSidebarItems,
  setWorkspaceActivitySectionOrder,
  writeAllSidebarItems,
} from '../lib/sidebar-items';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import type { W5CommitRequest } from '@canopy/desktop-shared/node/w5-commit-log';
import { W5CommitLogHost } from '../w5-commit-log/commit-log-host';
import {
  __setDesktopW5FileStoreForTests,
  createW5CommitLogFileStore,
  W5FileWriteRefusedError,
  W5RevisionConflictError,
  withW5Commit,
} from '../lib/w5-commit-log-file-store';
import { nodeW5FileStore } from '../lib/w5-file-store';
import {
  W5AuthorityUnreachableError,
  W5RecordOverloadedError,
  type W5FileStore,
} from '@canopy/core-runtime/node/w5/file-store';
import {
  createW5DegradedStore,
  W5DaemonHandoffError,
} from '../lib/w5-handoff-store';
import * as coworkWorkspaceRecordsModule from '../lib/cowork-workspace-records';
import { provisionCoworkWorkspaceRecord } from '../lib/cowork-workspace-records';
import { CoworkWorkspaceRecordRefusedError } from '../lib/worktree-record-decision-apply';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import {
  WORKSPACE_MANIFEST_STORAGE,
  withStorageAdmission,
} from '../lib/w5-storage';
import { discardCoworkWorkspaceRecord } from '../lib/cowork-workspace-records';
import { removeSplitCreatedWorkspace } from '../lib/split-temporary-workspace-records';
import {
  captureDirectoryEffects,
  directoryEffectsAdmitted,
} from '../lib/directory-effect-admission';
import {
  W5CommitRefusedError,
  W5ProcessFileLockTimeoutError,
} from '@canopy/core-runtime/node/w5/commit-log/errors';
import { cleanupCompositionDestination } from '../lib/workspace-composition-records';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { withPersonalProjectPreviewDeadline } from '../services/personal-project-preview';
import * as worktreeDataCleanup from '@canopy/desktop-shared/node/lib/worktree-data-cleanup';
import * as git from '../lib/git';
import * as repositoryCreation from '../canopy-runtime/worker-git-repository-creation-dispatch';
import {
  findOrCreateSingleRepoWorkspaceForRepo,
  addWorkspaceFromRemote,
  importWorkspaceFromRepoPath,
} from '../lib/workspace-service';
import {
  createOrgProjectMaterialization,
  type OrgProjectMaterializationDeps,
} from '../lib/org-project-materialization';
import { createProductionDeps } from '../lib/org-project-materialization-deps';
import * as pluginDefaultsLayer from '../lib/workspace-plugin-defaults';
import {
  createOrReuseTemporaryWorkspaceFromRepos,
  createOrReuseTemporaryWorkspaceFromWorkspaces,
} from '../lib/adhoc-multi-repo-workspaces';

function coworkItem(id: string, order: number): CoworkSidebarItem {
  return {
    id,
    name: `Project ${id}`,
    type: 'cowork',
    color: '#7C3AED',
    collapsed: false,
    order,
    cowork: { createdAt: '2026-09-01T00:00:00.000Z' },
  };
}

async function readIndexIdsAt(filePath: string): Promise<string[]> {
  const { workspaces } = await readIndexDocument(filePath);
  return workspaces.map(({ id }) => {
    if (typeof id !== 'string') throw new Error('Expected workspace ID');
    return id;
  });
}

async function readIndexIds(): Promise<string[]> {
  return readIndexIdsAt(getWorkspaceIndexFilePath());
}

interface IndexDocument {
  [key: string]: unknown;
  workspaces: Array<Record<string, unknown>>;
}

async function readIndexDocument(
  filePath = getWorkspaceIndexFilePath(),
): Promise<IndexDocument> {
  const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('workspaces' in parsed) ||
    !Array.isArray(parsed.workspaces)
  ) {
    throw new Error('Expected a workspace index');
  }
  if (
    !parsed.workspaces.every(
      (entry: unknown): entry is Record<string, unknown> =>
        typeof entry === 'object' && entry !== null,
    )
  )
    throw new Error('Invalid workspace row');
  return { ...parsed, workspaces: parsed.workspaces };
}

const FUTURE_ENTRY = {
  id: 'future',
  name: 'Future',
  type: 'notebook',
  color: '#000000',
  collapsed: false,
  order: 3,
};

async function addUnknownIndexData(): Promise<void> {
  const index = await readIndexDocument();
  await writeFile(
    getWorkspaceIndexFilePath(),
    JSON.stringify(
      {
        ...index,
        futureTopLevel: { enabled: true },
        workspaces: [
          ...index.workspaces.map((entry) =>
            entry.id === 'alpha'
              ? { ...entry, futureField: 'kept', pinned: true }
              : entry,
          ),
          FUTURE_ENTRY,
        ],
      },
      null,
      2,
    ),
  );
}

async function readPersonalProjectPreviewRows(
  signal: AbortSignal,
): Promise<CoreWorkspacePersonalUpgradeProject[]> {
  const { definitions, handlers } = createDaemonPersonalUpgradeListModule({
    dataRoot: getDataDir(),
    os: hostPlatformOperatingSystem(),
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    definitions,
    handlers,
  });
  const operation = 'core.workspace.personalUpgrade.list';
  const result = await dispatcher.query(
    operation,
    {},
    {
      signal,
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:personal-upgrade-list',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.workspace.read'],
      },
    },
  );
  return CoreWorkspacePersonalUpgradeListResultSchema.parse(result).projects;
}

jest.setTimeout(15_000);

describe('workspace index integrity (real fs)', () => {
  let dataDir: string;
  setupWorkspaceDirectory('canopy-index-integrity-', () => undefined);
  const projects: SidebarItem[] = ['alpha', 'beta', 'gamma'].map((id, order) =>
    coworkItem(id, order),
  );

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTruncateNextIndexRead = false;
    dataDir = getDataDir();
    await writeAllSidebarItems(projects);
  });

  it('lists projects under the preview deadline when the caller passes no signal', async () => {
    await writeAllSidebarItems([
      {
        id: 'healthy',
        name: 'Healthy',
        type: 'single-repo',
        color: '#123456',
        collapsed: false,
        order: 0,
        worktrees: [],
        repoPath: path.join(dataDir, 'healthy'),
      },
    ]);
    await expect(
      withPersonalProjectPreviewDeadline(
        readPersonalProjectPreviewRows,
        undefined,
      ),
    ).resolves.toEqual([
      { workspaceId: 'healthy', name: 'Healthy', kind: 'single-repo' },
    ]);
  });

  it('lists native Personal projects independently of unrelated or unreadable worktree lists', async () => {
    const common = {
      type: 'single-repo' as const,
      color: '#123456',
      collapsed: false,
      worktrees: [],
    };
    await writeAllSidebarItems([
      ...projects,
      {
        ...common,
        id: 'healthy',
        name: 'Healthy',
        repoPath: path.join(dataDir, 'healthy'),
        order: 3,
      },
      {
        ...common,
        id: 'unrelated',
        name: 'Unrelated',
        repoPath: path.join(dataDir, 'unrelated'),
        order: 4,
      },
      {
        ...common,
        type: 'multi-repo',
        id: 'archived',
        name: 'Archived project',
        order: 5,
        repos: [],
        temporary: true,
        alwaysShow: false,
      },
    ]);
    const manifest = getArchivedContainerManifestPath('archived', 'saved');
    mkdirSync(path.dirname(manifest), { recursive: true });
    await writeFile(
      manifest,
      JSON.stringify({
        version: 1,
        id: 'saved',
        projectId: 'archived',
        kind: 'worktree',
        name: 'Saved worktree',
        createdAt: '2026-01-01T00:00:00.000Z',
        archivedAt: '2026-01-02T00:00:00.000Z',
        retentionDays: 7,
        expiresAt: null,
        chatCount: 0,
        archivedChatCount: 0,
        executionCount: 0,
        workspaceType: 'multi-repo',
        originalWorktree: {
          id: 'saved',
          branchName: 'saved',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    );
    await writeFile(
      getWorkspaceWorktreesFilePath('archived'),
      '{"version":1,"worktrees":[',
    );
    await expect(
      readWorkspaceWorktreesUnlocked('archived'),
    ).resolves.toMatchObject({
      authority: 'unreadable',
    });
    await expect(
      updateWorkspaceOwnership('unrelated', () => ({
        owner: {
          type: 'organization',
          organizationId: '11111111-1111-4111-8111-111111111111',
          projectId: '22222222-2222-4222-8222-222222222222',
          instanceId: '33333333-3333-4333-8333-333333333333',
          bindingGeneration: 1,
        },
      })),
    ).resolves.toBe('written');
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: ready, resolve: acquired } = Promise.withResolvers<void>();
    const owner = withW5RepositoryLock(
      { kind: 'list', path: getWorkspaceWorktreesFilePath('unrelated') },
      async () => {
        acquired();
        await held;
      },
    );
    await ready;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const preview = readPersonalProjectPreviewRows(
      new AbortController().signal,
    );
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Preview waited for the unrelated list lock')),
          3_000,
        );
      });
      await expect(Promise.race([preview, timeout])).resolves.toEqual([
        { workspaceId: 'healthy', name: 'Healthy', kind: 'single-repo' },
        {
          workspaceId: 'archived',
          name: 'Archived project',
          kind: 'multi-repo',
        },
      ]);
    } finally {
      clearTimeout(timer);
      release();
      await owner;
      await preview.catch(() => undefined);
    }
  });

  it('does not provision the default project from a mid-write index read', async () => {
    mockTruncateNextIndexRead = true;

    await listCoworkWorkspacesAsChatProjects();

    expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('provisions the default project without dropping existing projects', async () => {
    const projectsList = await listCoworkWorkspacesAsChatProjects();

    expect(projectsList.map((project) => project.id)).toContain(
      DEFAULT_COWORK_WORKSPACE_ID,
    );
    expect(await readIndexIds()).toEqual([
      'alpha',
      'beta',
      'gamma',
      DEFAULT_COWORK_WORKSPACE_ID,
    ]);
  });

  it('chat-project:list stays read-only and default provisioning refuses before any effect while the W5 handoff is degraded', async () => {
    const handoffFailure = new W5DaemonHandoffError(
      'backup_refused',
      'missing-source',
    );
    await rm(getWorkspaceIndexFilePath(), { force: true });
    __setDesktopW5FileStoreForTests(createW5DegradedStore(handoffFailure));
    const defaultDir = path.join(
      dataDir,
      'workspaces',
      DEFAULT_COWORK_WORKSPACE_ID,
    );
    try {
      await expect(listCoworkWorkspacesAsChatProjects()).resolves.toEqual([]);
      expect(existsSync(defaultDir)).toBe(false);

      const refusal: unknown = await provisionCoworkWorkspaceRecord({
        source: 'default_cowork_provision',
        workspaceId: DEFAULT_COWORK_WORKSPACE_ID,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(CoworkWorkspaceRecordRefusedError);
      expect(refusal).toMatchObject({
        reason: 'index-unavailable',
        cause: handoffFailure,
      });
      expect(readErrorClassification(refusal)).toMatchObject({
        code: 'external.service_unavailable',
      });
      expect(existsSync(defaultDir)).toBe(false);
    } finally {
      __setDesktopW5FileStoreForTests(nodeW5FileStore);
    }
  });

  it('refuses a partial rewrite over an unreadable index and logs it', async () => {
    await writeFile(getWorkspaceIndexFilePath(), '{"version": 1, "work');

    await expect(
      writeAllSidebarItems([coworkItem('delta', 0)]),
    ).rejects.toThrow(/workspace index/i);

    expect(await readFile(getWorkspaceIndexFilePath(), 'utf8')).toBe(
      '{"version": 1, "work',
    );
    expect(mockRecordAppDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'workspace_index_write_refused' }),
    );
  });

  it('omits an unreadable external Cowork project without admitting sends or rewriting its records', async () => {
    const workspaceId = 'alpha';
    const chatId = 'chat-1';
    const createdAt = '2026-01-01T00:00:00.000Z';
    const externalPath = path.join(dataDir, 'external');
    mkdirSync(externalPath);
    await writeAllSidebarItems([
      { ...coworkItem(workspaceId, 0), externalPath },
      ...projects.slice(1),
    ]);
    const workEntries = getWorkspaceWorkEntriesFilePath(workspaceId);
    const chatRegistry = JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'entry-1',
          createdAt,
          summary: {
            version: 1,
            title: 'Existing chat',
            chatCount: 1,
            sourceMtimeNs: 'missing',
            chats: [
              {
                id: chatId,
                title: 'Existing chat',
                createdAt,
                lastMessageAt: createdAt,
              },
            ],
          },
        },
      ],
    });
    await writeFile(workEntries, chatRegistry);
    const manifest = getWorkspaceConfigPath(workspaceId);
    const damaged = Buffer.from('{"externalPath":');
    await writeFile(manifest, damaged);
    __resetSidebarItemsStateForTests();

    const refusal = {
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };
    const home = getWorkspaceHomeDir(workspaceId);
    const snapshot = await readAllSidebarItems();
    expect(snapshot.items.map(({ id }) => id)).toEqual(['beta', 'gamma']);
    expect(snapshot.warnings).toEqual([
      expect.objectContaining({
        code: 'workspace-load-failed',
        workspaceId,
        workspaceName: coworkItem(workspaceId, 0).name,
        settingsUnreadable: true,
      }),
    ]);
    await expect(
      assertCoworkWorkspaceRootPresent(workspaceId),
    ).rejects.toMatchObject(refusal);
    await expect(
      assertCoworkChatRootPresent(workspaceId, 'entry-1'),
    ).rejects.toMatchObject(refusal);
    await expect(
      assertCoworkChatRootPresent(STANDALONE_CHAT_PROJECT_ID, workspaceId),
    ).rejects.toMatchObject(refusal);
    expect(existsSync(home)).toBe(false);
    mkdirSync(home);
    const write = jest.fn();
    await expect(
      withWorkspaceDirectoryWrite(path.join(home, 'nested'), write),
    ).rejects.toMatchObject(refusal);
    expect(write).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual([]);
    expect(await readdir(externalPath)).toEqual([]);

    expect(
      await setWorkspaceActivitySectionOrder('beta', ['plans', 'summary']),
    ).toBe(true);
    await expect(
      assertCoworkWorkspaceRootPresent(workspaceId),
    ).rejects.toMatchObject(refusal);
    expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma']);
    expect(await readFile(workEntries, 'utf8')).toBe(chatRegistry);
    expect(await readFile(manifest)).toEqual(damaged);
  });

  describe('repositories attached to a Cowork project', () => {
    const attach = async (id: string, repoPaths: string[]): Promise<void> => {
      const manifest = getWorkspaceConfigPath(id);
      const stored: unknown = JSON.parse(await readFile(manifest, 'utf8'));
      const repos = repoPaths.map((repoPath) => ({
        id: path.basename(repoPath),
        name: path.basename(repoPath),
        repoPath,
      }));
      await writeFile(
        manifest,
        JSON.stringify(Object.assign({}, stored, { repos })),
      );
      __resetSidebarItemsStateForTests();
    };
    let outside: string;
    let connections: jest.SpyInstance;
    beforeEach(async () => {
      connections = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(() => {
          throw new Error('The background service is not part of this test');
        });
      outside = realpathSync(
        await mkdtemp(path.join(os.tmpdir(), 'canopy-attached-')),
      );
    });
    afterEach(async () => {
      connections.mockRestore();
      await rm(outside, { recursive: true, force: true });
    });
    const repository = async (name: string): Promise<string> => {
      const repo = path.join(outside, name);
      mkdirSync(repo, { recursive: true });
      await git.initGitRepo(repo);
      return repo;
    };

    it.each(['alpha', DEFAULT_COWORK_WORKSPACE_ID])(
      'count as already added (%s)',
      async (id) => {
        await writeAllSidebarItems([
          ...projects,
          coworkItem(DEFAULT_COWORK_WORKSPACE_ID, 3),
        ]);
        const repo = await repository('group/site');
        const manifestRepo = await repository('manifest');
        await writeFile(
          path.join(manifestRepo, 'canopy.json'),
          JSON.stringify({ version: 1, repos: [] }),
        );
        const link = path.join(outside, 'link');
        symlinkSync(repo, link);
        const docs = path.join(repo, 'docs');
        mkdirSync(docs);
        await attach(id, [repo, manifestRepo]);

        for (const folder of [repo, link, manifestRepo])
          await expect(
            importWorkspaceFromRepoPath(folder),
          ).rejects.toMatchObject({ reason: 'already-tracked' });
        await expect(
          importWorkspaceFromRepoPath(path.join(outside, 'group')),
        ).rejects.toMatchObject({ reason: 'not-importable' });

        const gone = path.join(outside, 'cloned');
        await attach(id, [gone]);
        const clone = jest
          .spyOn(repositoryCreation, 'cloneRepositoryThroughWorker')
          .mockImplementation(async ({ destination }) => {
            await attach(id, [gone]);
            await git.initGitRepo(destination);
          });
        const cloneOntoGone = (): Promise<unknown> =>
          addWorkspaceFromRemote(
            'https://example.invalid/acme/cloned.git',
            outside,
          );
        await expect(cloneOntoGone()).rejects.toMatchObject({
          reason: 'already-tracked',
        });
        expect(clone).not.toHaveBeenCalled();
        expect(existsSync(gone)).toBe(false);

        await attach(id, []);
        await expect(cloneOntoGone()).rejects.toMatchObject({
          reason: 'already-tracked',
        });
        expect(clone).toHaveBeenCalledTimes(1);
        clone.mockRestore();

        await attach(id, [path.relative(process.cwd(), manifestRepo)]);
        await expect(
          importWorkspaceFromRepoPath(manifestRepo),
        ).resolves.toMatchObject({ type: 'multi-repo' });

        await attach(id, [repo.replace(/^[A-Za-z]:/, '')]);
        const windows = jest
          .spyOn(hostPlatform, 'hostOperatingSystem')
          .mockReturnValue('win32');
        const onWindows = await readAttachedRepositories([coworkItem(id, 0)]);
        windows.mockRestore();
        expect(onWindows).toEqual([]);

        await attach(id, []);
        await expect(importWorkspaceFromRepoPath(repo)).resolves.toMatchObject({
          type: 'single-repo',
          repoPath: repo,
        });
      },
    );

    it('are reused by an imported project instead of cloned or added again', async () => {
      const url = 'https://example.invalid/acme/site.git';
      const repo = await repository('site');
      const gitConfig = path.join(repo, '.git', 'config');
      await writeFile(
        gitConfig,
        `${await readFile(gitConfig, 'utf8')}[remote "origin"]\n\turl = ${url}\n`,
      );
      const source = await repository('source');
      await writeFile(
        path.join(source, 'canopy.json'),
        JSON.stringify({
          version: 1,
          repos: [{ id: 'site', name: 'site', url }],
        }),
      );
      await attach('alpha', [repo]);

      await expect(importWorkspaceFromRepoPath(source)).resolves.toMatchObject({
        type: 'multi-repo',
        repos: [{ id: 'site', repoPath: repo }],
      });
      expect(await readIndexIds()).toEqual([
        'alpha',
        'beta',
        'gamma',
        'source',
      ]);
    });

    it.each(['personal', 'organization'])(
      'do not receive chats imported from another app (%s project)',
      async (ownership) => {
        const repo = await repository('site');
        await attach('alpha', [repo]);
        if (ownership === 'organization')
          await updateWorkspaceOwnership('alpha', () => ({
            owner: {
              type: 'organization',
              organizationId: '11111111-1111-4111-8111-111111111111',
              projectId: '22222222-2222-4222-8222-222222222222',
              instanceId: '33333333-3333-4333-8333-333333333333',
              bindingGeneration: 1,
            },
          }));
        const store = createExternalProjectLedgerStore({
          dataRoot: getDataDir(),
          platform: hostPlatformOperatingSystem(),
        });
        const importStep =
          createCoreExternalProjectLedgerModule(store).handlers.instructions[
            'core.workspace.externalProjectLedger.import'
          ];
        mockImportStep.mockImplementation((action) =>
          Promise.resolve(
            importStep?.(
              { action },
              {
                requestId: 'import',
                caller: {
                  principalId: 'local-desktop-user',
                  clientInstanceId: 'electron-main:external-project-ledger',
                  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                  interfaceKind: 'desktop',
                  grants: ['core.workspace.externalProjectLedger.host'],
                  dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
                },
                metadata: {},
                signal: new AbortController().signal,
              },
            ),
          ),
        );
        const statusReason = 'Already in your projects as "Project alpha"';
        mockExternalProjectScan.mockResolvedValue({
          scannedAt: '2026-12-01T10:00:00.000Z',
          candidates: [
            {
              id: 'ext-1',
              providers: ['claude'],
              surfaces: ['claude-code'],
              displayName: 'site',
              rootPath: repo,
              kind: 'git',
              status: 'already-tracked',
              statusReason,
              linkedWorktreePaths: [],
              lastActivityAt: null,
              sessions: [],
              sessionCount: 2,
              importableSessionCount: 0,
            },
          ],
          sessions: [],
          history: null,
          diagnostics: [],
          providersDetected: {
            claude: true,
            codex: false,
            t3code: false,
            opencode: false,
          },
          customRootCandidates: [],
        });
        const files = async (): Promise<string[]> =>
          (await readdir(getWorkspaceDir('alpha'), { recursive: true })).sort();
        const before = {
          files: await files(),
          manifest: await readFile(getWorkspaceConfigPath('alpha'), 'utf8'),
          index: await readIndexIds(),
        };

        const { scanId } = await discoverExternalProjects({});
        const { results } = await importExternalProjects({
          scanId,
          selections: [{ candidateId: 'ext-1', importChats: true }],
        });

        expect(results).toEqual([
          expect.objectContaining({
            status: 'skipped',
            chatsImported: 0,
            chatsSkipped: 2,
            message: `${statusReason}. Its chats can't be imported yet.`,
            retryable: false,
          }),
        ]);
        expect({
          files: await files(),
          manifest: await readFile(getWorkspaceConfigPath('alpha'), 'utf8'),
          index: await readIndexIds(),
        }).toEqual(before);
        expect((await store.read({})).ledger.imports).toEqual({});
      },
    );

    it('do not stop a personal Code project moving to an organization', async () => {
      const repo = await repository('site');
      const nested = path.join(repo, 'nested');
      const other = await repository('other');
      mkdirSync(nested);
      await importWorkspaceFromRepoPath(repo);
      await attach('alpha', [repo, nested, other]);
      const canMove = (folder: string): Promise<boolean> =>
        getOrgMemberFolderInspector().canPlace(folder, {
          gitTopLevel: 'top-level',
        });

      expect(await canMove(repo)).toBe(true);
      expect(await canMove(other)).toBe(false);

      const manifest = getWorkspaceConfigPath('beta');
      const stored: unknown = JSON.parse(await readFile(manifest, 'utf8'));
      await writeFile(
        manifest,
        JSON.stringify(Object.assign({}, stored, { externalPath: nested })),
      );
      __resetSidebarItemsStateForTests();
      expect(await canMove(repo)).toBe(false);
    });

    it('cannot hold a new team project clone', async () => {
      const organizationId = '11111111-1111-4111-8111-111111111111';
      const projectId = '22222222-2222-4222-8222-222222222222';
      const deps = createProductionDeps();
      const options: OrgProjectMaterializationDeps = {
        ...deps,
        access: () =>
          Promise.resolve({
            enabled: true,
            accountId: 'account',
            context: { kind: 'organization', organizationId },
            capabilities: ['org-projects-v1'],
          }),
        resolveDeviceId: () => Promise.resolve('device'),
        preferences: () => Promise.resolve({}),
        hasPersonalRelationship: () =>
          Promise.reject(new Error('The destination was accepted')),
        catalog: {
          ...deps.catalog,
          list: () =>
            Promise.resolve({
              context: organizationId,
              revision: 'r1',
              fetchedAt: '2026-12-27T00:00:00.000Z',
              stale: false,
              error: null,
              projects: [
                {
                  id: projectId,
                  organizationId,
                  name: 'site',
                  description: null,
                  kind: 'CODE',
                  purpose: 'project',
                  visibility: 'organization',
                  memberOwned: false,
                  location: 'LOCAL',
                  repository: {
                    provider: 'github',
                    host: 'github.com',
                    owner: 'acme',
                    name: 'site',
                    defaultBranch: 'main',
                    verification: 'VERIFIED',
                    providerRepoId: '1',
                  },
                  state: 'ACTIVE',
                  revision: 1,
                  authorizationVersion: 1,
                  defaultListed: true,
                  preference: 'FOLLOW_DEFAULTS',
                  listed: true,
                  capabilities: {
                    administer: false,
                    use: true,
                    manageCloud: false,
                  },
                  instance: null,
                },
              ],
            }),
        },
      };
      const setUpIn = async (destination: string): Promise<unknown> => {
        const materialization = createOrgProjectMaterialization(options);
        const failed = new Promise<unknown>((resolve) => {
          const stop = materialization.subscribe((progress) => {
            if (progress.state !== 'failed') return;
            stop();
            resolve(progress.errorCode);
          });
        });
        await materialization.startSetup(projectId, destination);
        return failed;
      };
      const repo = await repository('site');
      const inside = path.join(repo, 'nested');
      mkdirSync(inside);

      expect(await setUpIn(inside)).toBe('setup-failed');
      await attach('alpha', [repo]);
      expect(await setUpIn(inside)).toBe('invalid-destination');
      expect(await setUpIn(outside)).toBe('setup-failed');
    });

    it.each([
      ['the copy itself', 'kept'],
      ['a link to the copy', 'kept'],
      ['a folder inside the copy', 'kept'],
      ['a folder starting with two dots', 'kept'],
      ['another repository', 'removed'],
      ['a repository that no longer exists', 'removed'],
      ['a link that cannot be followed', 'reported'],
      ['a Code project whose link cannot be followed', 'reported'],
      ['a Code project with broken settings', 'reported'],
      ['a Code project whose folder no longer exists', 'removed'],
      ['settings that cannot be read', 'reported'],
      ['no settings file', 'removed'],
      ['a null repository list', 'reported'],
      ['a list entry that cannot be read', 'reported'],
      ['an index that cannot be read', 'reported'],
    ])(
      'survive the cleanup of an abandoned project copy (%s: %s)',
      async (attached, outcome) => {
        const copy = await repository('copy');
        const other = await repository('other');
        const nested = path.join(copy, 'repos', 'r01-site');
        mkdirSync(nested, { recursive: true });
        const link = path.join(outside, 'link');
        symlinkSync(copy, link);
        const dotted = path.join(copy, '..tools');
        mkdirSync(dotted);
        const loop = path.join(outside, 'loop');
        symlinkSync(loop, loop);
        const creationKey = 'a'.repeat(64);
        await writeFile(
          path.join(copy, '.git', 'canopy-fork-copy.json'),
          JSON.stringify({
            version: 1,
            creationKey,
            containerId: 'container',
            revisionId: 'revision',
            repositories: [],
          }),
        );
        const journalId = '44444444-4444-4444-8444-444444444444';
        const journal = path.join(
          getOrgProjectSetupsDir(),
          `${journalId}.json`,
        );
        mkdirSync(getOrgProjectSetupsDir(), { recursive: true });
        await writeFile(
          journal,
          JSON.stringify({
            version: 3,
            journalId,
            projectId: '22222222-2222-4222-8222-222222222222',
            organizationId: '11111111-1111-4111-8111-111111111111',
            instanceId: '33333333-3333-4333-8333-333333333333',
            operationId: '55555555-5555-4555-8555-555555555555',
            idempotencyKey: 'b'.repeat(64),
            attemptNonce: '66666666-6666-4666-8666-666666666666',
            fencingGeneration: 1,
            localWorkspaceId: 'unfinished',
            destinationRoot: outside,
            finalPath: copy,
            stagingPath: path.join(outside, `.canopy-setup-${journalId}`),
            phase: 'failed',
            updatedAt: '2026-12-01T10:00:00.000Z',
            copy: {
              creationKey,
              name: 'copy',
              repositories: [
                {
                  relativePath: 'repos/r01-site',
                  name: 'site',
                  repository: null,
                },
              ],
            },
          }),
        );
        const paths: Record<string, string> = {
          'a link to the copy': link,
          'a folder inside the copy': nested,
          'a folder starting with two dots': dotted,
          'another repository': other,
          'a repository that no longer exists': path.join(outside, 'gone'),
          'a link that cannot be followed': loop,
        };
        const codePaths: Record<string, string> = {
          'a Code project whose link cannot be followed': loop,
          'a Code project with broken settings': copy,
          'a Code project whose folder no longer exists': path.join(
            outside,
            'gone',
          ),
        };
        const codePath = codePaths[attached];
        if (attached === 'a Code project with broken settings') {
          const settings = getCanopyJsonPath(copy);
          mkdirSync(path.dirname(settings), { recursive: true });
          await writeFile(settings, '{');
        }
        if (codePath)
          await writeAllSidebarItems([
            ...projects,
            {
              id: 'code',
              name: 'Code',
              type: 'single-repo',
              color: '#123456',
              collapsed: false,
              order: projects.length,
              worktrees: [],
              repoPath: codePath,
            },
          ]);
        await attach('alpha', [codePath ? other : (paths[attached] ?? copy)]);
        const manifest = getWorkspaceConfigPath('alpha');
        if (attached === 'settings that cannot be read')
          await writeFile(manifest, '{"repos":');
        if (attached === 'no settings file') await rm(manifest);
        if (attached === 'a null repository list') {
          const stored: unknown = JSON.parse(await readFile(manifest, 'utf8'));
          await writeFile(
            manifest,
            JSON.stringify(Object.assign({}, stored, { repos: null })),
          );
        }
        if (attached === 'a list entry that cannot be read')
          await writeFile(
            manifest,
            (await readFile(manifest, 'utf8')).replace('"repoPath"', '"path"'),
          );
        if (attached === 'an index that cannot be read')
          await writeFile(getWorkspaceIndexFilePath(), '{"workspaces":');
        __resetSidebarItemsStateForTests();

        const cleanup = createOrgProjectMaterialization({
          ...createProductionDeps(),
          access: () => Promise.reject(new Error('Signed out')),
        }).sweepInterruptedSetups();
        if (outcome === 'reported')
          await expect(cleanup).rejects.toThrow('could not be retired');
        else await cleanup;

        expect(existsSync(nested)).toBe(outcome !== 'removed');
        expect(existsSync(journal)).toBe(outcome === 'reported');
      },
    );
  });

  describe('the folder of a team project with one repository', () => {
    const REFUSED =
      'Couldn\'t use your home folder for projects. Choose or create a folder in it, for example "code".';
    let root: string;
    let home: string;
    let homeSpy: jest.SpyInstance;
    let connections: jest.SpyInstance;
    beforeEach(async () => {
      connections = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockImplementation(() => {
          throw new Error('The background service is not part of this test');
        });
      root = realpathSync(
        await mkdtemp(path.join(os.tmpdir(), 'canopy-team-folder-')),
      );
      home = path.join(root, 'home');
      mkdirSync(home);
      homeSpy = jest.spyOn(os, 'homedir').mockReturnValue(home);
    });
    afterEach(async () => {
      connections.mockRestore();
      homeSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    });

    const setUp = async (
      name: string,
      place: string,
    ): Promise<{
      placed: string[];
      code: unknown;
      message: string | null;
    }> => {
      const organizationId = '11111111-1111-4111-8111-111111111111';
      const projectId = '22222222-2222-4222-8222-222222222222';
      const deps = createProductionDeps();
      const placed: string[] = [];
      const materialization = createOrgProjectMaterialization({
        ...deps,
        access: () =>
          Promise.resolve({
            enabled: true,
            accountId: 'account',
            context: { kind: 'organization', organizationId },
            capabilities: ['org-projects-v1'],
          }),
        resolveDeviceId: () => Promise.resolve('device'),
        preferences: () => Promise.resolve({}),
        hasPersonalRelationship: () => Promise.resolve(false),
        resolveTokenSource: () => Promise.resolve('none'),
        catalog: {
          ...deps.catalog,
          list: () =>
            Promise.resolve({
              context: organizationId,
              revision: 'r1',
              fetchedAt: '2026-12-27T00:00:00.000Z',
              stale: false,
              error: null,
              projects: [
                {
                  id: projectId,
                  organizationId,
                  name: 'site',
                  description: null,
                  kind: 'CODE',
                  purpose: 'project',
                  visibility: 'organization',
                  memberOwned: false,
                  location: 'LOCAL',
                  repository: {
                    provider: 'github',
                    host: 'github.com',
                    owner: 'acme',
                    name,
                    defaultBranch: 'main',
                    verification: 'VERIFIED',
                    providerRepoId: '1',
                  },
                  state: 'ACTIVE',
                  revision: 1,
                  authorizationVersion: 1,
                  defaultListed: true,
                  preference: 'FOLLOW_DEFAULTS',
                  listed: true,
                  capabilities: {
                    administer: false,
                    use: true,
                    manageCloud: false,
                  },
                  instance: null,
                },
              ],
            }),
        },
        cloud: {
          ...deps.cloud,
          claim: () =>
            Promise.resolve({
              instanceId: '33333333-3333-4333-8333-333333333333',
              operationId: '44444444-4444-4444-8444-444444444444',
              fencingGeneration: 1,
              state: 'CLAIMED',
            }),
          detach: () => Promise.resolve(),
        },
        git: {
          ...deps.git,
          clone: async (_url, destination) => {
            const dir = deps.paths.setupsDir();
            for (const file of await readdir(dir)) {
              const stored: unknown = JSON.parse(
                await readFile(path.join(dir, file), 'utf8'),
              );
              if (
                typeof stored === 'object' &&
                stored !== null &&
                'stagingPath' in stored &&
                stored.stagingPath === destination &&
                'finalPath' in stored &&
                typeof stored.finalPath === 'string'
              )
                placed.push(stored.finalPath);
            }
            throw new Error('The clone is not part of this test');
          },
        },
      });
      const failed = new Promise<{ code: unknown; message: string | null }>(
        (resolve) => {
          const stop = materialization.subscribe((progress) => {
            if (progress.state !== 'failed') return;
            stop();
            resolve({ code: progress.errorCode, message: progress.message });
          });
        },
      );
      await materialization.startSetup(projectId, place);
      return { placed, ...(await failed) };
    };

    it.each<[string, string[], string]>([
      ['site', [], 'site'],
      ['.notes', [], '_notes'],
      ['.git', [], '_git'],
      ['.github', ['.github'], '_github'],
      ['.github', ['_github'], '_github-333333'],
    ])(
      'a repository %s beside the folders %j gets the folder %s',
      async (name, present, expected) => {
        for (const folder of present) {
          mkdirSync(path.join(root, folder));
          writeFileSync(path.join(root, folder, 'README'), 'kept');
        }

        const { placed } = await setUp(name, root);

        expect(placed).toEqual([path.join(root, expected)]);
        for (const folder of present)
          expect(readFileSync(path.join(root, folder, 'README'), 'utf8')).toBe(
            'kept',
          );
      },
    );

    it.each<[string, () => string]>([
      ['the home folder', (): string => home],
      [
        'the home folder with a slash at its end',
        (): string => `${home}${path.sep}`,
      ],
      [
        'a link to the home folder',
        (): string => {
          const link = path.join(root, 'link');
          symlinkSync(home, link);
          return link;
        },
      ],
    ])('refuses %s as the place of a new project', async (_, place) => {
      const result = await setUp('site', place());

      expect(result).toEqual({
        placed: [],
        code: 'invalid-destination',
        message: REFUSED,
      });
      expect(readdirSync(home)).toEqual([]);
    });

    it('takes a folder in the home folder', async () => {
      const place = path.join(home, 'code');
      mkdirSync(place);

      const { placed } = await setUp('site', place);

      expect(placed).toEqual([path.join(place, 'site')]);
    });

    it('takes a place when the home folder can not be read', async () => {
      homeSpy.mockReturnValue(path.join(root, 'away'));
      const place = path.join(root, 'work');
      mkdirSync(place);

      const { placed } = await setUp('site', place);

      expect(placed).toEqual([path.join(place, 'site')]);
    });

    it('takes a place on a disk that gives each folder the inode 0', async () => {
      const place = path.join(root, 'work');
      mkdirSync(place);
      const real = fsPromises.stat;
      const inodes = jest
        .spyOn(fsPromises, 'stat')
        .mockImplementation((target, options) =>
          real(target, options).then((stats) =>
            options?.bigint === true && (target === home || target === place)
              ? new Proxy(stats, {
                  get: (from, key, receiver): unknown =>
                    key === 'ino'
                      ? BigInt(0)
                      : Reflect.get(from, key, receiver),
                })
              : stats,
          ),
        );
      try {
        const { placed } = await setUp('site', place);

        expect(placed).toEqual([path.join(place, 'site')]);
      } finally {
        inodes.mockRestore();
      }
    });
  });

  it("keeps a Cowork project's repository list and unknown settings when a repository is added as another project", async () => {
    const manifest = getWorkspaceConfigPath('alpha');
    const stored: unknown = JSON.parse(await readFile(manifest, 'utf8'));
    const repos = [
      {
        id: 'site',
        name: 'site',
        repoPath: path.join(dataDir, 'site'),
        futureField: 'kept',
      },
    ];
    const cowork = {
      createdAt: '2026-09-01T00:00:00.000Z',
      futureSetting: { kept: true },
    };
    await writeFile(
      manifest,
      JSON.stringify(Object.assign({}, stored, { repos, cowork })),
    );
    __resetSidebarItemsStateForTests();
    const added = path.join(dataDir, 'added');
    mkdirSync(added);
    await git.initGitRepo(added);

    await findOrCreateSingleRepoWorkspaceForRepo(added, 'Added', {
      localWorkspaceId: 'added',
    });

    expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'added']);
    expect(JSON.parse(await readFile(manifest, 'utf8'))).toMatchObject({
      type: 'cowork',
      repos,
      cowork,
    });
  });

  it('gives a repository project an ID that is not the older ID of a moved project', async () => {
    const added = path.join(dataDir, 'added');
    mkdirSync(added);
    await git.initGitRepo(added);
    await writeCoworkMigrationMap({ shop: 'moved-shop' });
    try {
      const { workspace, created } =
        await findOrCreateSingleRepoWorkspaceForRepo(added, 'Shop');
      expect(created).toBe(true);
      expect(await readIndexIds()).toContain(workspace.id);
      expect(workspace.id).not.toBe('shop');
    } finally {
      coworkMigrationMapTestExports.resetCache();
    }
  });

  it('gives an existing folder that is named "Standalone chat" an ID that no single chat uses', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'canopy-folder-'));
    try {
      const folder = path.join(outside, 'Standalone chat');
      mkdirSync(folder);

      const added = await importWorkspaceFromRepoPath(folder);

      expect(added).toMatchObject({ type: 'cowork', name: 'Standalone chat' });
      expect(added.id).toBe('standalone-chat-2');
      expect(await readIndexIds()).toContain(added.id);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('does not provision over an indexed unreadable Chats default on repeated lists', async () => {
    await listCoworkWorkspacesAsChatProjects();
    const manifest = getWorkspaceConfigPath(DEFAULT_COWORK_WORKSPACE_ID);
    const damaged = Buffer.from('{"version":');
    await writeFile(manifest, damaged);
    __resetSidebarItemsStateForTests();
    const index = await readFile(getWorkspaceIndexFilePath());
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(
        (await listCoworkWorkspacesAsChatProjects()).map(({ id }) => id),
      ).toEqual(['alpha', 'beta', 'gamma']);
      expect(await readFile(manifest)).toEqual(damaged);
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(index);
    }
  });

  it('keeps a backup of the previous index before each rewrite', async () => {
    await writeAllSidebarItems([...projects, coworkItem('delta', 3)]);

    expect(await readIndexIdsAt(`${getWorkspaceIndexFilePath()}.bak`)).toEqual([
      'alpha',
      'beta',
      'gamma',
    ]);
  });

  it('never drops entries when a full save races the default-project listing', async () => {
    const saved = (await readAllSidebarItems()).items;

    for (let round = 0; round < 25; round += 1) {
      await Promise.all([
        writeAllSidebarItems(saved, { preserveUnmentionedWorkspaceIds: true }),
        listCoworkWorkspacesAsChatProjects(),
        writeAllSidebarItems(saved, { preserveUnmentionedWorkspaceIds: true }),
      ]);
      expect(await readIndexIds()).toEqual(
        expect.arrayContaining(['alpha', 'beta', 'gamma']),
      );
    }
  }, 120_000);

  describe('finding a task by its project and task IDs', () => {
    const worktreeId = '11111111-1111-4111-8111-111111111111';
    const at = '2026-01-01T00:00:00.000Z';
    const repository = (
      id: string,
    ): Record<'id' | 'name' | 'repoPath', string> => ({
      id,
      name: id,
      repoPath: `/${id}`,
    });
    const mixedManifest = {
      version: 2,
      type: 'cowork',
      repos: [repository('web'), repository('api')],
    };
    const worktree = {
      uuid: worktreeId,
      displayName: 'otter',
      storageKey: 'otter',
      branchName: 'otter',
      createdAt: at,
      includedRepoIds: ['web'],
    };
    const save = (name: string, value: unknown): void =>
      writeFileSync(
        path.join(dataDir, 'workspaces', 'alpha', name),
        JSON.stringify(value),
      );
    const saveIndex = (...types: string[]): void =>
      writeFileSync(
        getWorkspaceIndexFilePath(),
        JSON.stringify({
          version: 1,
          workspaces: types.map((type) => ({
            ...coworkItem('alpha', 0),
            type,
          })),
        }),
      );
    const saveSharedTasks = (...ids: string[]): void =>
      save('work-entries.json', {
        version: 1,
        entries: ids.map((id) => ({ id, createdAt: at })),
      });
    const find = (
      taskId: string,
      mixedProjects?: boolean,
    ): Promise<ProjectTaskAnswer> =>
      createProjectTaskLookup({ dataRoot: dataDir, mixedProjects })({
        projectId: 'alpha',
        taskId,
      });

    it('keeps refusing a project that holds both kinds of task until that ships', async () => {
      saveSharedTasks('notes');
      await expect(find('notes')).resolves.toMatchObject({
        answer: 'found',
        task: { kind: 'shared_folder', taskId: 'notes' },
      });

      save('workspace.json', mixedManifest);
      save('worktrees.json', { version: 2, worktrees: [worktree] });
      for (const taskId of ['notes', 'home', worktreeId])
        await expect(find(taskId)).resolves.toEqual({
          answer: 'unavailable',
          reason: 'project_unreadable',
        });
    });

    it("keeps today's Cowork tasks when a stray worktree list or the task list is damaged", async () => {
      saveSharedTasks('notes');
      for (const list of [
        { version: 3, worktrees: [] },
        { version: 2, worktrees: [{ ...worktree, uuid: 'damaged' }] },
        { version: 2, worktrees: [{ ...worktree, storageKey: 'notes' }] },
      ]) {
        save('worktrees.json', list);
        for (const mixedProjects of [false, true]) {
          await expect(find('home', mixedProjects)).resolves.toMatchObject({
            answer: 'found',
            task: { kind: 'home' },
          });
          await expect(find('notes', mixedProjects)).resolves.toMatchObject({
            answer: 'found',
            task: { kind: 'shared_folder', taskId: 'notes' },
          });
        }
      }

      save('work-entries.json', { version: 1, entries: 'damaged' });
      await expect(find('home')).resolves.toMatchObject({
        answer: 'found',
        task: { kind: 'home' },
      });
      await expect(find('notes')).resolves.toEqual({
        answer: 'unavailable',
        reason: 'work_entries_unreadable',
      });
    });

    it('tells a worktree task from a shared-folder task and reports two owners of one ID', async () => {
      save('workspace.json', mixedManifest);
      save('worktrees.json', { version: 2, worktrees: [worktree] });
      await expect(find('home', true)).resolves.toMatchObject({
        answer: 'found',
        task: { kind: 'home' },
        revisions: { workEntries: null },
      });
      await expect(find('gone', true)).resolves.toMatchObject({
        answer: 'missing',
        listsNotFound: ['work_entries'],
      });

      saveSharedTasks('notes');
      await expect(find('notes', true)).resolves.toMatchObject({
        answer: 'found',
        task: { kind: 'shared_folder', taskId: 'notes' },
      });
      for (const taskId of [worktreeId, 'otter'])
        await expect(find(taskId, true)).resolves.toMatchObject({
          answer: 'found',
          task: {
            kind: 'worktree',
            taskId: worktreeId,
            repositoryIds: ['web'],
            ready: true,
          },
        });
      await expect(find('gone', true)).resolves.toMatchObject({
        answer: 'missing',
        listsNotFound: [],
      });

      saveSharedTasks('notes', worktreeId);
      for (const taskId of [worktreeId, 'otter'])
        await expect(find(taskId, true)).resolves.toMatchObject({
          answer: 'ambiguous',
        });
    });

    it('counts the built-in home for both keys of a mixed worktree', async () => {
      save('workspace.json', mixedManifest);
      save('worktrees.json', {
        version: 2,
        worktrees: [{ ...worktree, storageKey: 'home' }],
      });
      for (const key of ['home', worktreeId])
        await expect(find(key, true)).resolves.toMatchObject({
          answer: 'ambiguous',
        });

      saveIndex('multi-repo');
      save('workspace.json', { version: 1 });
      for (const key of ['home', worktreeId])
        await expect(find(key, true)).resolves.toMatchObject({
          answer: 'found',
          task: { kind: 'worktree', taskId: worktreeId, repositoryIds: null },
        });
    });

    it('refuses conflicting project types before deciding whether home exists', async () => {
      const unavailable = {
        answer: 'unavailable',
        reason: 'project_unreadable',
      };
      save('workspace.json', { version: 1 });
      await expect(find('home')).resolves.toEqual(unavailable);
      save('workspace.json', { version: 1, type: 'cowork' });
      saveIndex('multi-repo');
      await expect(find('home')).resolves.toEqual(unavailable);
      saveIndex('cowork', 'multi-repo');
      await expect(find('home')).resolves.toEqual(unavailable);
    });

    it('distinguishes a split in progress from an interrupted split', async () => {
      save('workspace.json', mixedManifest);
      const split = { ...worktree, splitRecoveryRequired: true };
      for (const { state, phase } of [
        { state: { setupPhase: 'git-pending' }, phase: 'creating' },
        { state: { healthIssue: { status: 'broken' } }, phase: 'needs_repair' },
      ]) {
        save('worktrees.json', {
          version: 2,
          worktrees: [{ ...split, ...state }],
        });
        await expect(find(worktreeId, true)).resolves.toMatchObject({
          answer: 'pending',
          phase,
          task: { ready: false, repositoryIds: ['web'] },
        });
      }
    });

    it('requires a readable shared task list to rule out a second home in a mixed project', async () => {
      save('workspace.json', mixedManifest);
      save('worktrees.json', { version: 2, worktrees: [] });
      saveSharedTasks('home');
      await expect(find('home', true)).resolves.toMatchObject({
        answer: 'ambiguous',
      });
      save('work-entries.json', {
        version: 1,
        entries: [{ id: 'home', createdAt: at }, null],
      });
      await expect(find('home', true)).resolves.toEqual({
        answer: 'unavailable',
        reason: 'work_entries_unreadable',
      });
    });

    it('refuses to run a task while it or its project is being removed', async () => {
      save('workspace.json', mixedManifest);
      save('worktrees.json', { version: 2, worktrees: [worktree] });
      saveSharedTasks('notes', 'drafts');
      const mayRun = createTaskRunCheck({
        dataRoot: dataDir,
        mixedProjects: true,
        isRetiringSharedTask: ({ worktreeId }) =>
          Promise.resolve(worktreeId === 'drafts'),
      });
      const answers = async (): Promise<string[]> => {
        const tasks = [worktreeId, 'notes', 'drafts', 'home'];
        const results = await Promise.all(
          tasks.map((taskId) => mayRun({ projectId: 'alpha', taskId })),
        );
        return results.map(({ answer }) => answer);
      };
      const journals = path.join(dataDir, 'w5', 'destructive-lifecycles');
      mkdirSync(journals, { recursive: true });
      const saveRemoval = (slotOf: string | undefined, value: unknown): void =>
        writeFileSync(
          path.join(journals, lifecycleJournalSlotName('alpha', slotOf)),
          JSON.stringify(value),
        );
      const removal = {
        version: 1,
        operationId: worktreeId,
        operation: 'worktree-delete',
        workspaceId: 'alpha',
        worktreeId,
        directoryIdentity: null,
        state: 'active',
        steps: [],
      };
      const others = ['found', 'being_removed', 'found'];
      await expect(answers()).resolves.toEqual(['found', ...others]);
      saveRemoval(worktreeId, removal);
      await expect(answers()).resolves.toEqual(['being_removed', ...others]);
      for (const unclear of ['damaged', { ...removal, worktreeId: 'other' }]) {
        saveRemoval(worktreeId, unclear);
        await expect(answers()).resolves.toEqual(['unavailable', ...others]);
      }
      saveRemoval(undefined, {
        ...removal,
        operation: 'workspace-delete',
        worktreeId: undefined,
      });
      await expect(answers()).resolves.toEqual(Array(4).fill('being_removed'));
      const alias = path.join(dataDir, 'workspaces', 'Alpha');
      mkdirSync(alias, { recursive: true });
      writeFileSync(
        path.join(alias, 'workspace.json'),
        JSON.stringify({ version: 1, type: 'cowork' }),
      );
      await expect(
        mayRun({ projectId: 'Alpha', taskId: 'home' }),
      ).resolves.toEqual({ answer: 'unavailable', reason: 'project_missing' });
    });

    it('never calls a task a shared folder while a worktree could own its ID', async () => {
      save('workspace.json', mixedManifest);
      saveSharedTasks('notes');
      await expect(find('notes', true)).resolves.toEqual({
        answer: 'unavailable',
        reason: 'worktrees_missing',
      });

      for (const list of [
        { version: 3, worktrees: [] },
        { version: 2, worktrees: [{ ...worktree, uuid: 'damaged' }] },
      ]) {
        save('worktrees.json', list);
        for (const taskId of ['notes', 'home', 'gone'])
          await expect(find(taskId, true)).resolves.toEqual({
            answer: 'unavailable',
            reason: 'worktrees_unreadable',
          });
      }

      save('worktrees.json', {
        version: 2,
        worktrees: [{ ...worktree, includedRepoIds: undefined }],
      });
      await expect(find(worktreeId, true)).resolves.toEqual({
        answer: 'unavailable',
        reason: 'repositories_unknown',
      });
    });

    const web = repository('web');
    const api = repository('api');
    const both = [web, api];
    it.each([
      { name: 'one repository', project: { type: 'single-repo' } },
      { name: 'no list of its own', project: { repos: both } },
      {
        name: 'a list without a repository the project has',
        project: { repos: both },
        included: ['web'],
      },
      {
        name: 'a list with a repository the project removed',
        project: { repos: [web] },
        included: ['web', 'api'],
      },
      {
        name: 'a damaged list',
        project: { repos: both },
        included: 'damaged',
      },
      {
        name: 'a damaged repository',
        project: { repos: [web, { id: 'api' }] },
        included: ['web', 'api'],
      },
      {
        name: 'a hidden repository',
        project: { repos: both, suppressedRepoIds: ['api'] },
      },
    ])(
      'finds a Code worktree without saying which repositories it has: $name',
      async ({ project, included }) => {
        const manifest = { version: 1, type: 'multi-repo', ...project };
        saveIndex(manifest.type);
        save('workspace.json', manifest);
        save('worktrees.json', {
          version: 2,
          worktrees: [{ ...worktree, includedRepoIds: included }],
        });
        await expect(find(worktreeId)).resolves.toMatchObject({
          answer: 'found',
          task: { kind: 'worktree', taskId: worktreeId, repositoryIds: null },
        });
      },
    );

    const tooLong = 'r'.repeat(513);
    it.each([
      {
        name: 'its whole list',
        repos: both,
        included: ['web', 'api'],
        ok: true,
      },
      {
        name: 'damage outside its list',
        repos: [web, { id: 'api' }],
        included: ['web'],
        ok: true,
      },
      {
        name: 'a repository the project lists twice',
        repos: [web, api, api],
        included: ['web', 'api'],
        ok: true,
      },
      { name: 'an empty list', repos: both, included: [] },
      { name: 'a list that is not a list', repos: both, included: 'web' },
      {
        name: 'a repository named twice',
        repos: both,
        included: ['web', 'web'],
      },
      {
        name: 'a repository the project lacks',
        repos: [web],
        included: ['web', 'api'],
      },
      {
        name: 'project repositories that are not a list',
        repos: { web },
        included: ['web'],
      },
      {
        name: 'a repository without a name',
        repos: [web, { ...api, name: undefined }],
        included: ['web', 'api'],
      },
      {
        name: 'a repository without a path',
        repos: [web, { ...api, repoPath: undefined }],
        included: ['web', 'api'],
      },
      {
        name: 'an ID that is a number',
        repos: [web, { ...api, id: 7 }],
        included: ['web', 7],
      },
      {
        name: 'an empty ID',
        repos: [web, repository('')],
        included: ['web', ''],
      },
      {
        name: 'an over-long ID',
        repos: [web, repository(tooLong)],
        included: ['web', tooLong],
      },
    ])(
      'names the repositories of a Cowork worktree only when its list is sound: $name',
      async ({ repos, included, ok }) => {
        save('workspace.json', { ...mixedManifest, repos });
        save('worktrees.json', {
          version: 2,
          worktrees: [{ ...worktree, includedRepoIds: included }],
        });
        await expect(find(worktreeId, true)).resolves.toMatchObject(
          ok
            ? { answer: 'found', task: { repositoryIds: included } }
            : { answer: 'unavailable', reason: 'repositories_unknown' },
        );
      },
    );

    const long = 'n'.repeat(513);
    it.each([
      { name: 'a long name', damage: { displayName: long } },
      {
        name: 'a long name before it is ready',
        damage: { displayName: long, setupPhase: 'git-pending' },
      },
      { name: 'a long storage key', damage: { storageKey: long } },
    ])(
      'refuses a worktree the service would reject: $name',
      async ({ damage }) => {
        save('workspace.json', mixedManifest);
        save('worktrees.json', {
          version: 2,
          worktrees: [{ ...worktree, ...damage }],
        });
        await expect(find(worktreeId, true)).resolves.toEqual({
          answer: 'unavailable',
          reason: 'worktrees_unreadable',
        });
      },
    );

    it('refuses a shared-folder task the service would reject', async () => {
      saveSharedTasks('notes', long);
      await expect(find(long)).resolves.toEqual({
        answer: 'unavailable',
        reason: 'work_entries_unreadable',
      });
    });
  });

  describe('unknown index data (CAN-3800)', () => {
    beforeEach(addUnknownIndexData);

    it('keeps unknown fields and unreadable entries through a full save', async () => {
      await writeAllSidebarItems(
        projects.map((project) =>
          project.id === 'alpha' ? { ...project, collapsed: true } : project,
        ),
      );

      const index = await readIndexDocument();
      expect(index.futureTopLevel).toEqual({ enabled: true });
      const alpha = index.workspaces.find((entry) => entry.id === 'alpha');
      expect(alpha).toMatchObject({ collapsed: true, futureField: 'kept' });
      expect(alpha).not.toHaveProperty('pinned');
      expect(index.workspaces).toContainEqual(FUTURE_ENTRY);
    });

    it('keeps an unreadable entry when setting the activity order', async () => {
      expect(
        await setWorkspaceActivitySectionOrder('beta', ['plans', 'summary']),
      ).toBe(true);

      const index = await readIndexDocument();
      expect(
        index.workspaces.find((entry) => entry.id === 'beta'),
      ).toMatchObject({ activitySectionOrder: ['plans', 'summary'] });
      expect(index.workspaces).toContainEqual(FUTURE_ENTRY);
      expect(
        index.workspaces.find((entry) => entry.id === 'alpha'),
      ).toMatchObject({ futureField: 'kept', pinned: true });
    });
  });
});

describe('workspace cleanup persistence integrity', () => {
  const sites = ['discard', 'split', 'composition'] as const;
  type Site = (typeof sites)[number];
  const owner = {
    type: 'organization',
    organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    projectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    instanceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    bindingGeneration: 2,
  } as const;
  let dir: string;
  let root: string;
  let originalDataDir: string | undefined;
  let host: W5CommitLogHost;
  let commits: W5CommitRequest[];

  function seed(file: string, value: unknown): void {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(
      target,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  }
  function bytes(file: string): string {
    return readFileSync(path.join(root, file), 'utf8');
  }
  function index(ids: readonly string[]): void {
    seed('index.json', {
      version: 1,
      future: { retained: true },
      workspaces: ids.map((id, order) => coworkItem(id, order)),
    });
  }
  function prepare(site: Site): void {
    index(site === 'discard' ? ['other'] : ['a', 'other']);
    seed('a/workspace.json', {
      version: 1,
      type: 'cowork',
      repos: [],
      owner,
    });
    seed('a/worktrees.json', { version: 1, worktrees: [] });
    seed('other/workspace.json', { sentinel: 'other manifest' });
    seed('other/worktrees.json', { sentinel: 'other list' });
  }
  async function cleanup(site: Site): Promise<void> {
    if (site === 'discard') {
      await discardCoworkWorkspaceRecord({
        source: 'org_cowork_discard',
        workspaceId: 'a',
        projectId: owner.projectId,
      });
    } else if (site === 'split') {
      await removeSplitCreatedWorkspace({
        source: 'temporary_split',
        workspaceId: 'a',
        worktreeIds: [],
        containsRollbackData: () => Promise.resolve(false),
      });
    } else {
      await cleanupCompositionDestination({
        source: 'workspace_combine',
        workspaceId: 'a',
      });
    }
  }
  function revision(): Promise<number> {
    return host.revision({ kind: 'workspace', workspaceId: 'a' });
  }
  function expectRecordsPresent(): void {
    expect(existsSync(path.join(root, 'a/workspace.json'))).toBe(true);
    expect(existsSync(path.join(root, 'a/worktrees.json'))).toBe(true);
  }
  function expectRecordsAbsent(): void {
    expect(existsSync(path.join(root, 'a/workspace.json'))).toBe(false);
    expect(existsSync(path.join(root, 'a/worktrees.json'))).toBe(false);
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'w5-cleanup-')));
    root = path.join(dir, 'data/workspaces');
    mkdirSync(root, { recursive: true });
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = path.join(dir, 'data');
    __resetSidebarItemsStateForTests();
    mockTruncateNextIndexRead = false;
    jest.clearAllMocks();
    host = workspaceCommitHost(dir, root);
    commits = [];
    const commit = host.commit.bind(host);
    jest.spyOn(host, 'commit').mockImplementation(async (request) => {
      const result = await commit(request);
      commits.push(request);
      return result;
    });
    __setDesktopW5FileStoreForTests(createW5CommitLogFileStore(() => host));
  });
  afterEach(async () => {
    await settleDetachedWork();
    __setDesktopW5FileStoreForTests(nodeW5FileStore);
    await host.shutdown();
    jest.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a temporary project visible until its last worktree removal commits', async () => {
    const worktree = {
      uuid: '44444444-4444-4444-8444-444444444444',
      displayName: 'pending',
      branchName: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await writeAllSidebarItems([
      {
        id: 'temporary',
        name: 'Temporary',
        type: 'multi-repo',
        color: '#123456',
        collapsed: false,
        order: 0,
        worktrees: [worktree],
        repos: [],
        temporary: true,
      },
    ]);
    const { promise: writing, resolve: started } =
      Promise.withResolvers<void>();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const refusal = new Error('List write refused');
    jest.spyOn(host, 'commit').mockImplementationOnce(async () => {
      started();
      await held;
      throw refusal;
    });
    const remove = (): Promise<unknown> =>
      withW5Commit({ operation: 'w5.worktree_list.write' }, () =>
        removeWorkspaceWorktrees('temporary', () => true),
      );
    const removal = remove();
    const rejected = expect(removal).rejects.toBe(refusal);
    try {
      await writing;
      await expect(
        readPersonalProjectPreviewRows(AbortSignal.timeout(2_500)),
      ).resolves.toEqual([
        expect.objectContaining({ workspaceId: 'temporary' }),
      ]);
      expect(
        isWorkspaceWorktreeRecentlyRemoved('temporary', worktree.uuid),
      ).toBe(false);
    } finally {
      release();
      await rejected;
      await flushPreferencesWrites();
    }
    await expect(
      readPersonalProjectPreviewRows(AbortSignal.timeout(2_500)),
    ).resolves.toEqual([expect.objectContaining({ workspaceId: 'temporary' })]);
    await expect(remove()).resolves.toHaveLength(1);
    expect(isWorkspaceWorktreeRecentlyRemoved('temporary', worktree.uuid)).toBe(
      true,
    );
    await expect(
      readPersonalProjectPreviewRows(AbortSignal.timeout(2_500)),
    ).resolves.toEqual([]);
  });

  it.each(sites)(
    '%s removes records durably and refuses a peer edit captured before deletion',
    async (site) => {
      prepare(site);
      seed('a/child', 'non-W5 child');
      const peer = createW5CommitLogFileStore(() => host);
      const target = path.join(root, 'a/workspace.json');
      const before = await peer.read(target);
      if (before.state !== 'present') throw new Error('Expected manifest');
      await cleanup(site);
      expect(existsSync(path.join(root, 'a'))).toBe(false);
      expect(await revision()).toBe(site === 'composition' ? 2 : 1);
      expect(await host.revision({ kind: 'workspaces' })).toBe(
        site === 'discard' ? 0 : 1,
      );
      await expect(
        withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
          peer.replace(target, '{}', WORKSPACE_MANIFEST_STORAGE, {
            operation: 'test.stale.peer',
            advance: [{ kind: 'workspace', workspaceId: 'a' }],
            previousRaw: before.raw,
          }),
        ),
      ).rejects.toBeInstanceOf(W5FileWriteRefusedError);
      await expect(
        peer.withCommit(
          {
            operation: 'test.stale.revision',
            expectedRevisions: [
              {
                resource: { kind: 'workspace', workspaceId: 'a' },
                revision: 0,
              },
            ],
          },
          async () => {},
        ),
      ).rejects.toBeInstanceOf(W5RevisionConflictError);
      expectRecordsAbsent();
      expect(bytes('other/workspace.json')).toContain('other manifest');
      expect(bytes('other/worktrees.json')).toContain('other list');
      expect(bytes('index.json')).toContain('retained');
      expect(await readIndexIds()).toEqual(['other']);
      expect((await host.recoveryReport()).recoveryRequired).toEqual([]);
    },
  );

  it.each(['discard', 'composition'] as const)(
    '%s fences revision-only peer edits to removed list rows',
    async (site) => {
      prepare(site);
      seed('a/worktrees.json', {
        version: 1,
        worktrees: [
          {
            id: 'entry',
            createdAt: '2026-11-01T00:00:00Z',
            branchName: 'topic',
          },
        ],
      });
      const peer = createW5CommitLogFileStore(() => host);
      const resource = { kind: 'worktrees', workspaceId: 'a' } as const;
      const [captured] = await peer.readRevisions([resource]);
      if (!captured) throw new Error('Expected list revision');
      const before = captured.revision;
      await cleanup(site);
      expect(await host.revision(resource)).toBe(before + 1);
      expect(
        await host.revision({
          kind: 'worktree',
          workspaceId: 'a',
          worktreeId: ENTRY_WORKTREE_ID,
        }),
      ).toBe(1);
      await expect(
        peer.withCommit(
          {
            operation: 'test.stale.list',
            expectedRevisions: [{ resource, revision: before }],
          },
          async () => {},
        ),
      ).rejects.toBeInstanceOf(W5RevisionConflictError);
      expect((await host.recoveryReport()).recoveryRequired).toEqual([]);
    },
  );

  it.each([
    { site: 'discard', record: 'worktrees.json' },
    { site: 'composition', record: 'worktrees.json' },
    { site: 'composition', record: 'workspace.json' },
    { site: 'split', record: 'workspace.json' },
  ] as const)(
    '$site removes readable corrupt $record without a new preflight',
    async ({ site, record }) => {
      prepare(site);
      seed(`a/${record}`, '{broken');
      await cleanup(site);
      expectRecordsAbsent();
      expect(await revision()).toBe(site === 'composition' ? 2 : 1);
      expect(await host.revision({ kind: 'worktrees', workspaceId: 'a' })).toBe(
        record === 'worktrees.json' ? 1 : 0,
      );
      expect(
        await host.revision({
          kind: 'worktree',
          workspaceId: 'a',
          worktreeId: ENTRY_WORKTREE_ID,
        }),
      ).toBe(0);
    },
  );

  it('core.workspace.create discard boundary removes matching staging even before an index exists', async () => {
    prepare('discard');
    rmSync(path.join(root, 'index.json'));
    await cleanup('discard');
    expectRecordsAbsent();
    expect(await revision()).toBe(1);
    expect(await host.revision({ kind: 'workspaces' })).toBe(0);
    expect(existsSync(path.join(root, 'other/workspace.json'))).toBe(true);
  });

  it.each(sites)(
    '%s retains a peer-created manifest after the deletion commit',
    async (site) => {
      prepare(site);
      const peer = createW5CommitLogFileStore(() => host);
      const target = path.join(root, 'a/workspace.json');
      const fs = jest.requireMock<typeof FsPromises>('node:fs/promises');
      const removeDirectory = fs.rmdir;
      jest
        .spyOn(fs, 'rmdir')
        .mockImplementationOnce(async (directory, options) => {
          const missing = await peer.read(target);
          if (missing.state !== 'absent')
            throw new Error('Expected removed manifest');
          await withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
            peer.replace(
              target,
              '{"peer":"kept"}',
              WORKSPACE_MANIFEST_STORAGE,
              {
                operation: 'test.peer.recreate',
                advance: [{ kind: 'workspace', workspaceId: 'a' }],
                previousRaw: null,
              },
            ),
          );
          return removeDirectory(directory, options);
        });
      await cleanup(site);
      expect(bytes('a/workspace.json')).toBe('{"peer":"kept"}');
      expect(existsSync(path.join(root, 'a'))).toBe(true);
      expect((await host.recoveryReport()).recoveryRequired).toEqual([]);
    },
  );

  it.each(sites)(
    '%s preserves records when Q2(b) child preparation fails',
    async (site) => {
      prepare(site);
      seed('a/busy-child', 'keep');
      const manifest = bytes('a/workspace.json');
      const list = bytes('a/worktrees.json');
      const fs = jest.requireMock<typeof FsPromises>('node:fs/promises');
      const remove = fs.rm;
      const busy = Object.assign(new Error('busy child'), { code: 'EBUSY' });
      jest.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
        if (target === path.join(root, 'a/busy-child')) throw busy;
        return remove(target, options);
      });
      if (site === 'composition')
        await expect(cleanup(site)).resolves.toBeUndefined();
      else await expect(cleanup(site)).rejects.toBe(busy);
      expect(bytes('a/busy-child')).toBe('keep');
      expect(bytes('a/workspace.json')).toBe(manifest);
      expect(bytes('a/worktrees.json')).toBe(list);
      expect(await revision()).toBe(site === 'composition' ? 1 : 0);
      expect(commits).toHaveLength(site === 'composition' ? 1 : 0);
      expect(await readIndexIds()).toEqual(
        site === 'composition' || site === 'discard'
          ? ['other']
          : ['a', 'other'],
      );
    },
  );

  it.each(sites)(
    '%s never runs the final remover after a refused records commit',
    async (site) => {
      prepare(site);
      seed('a/child', 'removed before commit');
      const manifest = bytes('a/workspace.json');
      const list = bytes('a/worktrees.json');
      const commit = jest.spyOn(host, 'commit').getMockImplementation();
      if (!commit) throw new Error('Expected worker commit binding');
      const refusal = new Error('records refused');
      jest.spyOn(host, 'commit').mockImplementation(async (request) => {
        if (request.files.some((file) => file.contents === null)) {
          expect(existsSync(path.join(root, 'a/child'))).toBe(false);
          throw refusal;
        }
        return commit(request);
      });
      const fs = jest.requireMock<typeof FsPromises>('node:fs/promises');
      const rmdir = jest.spyOn(fs, 'rmdir');
      if (site === 'composition')
        await expect(cleanup(site)).resolves.toBeUndefined();
      else await expect(cleanup(site)).rejects.toBe(refusal);
      expect(rmdir).not.toHaveBeenCalled();
      expect(bytes('a/workspace.json')).toBe(manifest);
      expect(bytes('a/worktrees.json')).toBe(list);
      expect(await revision()).toBe(site === 'composition' ? 1 : 0);
      expect(await readIndexIds()).toEqual(
        site === 'split' ? ['a', 'other'] : ['other'],
      );
    },
  );

  it.each(sites)(
    '%s leaves committed records removed when final rmdir fails',
    async (site) => {
      prepare(site);
      const fs = jest.requireMock<typeof FsPromises>('node:fs/promises');
      const busy = Object.assign(new Error('busy directory'), {
        code: 'EBUSY',
      });
      jest.spyOn(fs, 'rmdir').mockRejectedValueOnce(busy);
      if (site === 'composition')
        await expect(cleanup(site)).resolves.toBeUndefined();
      else await expect(cleanup(site)).rejects.toBe(busy);
      expectRecordsAbsent();
      expect(existsSync(path.join(root, 'a'))).toBe(true);
      expect(await revision()).toBe(site === 'composition' ? 2 : 1);
      expect(await readIndexIds()).toEqual(['other']);
      if (site === 'split') {
        expect(scheduleDesktopStructureChanged).toHaveBeenCalled();
      }
      expect((await host.recoveryReport()).recoveryRequired).toEqual([]);
    },
  );

  it.each([
    new W5CommitRefusedError(
      'unapplied-change',
      'A file this change writes has a committed change not yet applied.',
    ),
    new W5ProcessFileLockTimeoutError('worktrees.json'),
  ])(
    'split cleanup refused by W5 after staging releases its directory fence (%s)',
    async (refusal) => {
      prepare('split');
      jest.spyOn(host, 'commit').mockRejectedValueOnce(refusal);
      await expect(
        removeSplitCreatedWorkspace({
          source: 'temporary_split',
          workspaceId: 'a',
          worktreeIds: ['entry'],
          containsRollbackData: () => Promise.resolve(false),
        }),
      ).rejects.toBe(refusal);
      expectRecordsPresent();
      expect(await readIndexIds()).toEqual(['a', 'other']);
      expect(
        directoryEffectsAdmitted(
          captureDirectoryEffects(
            path.join(root, 'a', 'worktree-data', 'entry'),
          ),
        ),
      ).toBe(true);
    },
  );

  it.each([null, new Error('persisted data busy')])(
    'split publishes its durable index before rethrowing post-apply data failure (%s)',
    async (failure) => {
      prepare('split');
      jest
        .spyOn(worktreeDataCleanup, 'removePersistedWorktreeDataDirectory')
        .mockRejectedValueOnce(failure);
      await expect(
        removeSplitCreatedWorkspace({
          source: 'temporary_split',
          workspaceId: 'a',
          worktreeIds: [ENTRY_WORKTREE_ID],
          containsRollbackData: () => Promise.resolve(false),
        }),
      ).rejects.toBe(failure);
      expectRecordsAbsent();
      expect(await revision()).toBe(1);
      expect(await readIndexIds()).toEqual(['other']);
      expect(scheduleDesktopStructureChanged).toHaveBeenCalled();
      expect((await host.recoveryReport()).recoveryRequired).toEqual([]);
    },
  );

  it('cleanup shared by core.workspace.composition.combine removes records after a separate refused index cleanup', async () => {
    prepare('composition');
    seed('index.json', '{broken');
    await cleanup('composition');
    expect(bytes('index.json')).toBe('{broken');
    expect(existsSync(path.join(root, 'a'))).toBe(false);
    expect(await revision()).toBe(1);
    expect(await host.revision({ kind: 'workspaces' })).toBe(0);
  });

  it.each(['rows', 'rollback', 'missing', 'corrupt', 'partial'] as const)(
    'core.workspace.composition.split cleanup retains a nonempty or non-authoritative destination (%s)',
    async (state) => {
      prepare('split');
      if (state === 'rows')
        seed('a/worktrees.json', {
          version: 1,
          worktrees: [
            {
              id: 'entry',
              createdAt: '2026-11-01T00:00:00Z',
              branchName: 'topic',
            },
          ],
        });
      if (state === 'missing') rmSync(path.join(root, 'a/worktrees.json'));
      if (state === 'corrupt') seed('a/worktrees.json', '{broken');
      if (state === 'partial')
        seed('a/worktrees.json', {
          version: 1,
          worktrees: [{ id: 'future', futureVersion: 2 }],
        });
      seed('a/child', 'untouched');
      const listBefore = state === 'missing' ? null : bytes('a/worktrees.json');
      const cleanupSplit = removeSplitCreatedWorkspace({
        source: 'temporary_split',
        workspaceId: 'a',
        worktreeIds: [],
        containsRollbackData: () => Promise.resolve(state === 'rollback'),
      });
      if (state === 'missing' || state === 'corrupt' || state === 'partial')
        await expect(cleanupSplit).rejects.toThrow();
      else await expect(cleanupSplit).resolves.toBe(false);
      expect(existsSync(path.join(root, 'a/workspace.json'))).toBe(true);
      expect(bytes('a/child')).toBe('untouched');
      if (listBefore === null)
        expect(existsSync(path.join(root, 'a/worktrees.json'))).toBe(false);
      else expect(bytes('a/worktrees.json')).toBe(listBefore);
      expect(await readIndexIds()).toEqual(['a', 'other']);
      expect(await revision()).toBe(0);
      expect(commits).toEqual([]);
    },
  );

  it('failed temporary creation rejects stale peer writes after record and index commits through both selection routes', async () => {
    seed('index.json', {
      version: 1,
      workspaces: ['a', 'b'].map((id, order) => ({
        id,
        name: id.toUpperCase(),
        type: 'single-repo',
        color: '#123456',
        collapsed: false,
        order,
      })),
    });
    for (const id of ['a', 'b']) {
      const repoPath = path.join(dir, 'repos', id);
      mkdirSync(repoPath, { recursive: true });
      seed(`${id}/workspace.json`, {
        version: 1,
        type: 'single-repo',
        repoPath,
        repos: [],
      });
      seed(`${id}/worktrees.json`, { version: 1, worktrees: [] });
    }
    jest.spyOn(git, 'getRemoteUrl').mockResolvedValue(null);
    const peer = createW5CommitLogFileStore(() => host);
    const commitSpy = jest.spyOn(host, 'commit');
    const commit = commitSpy.getMockImplementation();
    if (!commit) throw new Error('Expected worker commit binding');
    for (const route of ['repositories', 'workspaces'] as const) {
      for (const stage of ['refused', 'records', 'index']) {
        const scope = { kind: 'workspace' as const, workspaceId: 'a-b' };
        const before = await host.revision(scope);
        try {
          const target = path.join(root, 'a-b/workspace.json');
          const captured: { value?: Awaited<ReturnType<typeof peer.read>> } =
            {};
          let failed = false;
          commitSpy.mockImplementation(async (request) => {
            const creating = request.files.some(
              (file) => file.path === target && file.contents !== null,
            );
            const publishing = request.files.some(
              (file) => file.path === path.join(root, 'index.json'),
            );

            const shouldFail =
              !failed && (stage === 'index' ? publishing : creating);
            if (shouldFail && stage === 'refused') {
              failed = true;
              throw new Error('create unavailable');
            }
            const result = await commit(request);
            if (creating) captured.value = await peer.read(target);
            if (shouldFail) {
              failed = true;
              throw new Error('create answer lost');
            }
            return result;
          });
          const select =
            route === 'repositories'
              ? createOrReuseTemporaryWorkspaceFromRepos(
                  ['a', 'b'].map((id) => ({
                    name: id.toUpperCase(),
                    path: path.join(dir, 'repos', id),
                  })),
                )
              : createOrReuseTemporaryWorkspaceFromWorkspaces(['b', 'a']);
          await expect(select).rejects.toThrow(/unavailable|answer lost/);
          expect(existsSync(path.join(root, 'a-b'))).toBe(false);
          expect(await readIndexIds()).toEqual(['a', 'b']);
          for (const id of ['a', 'b']) {
            expect(bytes(`${id}/workspace.json`)).toContain('single-repo');
            expect(bytes(`${id}/worktrees.json`)).toContain('worktrees');
          }

          expect((await host.revision(scope)) - before).toBe(
            stage === 'refused' ? 0 : stage === 'index' ? 4 : 2,
          );
          if (captured.value?.state === 'present') {
            const previousRaw = captured.value.raw;
            await expect(
              withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
                peer.replace(target, '{}', WORKSPACE_MANIFEST_STORAGE, {
                  operation: 'test.failed-create.stale-peer',
                  advance: [{ kind: 'workspace', workspaceId: 'a-b' }],
                  previousRaw,
                }),
              ),
            ).rejects.toBeInstanceOf(W5FileWriteRefusedError);
          } else expect(stage).toBe('refused');
          expect((await host.recoveryReport()).recoveryRequired).toEqual([]);
        } catch (error) {
          throw new Error(`Temporary create ${route}/${stage}`, {
            cause: error,
          });
        } finally {
          commitSpy.mockImplementation(commit);
        }
      }
    }
  });

  it('discard keeps attached folders, published workspaces and differently owned staging', async () => {
    prepare('discard');
    const attached = path.join(dir, 'attached');
    mkdirSync(attached);
    writeFileSync(path.join(attached, 'sentinel'), 'user data');
    seed('a/workspace.json', {
      version: 1,
      type: 'cowork',
      repos: [],
      externalPath: attached,
      owner,
    });
    index(['a', 'other']);
    await cleanup('discard');
    expectRecordsPresent();
    index(['other']);
    seed('a/workspace.json', {
      version: 1,
      type: 'cowork',
      repos: [],
      owner: { ...owner, projectId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    });
    await cleanup('discard');
    expectRecordsPresent();
    seed('a/workspace.json', {
      version: 1,
      type: 'cowork',
      repos: [],
      externalPath: attached,
      owner,
    });
    await cleanup('discard');
    expect(existsSync(path.join(root, 'a'))).toBe(false);
    expect(readFileSync(path.join(attached, 'sentinel'), 'utf8')).toBe(
      'user data',
    );
    expect(await revision()).toBe(1);
  });
});

describe('sidebar snapshot persistence integrity (CAN-9870)', () => {
  function raceTimeout<T>(
    promise: Promise<T>,
    ms: number,
  ): Promise<T | 'timed_out'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), ms);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  setupWorkspaceDirectory('canopy-op-queue-', settleDetachedWork);
  beforeEach(async () => {
    await writeAllSidebarItems([
      coworkItem(DEFAULT_COWORK_WORKSPACE_ID, 0),
      coworkItem('alpha', 1),
    ]);
  });

  it('lists projects and group membership during a blocked write without rewriting the sidecar', async () => {
    const workEntriesPath = getWorkspaceWorkEntriesFilePath('alpha');
    await writeFile(
      workEntriesPath,
      JSON.stringify({
        version: 1,
        entries: [{ id: 'entry-1', createdAt: '2026-01-01T00:00:00.000Z' }],
      }),
      'utf8',
    );
    const groupsPath = getSidebarItemGroupsFilePath('alpha');
    const staleSidecar = JSON.stringify(
      {
        version: 1,
        groups: [
          {
            id: 'grp-00000000-0000-4000-8000-000000000001',
            name: 'Focus',
            color: 'blue',
            collapsed: false,
            memberIds: ['entry-1', 'deleted-entry'],
          },
        ],
      },
      null,
      2,
    );
    await writeFile(groupsPath, staleSidecar, 'utf8');

    const list = chatProjectHandler(IPC_CHANNELS.chatProjectList);
    const advisorReadHost = mainAdvisorChatReadHost({
      chatId: 'advisor-test',
      readUiState: () => Promise.resolve(null),
    });

    const writeEntered = Promise.withResolvers<void>();
    const releaseWrite = Promise.withResolvers<void>();
    const blockedWrite = serializeChatProjectOperation(async () => {
      writeEntered.resolve(undefined);
      await releaseWrite.promise;
    });
    await writeEntered.promise;

    try {
      const projects = [{ id: DEFAULT_COWORK_WORKSPACE_ID }, { id: 'alpha' }];
      const result: Promise<unknown> = Promise.resolve(
        Reflect.apply(list, undefined, [{ sender: windowSender }]),
      );
      expect(await raceTimeout(result, 2000)).toMatchObject({ projects });
      expect(
        await raceTimeout(advisorReadHost.listChatProjects(), 2000),
      ).toMatchObject(projects);
      const scope = { workspaceLocalId: 'alpha' };
      const service = sidebarItemGroupsService;
      for (const rows of [
        (): Promise<unknown> => service.list(scope),
        (): Promise<unknown> => service.describe(scope),
      ]) {
        const groups = await raceTimeout<unknown>(rows(), 2000);
        expect(groups).toMatchObject([{ memberIds: ['entry-1'] }]);
      }
      const items = await raceTimeout(
        service.listItems({
          scope,
          groupId: 'grp-00000000-0000-4000-8000-000000000001',
        }),
        2000,
      );
      expect(items).toMatchObject({ items: [{ id: 'entry-1' }] });
      expect(await readFile(groupsPath, 'utf8')).toBe(staleSidecar);
    } finally {
      releaseWrite.resolve(undefined);
      await blockedWrite;
    }
  });
});

const windowCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};
const bridgeCaller = remoteBridgeCaller(
  { controllerDeviceId: 'phone', bridgeId: 7 },
  [],
);

function rejected(request: Promise<unknown>): Promise<unknown> {
  return request.then(
    () => {
      throw new Error('Expected refusal');
    },
    (error: unknown) => error,
  );
}
function payload(error: unknown): unknown {
  return error instanceof CanopyOperationError ? error.payload : error;
}

function workspaceCommitHost(
  dataDir: string,
  root = path.join(dataDir, 'workspaces'),
): W5CommitLogHost {
  return new W5CommitLogHost({
    root,
    dbPath: path.join(dataDir, 'w5/commit-log.sqlite'),
    workerEntry: path.join(
      __dirname,
      '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
    ),
  });
}

function setupWorkspaceDirectory(
  prefix: string,
  unregister: () => void | Promise<void>,
): void {
  let dataDir: string;
  let originalDataDir: string | undefined;
  beforeEach(async () => {
    __resetSidebarItemsStateForTests();
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(os.tmpdir(), prefix));
    process.env.CANOPY_DATA_DIR = dataDir;
  });
  afterEach(async () => {
    await unregister();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    __resetSidebarItemsStateForTests();
    await rm(dataDir, { recursive: true, force: true });
  });
}

const windowSender = { id: 1, isDestroyed: (): boolean => false };
const bridgeSender = { id: 7, isDestroyed: (): boolean => false };
const agentSender = { id: 9, isDestroyed: (): boolean => false };

function chatProjectHandler(
  channel: string,
): Parameters<typeof ipcMain.handle>[1] {
  const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
  const handle = jest
    .spyOn(ipcMain, 'handle')
    .mockImplementation((channel, listener) => {
      handlers.set(channel, listener);
    });
  try {
    registerChatProjectHandlers({
      dispatcher: {
        instruction: () => Promise.reject(new Error('Decided in process.')),
        query: () => Promise.reject(new Error('unexpected query')),
      },
      resolveCaller: (event) =>
        event.sender.id === bridgeSender.id
          ? bridgeCaller
          : event.sender.id === agentSender.id
            ? {
                ...windowCaller,
                principalId: 'agent:1',
                clientInstanceId: 'agent:1',
              }
            : windowCaller,
    });
  } finally {
    handle.mockRestore();
  }
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`${channel} was not registered`);
  return handler;
}

describe('workspace metadata decided only by the daemon (CAN-9912 C1)', () => {
  let unregister: (() => void) | undefined;
  const window = windowCaller;
  const bridge = bridgeCaller;
  const workspace = {
    workspaceId: 'alpha',
    name: 'Renamed',
    kind: 'cowork',
    repositorySources: [],
    settings: {},
  };

  interface Sent {
    readonly operation: string;
    readonly params: unknown;
    readonly idempotencyKey: string;
  }

  function daemon(
    options: {
      readonly offered?: readonly string[];
      readonly reorderRevision?: number;
      readonly updateRevision?: number;
      readonly answer?: (operation: string) => unknown;
      readonly unreachable?: boolean;
    } = {},
  ): Sent[] {
    const sent: Sent[] = [];
    unregister?.();
    unregister = registerDaemonWorkspaceMetadataRoute(
      createDaemonWorkspaceMetadataRoute({
        platform: 'linux',
        session: () =>
          options.unreachable
            ? Promise.reject(new Error('ECONNREFUSED'))
            : Promise.resolve({
                signal: new AbortController().signal,
                manifest: {
                  has: (_kind: string, operation: string) =>
                    (
                      options.offered ?? [
                        'core.workspace.update',
                        'core.workspace.reorder',
                      ]
                    ).includes(operation),
                  schemaRevisions: new Map([
                    ['core.workspace.update', options.updateRevision ?? 2],
                    ['core.workspace.reorder', options.reorderRevision ?? 2],
                  ]),
                },
                instruction: ((
                  operation: string,
                  params: unknown,
                  call: { metadata: { idempotencyKey: string } },
                ): Promise<unknown> => {
                  sent.push({
                    operation,
                    params,
                    idempotencyKey: call.metadata.idempotencyKey,
                  });
                  try {
                    return Promise.resolve(
                      options.answer
                        ? options.answer(operation)
                        : operation === 'core.workspace.update'
                          ? workspace
                          : { acknowledged: true },
                    );
                  } catch (error) {
                    return Promise.reject(
                      error instanceof Error ? error : new Error(String(error)),
                    );
                  }
                }) as never,
              } as never),
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'ECONNREFUSED'
            ? 'connect_timeout'
            : null,
      }),
    );
    return sent;
  }

  function commands(
    caller: CanopyCallerDescriptor,
  ): ReturnType<typeof projectedWorkspaceMetadataCommands> {
    return projectedWorkspaceMetadataCommands({
      dispatcher: {
        instruction: () => {
          throw new Error('Decided in process.');
        },
      } as never,
      caller,
    });
  }

  setupWorkspaceDirectory('canopy-c1-', () => {
    unregister?.();
    unregister = undefined;
  });

  beforeEach(async () => {
    await writeAllSidebarItems(
      ['alpha', 'beta', 'gamma'].map((id, order) => coworkItem(id, order)),
    );
  });

  it('sends a window or bridge save, a move and the whole order, and writes nothing in process', async () => {
    const sent = daemon();
    const index = await readFile(getWorkspaceIndexFilePath());
    for (const caller of [window, bridge]) {
      await commands(caller).saveMetadata({
        workspaceId: 'alpha',
        patch: { name: 'Renamed', alwaysShow: true },
        source: 'desktop_canopy_client',
      });
      await commands(caller).saveOrder({
        visibleWorkspaceIds: ['alpha', 'beta', 'gamma'],
        activeWorkspaceId: 'gamma',
        overWorkspaceId: 'alpha',
      });
      await commands(caller).saveWorkspaceOrder(['gamma', 'alpha', 'beta']);
    }
    expect(sent.map(({ operation, params }) => [operation, params])).toEqual(
      [0, 1].flatMap(() => [
        [
          'core.workspace.update',
          expect.objectContaining({
            workspaceId: 'alpha',
            patch: { name: 'Renamed', alwaysShow: true },
          }),
        ],
        [
          'core.workspace.reorder',
          {
            visibleWorkspaceIds: ['alpha', 'beta', 'gamma'],
            activeWorkspaceId: 'gamma',
            overWorkspaceId: 'alpha',
          },
        ],
        [
          'core.workspace.reorder',
          { workspaceOrder: ['gamma', 'alpha', 'beta'] },
        ],
      ]),
    );
    expect(new Set(sent.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(
      sent.length,
    );
    for (const { params } of sent)
      expect(params).not.toHaveProperty('requireKind');
    await commands(window).saveWorkspaceOrder([]);
    expect(sent).toHaveLength(6);
    expect(await readFile(getWorkspaceIndexFilePath())).toEqual(index);
  });

  it('leaves a legacy id out of a move or order so it never blocks the others', async () => {
    const sent = daemon();
    await commands(window).saveOrder({
      visibleWorkspaceIds: ['alpha', 'Legacy_Project', 'beta'],
      activeWorkspaceId: 'beta',
      overWorkspaceId: 'alpha',
    });
    await commands(bridge).saveWorkspaceOrder(['beta', 'Legacy_Project']);
    await commands(window).saveWorkspaceOrder(['Legacy_Project']);
    expect(sent.map(({ params }) => params)).toEqual([
      {
        visibleWorkspaceIds: ['alpha', 'beta'],
        activeWorkspaceId: 'beta',
        overWorkspaceId: 'alpha',
      },
      { workspaceOrder: ['beta'] },
    ]);
  });

  it('refuses with nothing sent and nothing written in process', async () => {
    const index = await readFile(getWorkspaceIndexFilePath());
    const unserved = {
      kind: 'capability_unavailable',
      code: WORKSPACE_METADATA_DAEMON_UNSERVED_CODE,
      details: { effects: 'none' },
      retry: { kind: 'never' },
    };
    const move = {
      visibleWorkspaceIds: ['alpha', 'beta'],
      activeWorkspaceId: 'beta',
      overWorkspaceId: 'alpha',
    };

    daemon({ unreachable: true });
    const unreachable = await commands(window)
      .saveOrder(move)
      .catch((error: unknown) => error);
    expect(payload(unreachable)).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'same_idempotency_key' },
    });

    let sent = daemon({ offered: [] });
    await expect(
      commands(window).saveMetadata({
        workspaceId: 'alpha',
        patch: { pinned: true },
        source: 'desktop_canopy_client',
      }),
    ).rejects.toMatchObject({ payload: unserved });
    expect(sent).toEqual([]);

    sent = daemon({ reorderRevision: 1 });
    await expect(
      commands(window).saveWorkspaceOrder(['beta', 'alpha']),
    ).rejects.toMatchObject({ payload: unserved });
    expect(sent).toEqual([]);

    sent = daemon({ updateRevision: 1 });
    await expect(
      commands(window).admitCoworkPresentation({
        workspaceId: 'alpha',
        patch: { name: 'Renamed' },
      })(),
    ).rejects.toMatchObject({ payload: unserved });
    expect(sent).toEqual([]);

    sent = daemon();
    await expect(
      commands({
        ...window,
        principalId: 'remote-device:phone',
        clientInstanceId: 'remote-core:1',
      }).saveOrder(move),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      commands(bridge).saveMetadata({
        workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
        patch: { pinned: true },
        source: 'desktop_canopy_client',
      }),
    ).rejects.toMatchObject({
      payload: { details: { reason: 'read-only-scope' } },
    });
    expect(sent).toEqual([]);
    expect(await readFile(getWorkspaceIndexFilePath())).toEqual(index);
  });

  it('queues a routed save behind a workspace mutation in flight, as the in-process command did', async () => {
    const sent = daemon();
    let release = (): void => undefined;
    const held = serializeWorkspaceMutation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const save = commands(bridge).saveMetadata({
      workspaceId: 'alpha',
      patch: { pinned: true },
      source: 'desktop_canopy_client',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toEqual([]);
    release();
    await held;
    await save;
    expect(sent.map(({ operation }) => operation)).toEqual([
      'core.workspace.update',
    ]);
  });

  it('refuses a project name over 256 characters and sends nothing', async () => {
    const sent = daemon();
    await expect(
      commands(window).saveMetadata({
        workspaceId: 'alpha',
        patch: { name: 'n'.repeat(257) },
        source: 'desktop_canopy_client',
      }),
    ).rejects.toThrow('Project names can be at most 256 characters.');
    expect(sent).toEqual([]);
  });

  it("keeps the daemon's requestInProgress answer", async () => {
    daemon({
      answer: () => {
        throw new CanopyOperationError({
          kind: 'conflict',
          code: 'core.workspace.requestInProgress',
          message: 'This change is still being saved.',
          retry: { kind: 'same_idempotency_key' },
        });
      },
    });
    const busy = await commands(window)
      .saveWorkspaceOrder(['beta', 'alpha'])
      .catch((error: unknown) => error);
    expect(payload(busy)).toMatchObject({
      code: 'core.workspace.requestInProgress',
      retry: { kind: 'same_idempotency_key' },
    });
    expect(mayHaveBeenSaved(busy)).toBe(true);
  });

  it('refuses a lost answer as "may have been saved"', async () => {
    daemon({
      answer: () => {
        throw new Error('socket closed');
      },
    });
    const lost = await commands(window)
      .saveOrder({
        visibleWorkspaceIds: ['alpha', 'beta'],
        activeWorkspaceId: 'beta',
        overWorkspaceId: 'alpha',
      })
      .catch((error: unknown) => error);
    expect(mayHaveBeenSaved(lost)).toBe(true);
    expect(payload(lost)).toMatchObject({
      kind: 'unavailable',
      code: WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE,
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
  });

  describe('a note or a prompt that has another text than the window got', () => {
    type Kind = 'note' | 'prompt';
    type Action = 'list' | 'read' | 'save' | 'delete';
    const channels: Record<
      Kind | 'attachment',
      Partial<Record<Action, string>>
    > = {
      attachment: {
        list: IPC_CHANNELS.workspaceAttachmentsList,
        delete: IPC_CHANNELS.workspaceAttachmentsDelete,
      },
      note: {
        list: IPC_CHANNELS.workspaceNotesList,
        read: IPC_CHANNELS.workspaceNotesRead,
        save: IPC_CHANNELS.workspaceNotesSave,
        delete: IPC_CHANNELS.workspaceNotesDelete,
      },
      prompt: {
        list: IPC_CHANNELS.workspacePromptsList,
        read: IPC_CHANNELS.workspacePromptsRead,
        save: IPC_CHANNELS.workspacePromptsSave,
        delete: IPC_CHANNELS.workspacePromptsDelete,
      },
    };
    const folders: Record<Kind, 'notes' | 'prompts'> = {
      note: 'notes',
      prompt: 'prompts',
    };

    function windowOf(
      kind: Kind | 'attachment',
      projectId: string,
    ): (action: Action, request?: Record<string, unknown>) => Promise<unknown> {
      const dataRoot = getDataDir();
      const app = createCanopyDispatcher({
        profile: 'core+worker',
        definitions: {
          queries: CORE_WORKSPACE_ITEM_QUERIES,
          instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
          streams: {},
        },
        handlers: {
          ...createCoreWorkspaceItemsAdapter({
            scopes: desktopWorkspaceItemScopeHost,
            providers: createDesktopWorkspaceTextItemProviders(),
          }),
          streams: {},
        },
      });
      const service = createCanopyDispatcher({
        profile: 'core+worker',
        definitions: {
          queries: CORE_WORKSPACE_ITEM_QUERIES,
          instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
          streams: {},
        },
        handlers: {
          ...createCoreWorkspaceItemHandlers({
            ...createDaemonWorkspaceItemsHost({
              dataRoot,
              platform: hostPlatformOperatingSystem(),
              coworkManagedDirName: path.basename(
                getCoworkManagedDir(dataRoot),
              ),
              coworkCommitVerified: (
                operation,
                anchor,
                { components },
              ): Promise<void> => {
                expect(operation).toBe('unlink');
                rmSync(path.join(anchor, ...components));
                return Promise.resolve();
              },
            }),
            providers: createWorkspaceTextItemProviders(
              createDaemonWorkspaceTextItemsHost({
                dataRoot,
                files: {
                  installItemFile: (target, data, beforeRename) =>
                    installItemFile(
                      target,
                      data,
                      'private',
                      undefined,
                      beforeRename,
                    ),
                  flushDirectory: async (folder) => {
                    await flushDirectory(folder);
                  },
                },
              }),
            ),
          }),
          streams: {},
        },
      });
      const ask = (method: 'query' | 'instruction'): jest.Mock =>
        jest.fn((...args: unknown[]): unknown => {
          const store =
            (kind === 'attachment' && !isBotProjectId(projectId)) ||
            desktopWorkspaceItemScopeHost.classify({
              workspaceId: projectId,
              worktreeId: null,
            }) === 'code'
              ? service
              : app;
          return Reflect.apply(store[method], store, args);
        });
      const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
      const handle = jest
        .spyOn(ipcMain, 'handle')
        .mockImplementation((channel, listener) => {
          handlers.set(channel, listener);
        });
      registerWorkspaceItemHandlers({
        dispatcher: { query: ask('query'), instruction: ask('instruction') },
        resolveCaller: () => windowCaller,
      });
      handle.mockRestore();
      return async (action, request = {}): Promise<unknown> => {
        const handler = handlers.get(channels[kind][action] ?? '');
        if (!handler) throw new Error(`${action} was not registered`);
        const answer: unknown = await Reflect.apply(handler, undefined, [
          { sender: windowSender },
          {
            projectId,
            worktreeId: 'task',
            noteId: 'plan',
            promptId: 'plan',
            filename: 'plan.txt',
            ...request,
          },
        ]);
        return answer;
      };
    }

    function revisionIn(answer: unknown): unknown {
      const item: unknown = Array.isArray(answer) ? answer[0] : answer;
      if (typeof item !== 'object' || item === null) return undefined;
      if ('meta' in item) return revisionIn(item.meta);
      return 'revision' in item ? item.revision : undefined;
    }

    function pathIn(answer: unknown): unknown {
      const item: unknown = Array.isArray(answer) ? answer[0] : undefined;
      return typeof item === 'object' && item !== null && 'absolutePath' in item
        ? item.absolutePath
        : undefined;
    }

    function put(file: string, text: string): void {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }

    const textOf = (file: string): string =>
      existsSync(file) ? readFileSync(file, 'utf8') : 'gone';
    const typed = { title: 'plan', content: 'What I typed' };
    const shop = (): SidebarItem => ({
      id: 'shop',
      name: 'Shop',
      type: 'single-repo',
      color: '#123456',
      collapsed: false,
      order: 0,
      worktrees: [],
      repoPath: path.join(getDataDir(), 'shop'),
    });

    beforeEach(async () => {
      await writeAllSidebarItems([shop(), coworkItem('shop-2', 1)]);
      registerWorkspaceTypes(
        new Map([
          ['shop', 'single-repo'],
          ['shop-2', 'cowork'],
        ]),
      );
    });
    afterEach(() => {
      registerWorkspaceTypes(new Map());
      coworkMigrationMapTestExports.resetCache();
    });

    it.each<[Kind, 'save' | 'delete']>([
      ['note', 'save'],
      ['note', 'delete'],
      ['prompt', 'save'],
      ['prompt', 'delete'],
    ])(
      'keeps the own %s of a project on a %s of the one that the window got from a project that is deleted by then',
      async (kind, action) => {
        const own = path.join(
          getWorkspaceDir('shop'),
          folders[kind],
          'plan.md',
        );
        put(own, 'Mine');
        put(
          path.join(
            getCoworkManagedSubdir(
              getWorkspaceHomeDir('shop-2'),
              folders[kind],
            ),
            'plan.md',
          ),
          'Theirs',
        );
        await writeCoworkMigrationMap({ shop: 'shop-2' });
        const ask = windowOf(kind, 'shop');
        const got = await ask(action === 'save' ? 'read' : 'list');
        expect(revisionIn(got)).toEqual(expect.any(Number));

        rmSync(getWorkspaceDir('shop-2'), { recursive: true, force: true });
        registerWorkspaceTypes(new Map([['shop', 'single-repo']]));
        const refusal = await ask(action, {
          ...typed,
          expectedRevision: revisionIn(got),
        }).catch((error: unknown) => error);
        expect(textOf(own)).toBe('Mine');
        expect(String(refusal)).toContain(
          `Couldn't ${action} the ${kind} because it changed after`,
        );

        const now = revisionIn(await ask('list'));
        expect(now).toEqual(expect.any(Number));
        await ask(action, { ...typed, expectedRevision: now });
        expect(textOf(own)).toContain(
          action === 'save' ? 'What I typed' : 'gone',
        );
      },
    );

    it.each<Kind>(['note', 'prompt'])(
      'keeps the %s that changed on the disk while it was open, and saves when it has the typed text already, the window sends no revision or the text was too long',
      async (kind) => {
        const file = path.join(
          getCoworkManagedSubdir(getWorkspaceHomeDir('shop-2'), folders[kind]),
          'plan.md',
        );
        put(file, 'As it was');
        const ask = windowOf(kind, 'shop-2');
        const opened = {
          ...typed,
          expectedRevision: revisionIn(await ask('read')),
        };
        expect(opened.expectedRevision).toEqual(expect.any(Number));
        put(file, 'From the agent');
        const refusal = await ask('save', opened).catch(
          (error: unknown) => error,
        );
        expect(textOf(file)).toBe('From the agent');
        expect(String(refusal)).toContain(
          `Couldn't save the ${kind} because it changed after you opened it.`,
        );
        await ask('delete', opened).catch(() => undefined);
        expect(textOf(file)).toBe('From the agent');

        put(file, 'What I typed');
        await ask('save', opened);
        expect(textOf(file)).toContain('What I typed');
        await ask('save', { ...typed, content: 'From an older window' });
        expect(textOf(file)).toContain('From an older window');

        put(file, 'x'.repeat(2_000_001));
        await ask('save', {
          ...typed,
          expectedRevision: revisionIn(await ask('read')),
        });
        expect(textOf(file)).toContain('What I typed');
        await ask('delete', {
          expectedRevision: revisionIn(await ask('list')),
        });
        expect(textOf(file)).toBe('gone');
      },
    );

    it('keeps a new title of a prompt whose text is the typed one already', async () => {
      const file = path.join(
        getCoworkManagedSubdir(getWorkspaceHomeDir('shop-2'), 'prompts'),
        'plan.md',
      );
      put(file, 'As it was');
      const ask = windowOf('prompt', 'shop-2');
      const expectedRevision = revisionIn(await ask('read'));
      put(file, '---\ntitle: New title\n---\nWhat I typed');
      await ask('save', { ...typed, expectedRevision }).catch(() => undefined);
      expect(textOf(file)).toContain('New title');
    });

    it('keeps the own file of a worktree on a delete from the list of a project that is deleted by then', async () => {
      const own = path.join(
        getWorktreeAttachmentsDir('shop', 'task'),
        'plan.txt',
      );
      const theirs = path.join(
        getCoworkManagedSubdir(getWorkspaceHomeDir('shop-2'), 'attachments'),
        'plan.txt',
      );
      put(own, 'Mine');
      put(theirs, 'Theirs');
      await writeCoworkMigrationMap({ shop: 'shop-2' });
      const ask = windowOf('attachment', 'shop');
      const shownPath = pathIn(await ask('list'));
      expect(shownPath).toBe(theirs);

      rmSync(getWorkspaceDir('shop-2'), { recursive: true, force: true });
      await writeAllSidebarItems([shop()]);
      registerWorkspaceTypes(new Map([['shop', 'single-repo']]));
      const refusal = await ask('delete', { shownPath }).catch(
        (error: unknown) => error,
      );
      expect(textOf(own)).toBe('Mine');
      expect(String(refusal)).toContain(
        "Couldn't delete the file because the list has changed.",
      );
    });

    it.each<[string, string, () => string, () => SidebarItem[]]>([
      [
        'a worktree of a project with one repository',
        'shop',
        (): string => getWorktreeAttachmentsDir('shop', 'task'),
        (): SidebarItem[] => [shop()],
      ],
      [
        'a worktree of a project with several repositories',
        'shops',
        (): string => getWorktreeAttachmentsDir('shops', 'task'),
        (): SidebarItem[] => [
          {
            id: 'shops',
            name: 'Shops',
            type: 'multi-repo',
            color: '#123456',
            collapsed: false,
            order: 0,
            worktrees: [],
            repos: [],
          },
        ],
      ],
      [
        'a chat project',
        'shop-2',
        (): string =>
          getCoworkManagedSubdir(getWorkspaceHomeDir('shop-2'), 'attachments'),
        (): SidebarItem[] => [coworkItem('shop-2', 0)],
      ],
      [
        'a chat project with a folder of its own',
        'shop-2',
        (): string =>
          getCoworkManagedSubdir(
            path.join(getDataDir(), 'external'),
            'attachments',
          ),
        (): SidebarItem[] => [
          {
            ...coworkItem('shop-2', 0),
            externalPath: path.join(getDataDir(), 'external'),
          },
        ],
      ],
      [
        'the Orchestrator',
        APP_ADVISOR_PROJECT_ID,
        (): string =>
          getCoworkManagedSubdir(getAppAdvisorHomeDir(), 'attachments'),
        (): SidebarItem[] => [],
      ],
    ])(
      'deletes a file of %s from its list, and for a window that sends no path',
      async (_kind, projectId, folder, items) => {
        const file = path.join(folder(), 'plan.txt');
        put(file, 'Mine');
        await writeAllSidebarItems(items());
        registerWorkspaceTypes(
          new Map(items().map(({ id, type }) => [id, type])),
        );
        const ask = windowOf('attachment', projectId);
        const shownPath = pathIn(await ask('list'));
        expect(shownPath).toBe(file);
        await ask('delete', { shownPath });
        expect(textOf(file)).toBe('gone');
        put(file, 'Mine');
        await ask('delete');
        expect(textOf(file)).toBe('gone');
      },
    );
  });

  describe('chat-project:update presentation (CAN-10226)', () => {
    const plugins = { collectionIds: [], skillRefs: [], pluginRefs: [] };
    let unregisterSettings: (() => void) | undefined;

    type Update = (
      sender: typeof windowSender,
      request: Record<string, unknown>,
    ) => Promise<unknown>;

    function chatProjectUpdate(
      channel: string = IPC_CHANNELS.chatProjectUpdate,
    ): Update {
      const handler = chatProjectHandler(channel);
      return async (sender, request): Promise<unknown> => {
        const answer: unknown = await Reflect.apply(handler, undefined, [
          { sender },
          request,
        ]);
        return answer;
      };
    }

    function settingsDaemon(
      log: string[],
      options: {
        readonly reachable?: boolean;
        readonly platform?: 'linux' | null;
        readonly pluginsOffered?: boolean;
        readonly plugins?: unknown[];
        readonly pluginsAnswer?: (
          params: unknown,
          call: { readonly metadata: Record<string, unknown> },
        ) => unknown;
        readonly afterSave?: (save: {
          readonly workspaceId: string;
        }) => Promise<void>;
      } = {},
    ): void {
      unregisterSettings?.();
      unregisterSettings = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: options.platform === undefined ? 'linux' : options.platform,
          reachable: () => options.reachable !== false,
          session: () =>
            Promise.resolve({
              signal: new AbortController().signal,
              manifest: {
                has: (_kind: string, operation: string) =>
                  operation === 'core.workspace.cowork.update' ||
                  (operation === 'core.workspace.plugins.update' &&
                    options.pluginsOffered !== false),
              },
              instruction: ((
                operation: string,
                params: unknown,
                call: { readonly metadata: Record<string, unknown> },
              ) => {
                log.push(operation);
                if (operation !== 'core.workspace.plugins.update')
                  return Promise.resolve({ workspaceId: 'alpha' });
                options.plugins?.push(params);
                try {
                  return Promise.resolve(
                    options.pluginsAnswer?.(params, call) ?? {
                      workspaceId: 'alpha',
                      written: true,
                    },
                  );
                } catch (error) {
                  return Promise.reject(
                    error instanceof Error ? error : new Error(String(error)),
                  );
                }
              }) as never,
            } as never),
          unreachableReason: () => 'connect_timeout',
          readWorktreeRevision: () => Promise.resolve(null),
          ...(options.afterSave && { afterSave: options.afterSave }),
        }),
      );
    }

    function records(): { readonly index: Buffer; readonly manifest: Buffer } {
      return {
        index: readFileSync(getWorkspaceIndexFilePath()),
        manifest: readFileSync(getWorkspaceConfigPath('alpha')),
      };
    }

    function decoded(error: unknown): ReturnType<typeof decodeIpcAppError> {
      if (!(error instanceof Error)) throw new Error('Expected a rejection');
      return decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.chatProjectUpdate,
          `${error.name}: ${error.message}`,
        ),
      );
    }

    function expectMaybeSaved(error: unknown): void {
      expect(error).toBeInstanceOf(Error);
      expect(decoded(error)?.operationFailure).toEqual({
        status: 'unavailable',
        code: WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE,
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      });
      expect(decoded(error)?.appError).toMatchObject({
        code: 'external.project_change_maybe_saved',
      });
    }

    let host: W5CommitLogHost | undefined;

    beforeEach(() => {
      mkdirSync(path.dirname(getWorkspaceConfigPath('alpha')), {
        recursive: true,
      });
      writeFileSync(
        getWorkspaceConfigPath('alpha'),
        JSON.stringify({ version: 1, type: 'cowork' }),
      );
      const started = workspaceCommitHost(getDataDir());
      host = started;
      __setDesktopW5FileStoreForTests(
        createW5CommitLogFileStore(() => started),
      );
    });

    afterEach(async () => {
      unregisterSettings?.();
      unregisterSettings = undefined;
      await settleDetachedWork();
      __setDesktopW5FileStoreForTests(nodeW5FileStore);
      await host?.shutdown();
      host = undefined;
    });

    it('refuses a save aimed at a project that is not Cowork, with nothing written', async () => {
      const update = chatProjectUpdate();
      const settingsSent: string[] = [];
      settingsDaemon(settingsSent);
      const sent = daemon({
        answer: () => {
          throw new CanopyOperationError({
            kind: 'not_found',
            code: 'core.workspace.notFound',
            message: 'Project alpha not found.',
            details: { reason: 'not-found' },
            retry: { kind: 'never' },
          });
        },
      });
      const before = records();
      for (const sender of [windowSender, bridgeSender])
        for (const save of [
          { name: 'Renamed', alwaysShow: true },
          { color: '#7C3AED', defaultPluginSelections: plugins },
        ]) {
          const refused = await update(sender, {
            projectId: 'alpha',
            ...save,
          }).catch((error: unknown) => error);
          expect(String(refused)).toContain('Project alpha not found.');
          expect(mayHaveBeenSaved(refused)).toBe(false);
        }
      expect(sent).toHaveLength(4);
      for (const { params } of sent)
        expect(params).toMatchObject({ requireKind: 'cowork' });
      expect(settingsSent).toEqual([]);
      expect(records()).toEqual(before);
    });

    it('saves settings, then the presentation, then the explicit default plugins', async () => {
      const update = chatProjectUpdate();
      const before = records();
      {
        const order: string[] = [];
        const pluginsSent: unknown[] = [];
        settingsDaemon(order, { plugins: pluginsSent });
        const sent = daemon({
          answer: (operation) => {
            order.push(operation);
            return workspace;
          },
        });
        await update(windowSender, {
          projectId: 'alpha',
          description: 'Notes',
          name: 'Renamed',
          color: '#7C3AED',
          alwaysShow: true,
          defaultPluginSelections: plugins,
        });
        expect(order).toEqual([
          'core.workspace.cowork.update',
          'core.workspace.update',
          'core.workspace.plugins.update',
        ]);
        expect(sent.map(({ params }) => params)).toEqual([
          expect.objectContaining({
            patch: { name: 'Renamed', color: '#7C3AED', alwaysShow: true },
          }),
        ]);
        expect(pluginsSent).toEqual([
          expect.objectContaining({
            workspaceId: 'alpha',
            change: { kind: 'setDefaults', defaultPluginSelections: plugins },
          }),
        ]);
      }
      expect(records()).toEqual(before);
    });

    it('sends a plugins-only save to the daemon, normalized as main stored it', async () => {
      const update = chatProjectUpdate();
      const before = records();
      const normalizedFor: string[] = [];
      setBeforeProjectPluginDefaultsChangeHandler((workspaceId) => {
        normalizedFor.push(workspaceId);
        return Promise.resolve();
      });
      try {
        for (const sender of [windowSender, bridgeSender]) {
          const order: string[] = [];
          const pluginsSent: unknown[] = [];
          settingsDaemon(order, { plugins: pluginsSent });
          const sent = daemon();
          await update(sender, {
            projectId: 'alpha',
            defaultPluginSelections: {
              bundleIds: ['legacy-collection'],
              skillRefs: [],
              pluginRefs: [],
              mcpServerRefs: [
                { serverId: 'account:conn-1', configId: 'default' },
              ],
            },
          });
          expect(order).toEqual(['core.workspace.plugins.update']);
          expect(sent).toEqual([]);
          expect(pluginsSent).toEqual([
            expect.objectContaining({
              change: {
                kind: 'setDefaults',
                defaultPluginSelections: expect.objectContaining({
                  collectionIds: ['legacy-collection'],
                  mcpServerRefs: [
                    { serverId: 'account:conn-1', configId: 'default' },
                  ],
                }) as unknown,
              },
            }),
          ]);
          expect(JSON.stringify(pluginsSent)).not.toContain('bundleIds');
        }
        expect(normalizedFor).toEqual(['alpha', 'alpha']);
      } finally {
        setBeforeProjectPluginDefaultsChangeHandler(undefined);
      }
      expect(records()).toEqual(before);
    });

    it('refuses explicit default plugins it cannot send, with nothing written', async () => {
      const update = chatProjectUpdate();
      const before = records();
      const pluginsOnly = {
        projectId: 'alpha',
        defaultPluginSelections: plugins,
      };

      const senders = [windowSender, bridgeSender];
      for (const mode of ['unoffered', 'platform', 'missing', 'latched']) {
        const sends: string[] = [];
        if (mode === 'missing') {
          unregisterSettings?.();
          unregisterSettings = undefined;
        } else
          settingsDaemon(
            sends,
            mode === 'platform'
              ? { platform: null }
              : mode === 'unoffered'
                ? { pluginsOffered: false }
                : { reachable: false },
          );
        for (const sender of mode === 'latched' ? [windowSender] : senders) {
          const refusal = decoded(await rejected(update(sender, pluginsOnly)));
          expect(refusal?.appError).toMatchObject({
            code: 'external.background_service_unavailable',
          });
          if (mode !== 'missing')
            expect(refusal?.operationFailure).toEqual(
              mode === 'latched'
                ? {
                    status: 'unavailable',
                    retry: { kind: 'same_request' },
                    effects: 'none',
                  }
                : {
                    status: 'capability_unavailable',
                    code: WORKSPACE_METADATA_DAEMON_UNSERVED_CODE,
                    retry: { kind: 'never' },
                    effects: 'none',
                  },
            );
        }
        expect(sends).toEqual([]);
        expect(records()).toEqual(before);
      }
      const order: string[] = [];
      settingsDaemon(order);
      await expect(update(agentSender, pluginsOnly)).rejects.toThrow(
        "This project change can't be made from here.",
      );
      for (const sender of [windowSender, bridgeSender])
        await expect(
          update(sender, {
            projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            defaultPluginSelections: plugins,
          }),
        ).rejects.toThrow(READ_ONLY_SCOPE_ERROR);
      expect(order).toEqual([]);

      writeFileSync(
        getWorkspaceConfigPath('alpha'),
        JSON.stringify({ version: 1, type: 'single' }),
      );
      const codeProject = records();
      await expect(update(windowSender, pluginsOnly)).rejects.toThrow(
        'Project alpha not found.',
      );
      expect(order).toEqual([]);
      expect(records()).toEqual(codeProject);
      writeFileSync(getWorkspaceConfigPath('alpha'), before.manifest);
      expect(records()).toEqual(before);

      const normalize = jest.fn().mockResolvedValue(undefined);
      setBeforeProjectPluginDefaultsChangeHandler(normalize);
      try {
        const index = await readIndexDocument();

        for (const type of [null, 'multi-repo', 'notebook']) {
          const workspaces = index.workspaces.flatMap((entry) => {
            if (entry.id !== 'alpha') return [entry];
            return type === null ? [] : [{ ...entry, type, repos: [] }];
          });
          writeFileSync(
            getWorkspaceIndexFilePath(),
            JSON.stringify({ ...index, workspaces }),
          );
          const unindexed = records();
          for (const sender of senders) {
            const refused = await rejected(update(sender, pluginsOnly));
            expect(String(refused)).toContain(
              type === 'notebook'
                ? 'The workspace index is unavailable'
                : 'Project alpha not found.',
            );
            expect(mayHaveBeenSaved(refused)).toBe(false);
          }
          expect(order).toEqual([]);
          expect(normalize).not.toHaveBeenCalled();
          expect(records()).toEqual(unindexed);
        }
      } finally {
        setBeforeProjectPluginDefaultsChangeHandler(undefined);
        writeFileSync(getWorkspaceIndexFilePath(), before.index);
      }
      expect(records()).toEqual(before);

      const started = host;
      if (!started) throw new Error('Expected the commit log host');
      const store = createW5CommitLogFileStore(() => started);
      const reconciles = jest.spyOn(
        pluginDefaultsLayer,
        'reconcileManifestPluginDefaults',
      );
      try {
        for (const read of ['index', 'manifest'] as const)
          for (const [unserved, code] of [
            [
              new W5AuthorityUnreachableError('refused', 'held'),
              'external.background_service_unavailable',
            ],
            [
              new W5RecordOverloadedError('resource_exhausted', {
                kind: 'same_request',
              }),
              'external.service_unavailable',
            ],
          ] as const) {
            const captureRefused: typeof store = {
              ...store,
              capture: (): Promise<never> => Promise.reject(unserved),
            };
            const indexRefused: W5FileStore = {
              read: (filePath) =>
                filePath === getWorkspaceIndexFilePath()
                  ? Promise.resolve({ state: 'unreadable', error: unserved })
                  : store.read(filePath),
              remove: (...args) => store.remove(...args),
              replace: (...args) => store.replace(...args),
            };
            __setDesktopW5FileStoreForTests(
              read === 'index' ? indexRefused : captureRefused,
            );
            try {
              for (const sender of senders) {
                const refused = await rejected(update(sender, pluginsOnly));
                expect(decoded(refused)?.appError).toMatchObject({ code });
                expect(decoded(refused)?.operationFailure).toEqual({
                  status: 'unavailable',
                  retry: { kind: 'same_request' },
                  effects: 'none',
                });
                expect(mayHaveBeenSaved(refused)).toBe(false);
              }
            } finally {
              __setDesktopW5FileStoreForTests(store);
            }
            expect(order).toEqual([]);
            expect(reconciles).not.toHaveBeenCalled();
          }
      } finally {
        reconciles.mockRestore();
      }
      expect(records()).toEqual(before);
    });

    it('presents a lost plugins reply refresh-first, and resends it as a new save under a fresh key', async () => {
      const update = chatProjectUpdate();
      const order: string[] = [];
      const pluginsSent: unknown[] = [];
      const preimagesSent: unknown[] = [];
      const field = (value: unknown, name: string): unknown =>
        value !== null && typeof value === 'object' && name in value
          ? (Object.getOwnPropertyDescriptor(value, name)?.value as unknown)
          : undefined;
      const manifestPath = getWorkspaceConfigPath('alpha');
      const sha = (raw: string): string =>
        createHash('sha256').update(raw).digest('hex');
      const storeDefaults = (defaultPluginSelections: unknown): void =>
        writeFileSync(
          manifestPath,
          JSON.stringify({
            version: 1,
            type: 'cowork',
            defaultPluginSelections,
          }),
        );
      const storedDefaults = (): unknown =>
        field(
          JSON.parse(readFileSync(manifestPath, 'utf8')),
          'defaultPluginSelections',
        );
      const receipts = new Set<string>();
      let lose = false;
      let meanwhile: (() => void) | undefined;
      const commitEventReconcile =
        pluginDefaultsLayer.reconcileManifestPluginDefaults;
      settingsDaemon(order, {
        afterSave: async ({ workspaceId }) => {
          pluginDefaultsLayer.markDaemonPluginDefaultsUnsettled(
            workspaceId,
            true,
          );
          await commitEventReconcile(workspaceId, false);
        },
        plugins: pluginsSent,
        pluginsAnswer: (params, call) => {
          preimagesSent.push(call.metadata.pluginDefaultsPreimage);
          const key = JSON.stringify(field(params, '_meta'));
          if (!receipts.has(key)) {
            meanwhile?.();
            meanwhile = undefined;
            if (
              sha(readFileSync(manifestPath, 'utf8')) !==
              call.metadata.pluginDefaultsPreimage
            )
              throw new CanopyOperationError({
                kind: 'conflict',
                message:
                  'The project changed while its chats were being updated. Refresh and try again.',
                details: { reason: 'plugin-defaults-preimage-changed' },
                retry: { kind: 'after_refresh', resource: 'workspaces' },
              });
            receipts.add(key);
            storeDefaults(
              field(field(params, 'change'), 'defaultPluginSelections'),
            );
          }
          if (!lose) return undefined;
          lose = false;
          throw new Error('socket closed');
        },
      });
      const keys = (): unknown[] =>
        pluginsSent.map((params) => field(params, '_meta'));
      const selections = (id: string): Record<string, unknown> => ({
        ...plugins,
        collectionIds: [id],
      });
      const save = (id: string): Record<string, unknown> => ({
        projectId: 'alpha',
        defaultPluginSelections: selections(id),
      });
      let normalized = 0;
      setBeforeProjectPluginDefaultsChangeHandler(() => {
        normalized += 1;
        return Promise.resolve();
      });
      try {
        lose = true;
        const lost = await rejected(update(windowSender, save('picked')));
        expect(decoded(lost)?.appError).toMatchObject({
          code: 'external.state_changed',
        });
        expect(decoded(lost)?.operationFailure).toEqual({
          status: 'unavailable',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        });
        expect(storedDefaults()).toEqual(selections('picked'));
        await update(windowSender, save('picked'));
        expect(keys()).toHaveLength(2);
        expect(keys()[1]).not.toEqual(keys()[0]);
        expect(storedDefaults()).toEqual(selections('picked'));
        expect(normalized).toBe(1);

        lose = true;
        await expect(update(windowSender, save('second'))).rejects.toThrow();
        expect(storedDefaults()).toEqual(selections('second'));
        storeDefaults(selections('preset'));
        const foreign = sha(readFileSync(manifestPath, 'utf8'));
        await update(windowSender, save('second'));
        expect(keys()).toHaveLength(4);
        expect(keys()[3]).not.toEqual(keys()[2]);
        expect(preimagesSent[3]).toBe(foreign);
        expect(storedDefaults()).toEqual(selections('second'));

        meanwhile = (): void => storeDefaults(selections('raced'));
        const conflict = await rejected(update(windowSender, save('third')));
        expect(decoded(conflict)?.operationFailure).toMatchObject({
          status: 'conflict',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        });
        expect(storedDefaults()).toEqual(selections('raced'));
        await update(windowSender, save('third'));
        expect(keys()).toHaveLength(6);
        expect(keys()[5]).not.toEqual(keys()[4]);
        expect(storedDefaults()).toEqual(selections('third'));
      } finally {
        setBeforeProjectPluginDefaultsChangeHandler(undefined);
      }
    });

    it('refuses an outage at the first part with nothing written', async () => {
      const update = chatProjectUpdate();
      const before = records();

      const settingsSent: string[] = [];
      settingsDaemon(settingsSent, { reachable: false });
      const sent = daemon();
      const settingsOutage = await update(windowSender, {
        projectId: 'alpha',
        description: 'Notes',
        name: 'Renamed',
      }).catch((error: unknown) => error);
      expect(decoded(settingsOutage)?.operationFailure).toEqual({
        status: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      });
      expect(settingsSent).toEqual([]);
      expect(sent).toEqual([]);

      daemon({ unreachable: true });
      for (const sender of [windowSender, bridgeSender]) {
        const outage = await update(sender, {
          projectId: 'alpha',
          name: 'Renamed',
        }).catch((error: unknown) => error);
        expect(decoded(outage)?.appError).toMatchObject({
          code: 'external.background_service_unavailable',
        });
        expect(decoded(outage)?.operationFailure).toEqual({
          status: 'unavailable',
          code: WORKSPACE_METADATA_DAEMON_UNAVAILABLE_CODE,
          retry: { kind: 'same_idempotency_key' },
          effects: 'none',
        });
      }
      expect(records()).toEqual(before);
    });

    it('reports "may have been saved" once an earlier part committed', async () => {
      const update = chatProjectUpdate();
      const settingsSent: string[] = [];
      settingsDaemon(settingsSent);

      for (const error of [
        new Error('socket closed'),
        new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Invalid project color.',
          details: { reason: 'invalid-patch' },
          retry: { kind: 'never' },
        }),
      ]) {
        daemon({
          answer: () => {
            throw error;
          },
        });
        expectMaybeSaved(
          await rejected(
            update(windowSender, {
              projectId: 'alpha',
              description: 'Notes',
              color: '#7C3AED',
            }),
          ),
        );
      }
      expect(settingsSent).toEqual([
        'core.workspace.cowork.update',
        'core.workspace.cowork.update',
      ]);

      settingsDaemon(settingsSent, {
        pluginsAnswer: () => {
          throw new Error('socket closed');
        },
      });
      const sent = daemon();
      const pluginsFailure = await update(bridgeSender, {
        projectId: 'alpha',
        alwaysShow: true,
        defaultPluginSelections: plugins,
      }).catch((error: unknown) => error);
      expect(sent).toHaveLength(1);
      expectMaybeSaved(pluginsFailure);
    });

    it('tells the window where the setting, the instructions and the shared template of another project can be changed', async () => {
      const settingsSent: string[] = [];
      settingsDaemon(settingsSent);
      const sent = daemon();
      const before = records();
      registerWorkspaceTypes(
        new Map([
          ['alpha', 'cowork'],
          ['beta', 'cowork'],
        ]),
      );
      await writeCoworkMigrationMap({ alpha: 'beta' });
      const released = jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      try {
        for (const [channel, request] of [
          [IPC_CHANNELS.chatProjectUpdate, { name: 'Renamed' }],
          [
            IPC_CHANNELS.chatProjectSaveClaudeMd,
            { content: '# New', revision: 'loaded' },
          ],
          [IPC_CHANNELS.chatProjectTemplateShareRevoke, {}],
        ] as const) {
          const refusal: unknown = await chatProjectUpdate(channel)(
            windowSender,
            { projectId: 'alpha', ...request },
          ).catch((error: unknown) => error);
          const title =
            "Couldn't change this because it belongs to another project.";
          const description = 'Change it there.';
          expect(decoded(refusal)?.appError).toMatchObject({
            code: 'input.not_accepted',
            copy: { title, description },
          });
          expect(decoded(refusal)?.legacy).toBe(
            `Error: ${title} ${description}`,
          );
        }
        expect(settingsSent).toEqual([]);
        expect(sent).toEqual([]);
        expect(records()).toEqual(before);
      } finally {
        released.mockRestore();
        registerWorkspaceTypes(new Map());
        coworkMigrationMapTestExports.resetCache();
      }
    });

    it('refuses each change of what belongs to another project, and lets each read and each addition pass', async () => {
      const closed = [
        IPC_CHANNELS.workEntriesUpdate,
        IPC_CHANNELS.workEntriesDelete,
        IPC_CHANNELS.chatProjectUpdate,
        IPC_CHANNELS.chatProjectSaveClaudeMd,
        IPC_CHANNELS.chatProjectTemplateSharePublish,
        IPC_CHANNELS.chatProjectTemplateShareRevoke,
        IPC_CHANNELS.workspaceNotesSave,
        IPC_CHANNELS.workspaceNotesDelete,
        IPC_CHANNELS.workspacePromptsSave,
        IPC_CHANNELS.workspacePromptsDelete,
        IPC_CHANNELS.workspaceAttachmentsDelete,
        IPC_CHANNELS.sidebarItemGroupsCreate,
        IPC_CHANNELS.sidebarItemGroupsUpdate,
        IPC_CHANNELS.sidebarItemGroupsUngroup,
        IPC_CHANNELS.sidebarItemGroupsMoveItem,
        IPC_CHANNELS.sidebarItemGroupsMoveGroup,
      ];
      const open = [
        IPC_CHANNELS.workEntriesList,
        IPC_CHANNELS.workEntriesCreate,
        IPC_CHANNELS.workEntriesReorder,
        IPC_CHANNELS.workEntriesResolveChat,
        IPC_CHANNELS.workEntriesListArchived,
        IPC_CHANNELS.chatProjectDelete,
        IPC_CHANNELS.chatProjectLoadClaudeMd,
        IPC_CHANNELS.chatProjectCheckFolder,
        IPC_CHANNELS.chatProjectRevealFolderLocation,
        IPC_CHANNELS.chatProjectRollbackUnstartedSend,
        IPC_CHANNELS.chatProjectTemplateBuild,
        IPC_CHANNELS.chatProjectTemplateShareGet,
        IPC_CHANNELS.chatProjectTemplatePackageAnalyze,
        IPC_CHANNELS.workspaceNotesList,
        IPC_CHANNELS.workspaceNotesRead,
        IPC_CHANNELS.workspacePromptsList,
        IPC_CHANNELS.workspacePromptsRead,
        IPC_CHANNELS.workspacePromptsReadByPath,
        IPC_CHANNELS.workspaceAttachmentsList,
        IPC_CHANNELS.workspaceAttachmentsImport,
        IPC_CHANNELS.workspaceAttachmentsDiscardDraft,
        IPC_CHANNELS.workspaceAttachmentsRollbackPromoted,
        IPC_CHANNELS.sidebarItemGroupsList,
      ];
      const passed: string[] = [];
      const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
      const handle = jest
        .spyOn(ipcMain, 'handle')
        .mockImplementation((channel, listener) => {
          handlers.set(channel, listener);
        });
      const unknown = 'work-entries:a-request-of-tomorrow';
      for (const channel of [...closed, ...open, unknown])
        registerIpcHandler<unknown[], void>(channel, () => {
          passed.push(channel);
        });
      handle.mockRestore();
      const send = async (
        channel: string,
        request: Record<string, unknown>,
      ): Promise<void> => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`${channel} was not registered`);
        await Promise.allSettled([
          Promise.resolve().then((): unknown =>
            Reflect.apply(handler, undefined, [
              { sender: windowSender },
              request,
            ]),
          ),
        ]);
      };
      const requestOf = (projectId: string): Record<string, unknown> => ({
        projectId,
        noteId: 'plan',
        promptId: 'plan',
      });
      registerWorkspaceTypes(
        new Map([
          ['alpha', 'cowork'],
          ['beta', 'cowork'],
        ]),
      );
      await writeCoworkMigrationMap({ alpha: 'beta', gone: 'beta' });
      try {
        for (const channel of [...closed, ...open, unknown])
          await send(channel, requestOf('alpha'));
        expect(passed).toEqual(open);

        passed.length = 0;
        for (const channel of [...closed, ...open, unknown])
          await send(channel, requestOf('gone'));
        for (const channel of closed.slice(-5))
          await send(channel, { scope: { workspaceLocalId: 'gone' } });
        expect(passed).toEqual(open);

        passed.length = 0;
        for (const channel of [...closed, unknown])
          await send(channel, requestOf('beta'));
        expect(passed).toEqual([...closed, unknown]);

        passed.length = 0;
        const additions = [
          IPC_CHANNELS.workspaceNotesSave,
          IPC_CHANNELS.workspacePromptsSave,
        ];
        for (const channel of additions)
          await send(channel, { projectId: 'gone' });
        expect(passed).toEqual(additions);

        passed.length = 0;
        await writeCoworkMigrationMap({ shop: 'shop-2' });
        registerWorkspaceTypes(
          new Map([
            ['shop', 'single-repo'],
            ['shop-2', 'cowork'],
          ]),
        );
        for (const channel of closed) await send(channel, requestOf('shop'));
        expect(passed).toEqual([]);

        registerWorkspaceTypes(new Map([['shop', 'single-repo']]));
        for (const channel of closed) await send(channel, requestOf('shop'));
        expect(passed).toEqual(closed);

        passed.length = 0;
        registerWorkspaceTypes(new Map());
        for (const channel of closed) await send(channel, requestOf('shop'));
        expect(passed).toEqual([]);

        passed.length = 0;
        registerWorkspaceTypes(new Map([['constructor', 'cowork']]));
        for (const channel of closed)
          await send(channel, requestOf('constructor'));
        expect(passed).toEqual(closed);
      } finally {
        registerWorkspaceTypes(new Map());
        coworkMigrationMapTestExports.resetCache();
      }
    });

    it('refuses with nothing sent and nothing written', async () => {
      const update = chatProjectUpdate();
      const settingsSent: string[] = [];
      settingsDaemon(settingsSent);
      const before = records();
      const mixed = {
        projectId: 'alpha',
        description: 'Notes',
        name: 'Renamed',
        defaultPluginSelections: plugins,
      };

      for (const options of [{ offered: [] }, { updateRevision: 1 }]) {
        const sent = daemon(options);
        for (const sender of [windowSender, bridgeSender]) {
          const unserved = await update(sender, {
            projectId: 'alpha',
            name: 'Renamed',
            alwaysShow: true,
          }).catch((error: unknown) => error);
          expect(mayHaveBeenSaved(unserved)).toBe(false);
          expect(decoded(unserved)?.operationFailure).toEqual({
            status: 'capability_unavailable',
            code: WORKSPACE_METADATA_DAEMON_UNSERVED_CODE,
            retry: { kind: 'never' },
            effects: 'none',
          });
          expect(decoded(unserved)?.appError).toMatchObject({
            code: 'external.background_service_unavailable',
          });
        }
        expect(sent).toEqual([]);
      }
      let sent = daemon({ updateRevision: 1 });
      await commands(window).saveMetadata({
        workspaceId: 'alpha',
        patch: { pinned: true },
        source: 'desktop_canopy_client',
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.params).not.toHaveProperty('requireKind');

      unregister?.();
      unregister = undefined;
      await expect(update(windowSender, mixed)).rejects.toThrow(
        "Couldn't save this project change because the background service isn't ready. Try again.",
      );
      expect(settingsSent).toEqual([]);

      sent = daemon();
      await expect(update(agentSender, mixed)).rejects.toThrow(
        "This project change can't be made from here.",
      );
      expect(sent).toEqual([]);
      expect(settingsSent).toEqual([]);

      sent = daemon();
      for (const sender of [windowSender, bridgeSender])
        await expect(
          update(sender, {
            projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            alwaysShow: true,
          }),
        ).rejects.toThrow(READ_ONLY_SCOPE_ERROR);
      expect(sent).toEqual([]);
      expect(settingsSent).toEqual([]);
      expect(records()).toEqual(before);
    });
  });

  describe('chat-project:create (CAN-9912 L6 S2)', () => {
    let unregisterSettings: (() => void) | undefined;
    const saves: unknown[] = [];

    type Create = (
      sender: typeof windowSender,
      name: unknown,
      submissionId?: string,
    ) => Promise<{ project: { id: string; name: string } }>;

    function chatProjectCreate(): Create {
      const handler = chatProjectHandler(IPC_CHANNELS.chatProjectCreate);
      return async (sender, name, submissionId) =>
        (await Reflect.apply(handler, undefined, [
          { sender },
          { name, ...(submissionId !== undefined && { submissionId }) },
        ])) as {
          project: { id: string; name: string };
        };
    }

    function createDaemon(
      options: {
        readonly offered?: boolean;
        readonly revision?: number;
        readonly unreachable?: boolean;
        readonly refusedSession?: boolean;
        readonly refuse?: boolean;
        readonly lapsedLease?: boolean;
        readonly controlPlaneBusy?: boolean;
        readonly outcomeExpired?: boolean;
        readonly replyToken?: string | null;
        readonly gate?: Promise<void>;
        readonly sessionGate?: Promise<void>;
        readonly preForward?: boolean;
        readonly preForwardSession?: boolean;
        readonly lost?: boolean;
        readonly lostOnce?: boolean;
        readonly workspaceId?: string;
        readonly writes?: boolean;
      } = {},
    ): { operation: string; params: unknown; key: unknown }[] & {
      readonly rows: { id: string; name: string }[];
      readonly opened: number[];
    } {
      const opened: number[] = [];
      const sent: { operation: string; params: unknown; key: unknown }[] = [];
      const rows: { id: string; name: string }[] = [];
      const receipts = new Map<unknown, { id: string; token: unknown }>();
      const base = options.workspaceId ?? 'notes';
      saves.length = 0;
      const refusal = new Error('session refused');
      const unforwarded = new Error('refused before forwarding');
      unregisterSettings?.();
      unregisterSettings = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          platform: 'linux',
          session: async () => {
            opened.push(opened.length);
            await options.sessionGate;
            if (options.preForwardSession) throw unforwarded;
            return options.unreachable
              ? Promise.reject(new Error('ECONNREFUSED'))
              : options.refusedSession
                ? Promise.reject(refusal)
                : Promise.resolve({
                    signal: new AbortController().signal,
                    manifest: {
                      has: (_kind: string, operation: string) =>
                        operation === 'core.worktree.update' ||
                        (operation === 'core.workspace.create' &&
                          options.offered !== false),
                      schemaRevisions: new Map([
                        ['core.workspace.create', options.revision ?? 3],
                      ]),
                    },
                    instruction: (async (
                      operation: string,
                      params: { name: string; creationToken?: string },
                      call: { readonly metadata: Record<string, unknown> },
                    ) => {
                      if (options.preForward) throw unforwarded;
                      if (options.lapsedLease)
                        throw new CanopyClientError({
                          kind: 'not_found',
                          message: DAEMON_LEASE_REQUIRED_MESSAGE,
                          retry: { kind: 'never' },
                        });
                      if (options.controlPlaneBusy)
                        throw new CanopyClientError({
                          kind: 'resource_exhausted',
                          message:
                            'Too many requests in flight on this connection.',
                          retry: { kind: 'same_request', delayMs: 100 },
                        });
                      sent.push({
                        operation,
                        params,
                        key: call.metadata.idempotencyKey,
                      });
                      await options.gate;
                      if (options.outcomeExpired)
                        throw new CanopyOperationError({
                          kind: 'failed_precondition',
                          code: 'core.workspace.outcomeExpired',
                          message: 'This project creation receipt expired.',
                          retry: {
                            kind: 'after_refresh',
                            resource: 'workspaces',
                          },
                        });
                      if (options.refuse)
                        throw new CanopyOperationError({
                          kind: 'permission_denied',
                          message: 'Refused before deciding.',
                          retry: { kind: 'never' },
                        });
                      const key = call.metadata.idempotencyKey;
                      let receipt = receipts.get(key);
                      if (receipt === undefined) {
                        let id = base;
                        for (let n = 2; rows.some((row) => row.id === id); n++)
                          id = `${base}-${n}`;
                        receipt = { id, token: params.creationToken };
                        receipts.set(key, receipt);
                        if (options.writes !== false) {
                          rows.push({ id, name: params.name });
                          await writeAllSidebarItems([
                            ...['alpha', 'beta', 'gamma'].map((other, order) =>
                              coworkItem(other, order),
                            ),
                            ...rows.map((row, order) => ({
                              ...coworkItem(row.id, 3 + order),
                              name: row.name,
                            })),
                          ]);
                          mkdirSync(path.dirname(getWorkspaceConfigPath(id)), {
                            recursive: true,
                          });
                          writeFileSync(
                            getWorkspaceConfigPath(id),
                            JSON.stringify({
                              version: 1,
                              type: 'cowork',
                              creationToken: params.creationToken,
                            }),
                          );
                        }
                      }
                      const { id, token } = receipt;
                      if (
                        options.lost ||
                        (options.lostOnce && sent.length === 1)
                      )
                        throw new Error('socket closed');
                      const echoed =
                        options.replyToken === undefined
                          ? token
                          : options.replyToken === null
                            ? undefined
                            : options.replyToken;
                      return {
                        workspace: {
                          workspaceId: id,
                          name: params.name,
                          kind: 'cowork',
                          temporary: false,
                          repositories: [],
                          ...(echoed !== undefined && {
                            creationToken: echoed,
                          }),
                        },
                        operation: null,
                      };
                    }) as never,
                  } as never);
          },
          unreachableReason: (error) =>
            error instanceof Error && error.message === 'ECONNREFUSED'
              ? 'connect_timeout'
              : null,
          refused: (error) => error === refusal,
          preForwardRefused: (error) => error === unforwarded,
          readWorktreeRevision: () => Promise.resolve(null),
          afterSave: (save) => {
            saves.push(save);
          },
        }),
      );
      return Object.assign(sent, { rows, opened });
    }

    function decodedCreate(
      error: unknown,
    ): ReturnType<typeof decodeIpcAppError> {
      if (!(error instanceof Error)) throw new Error('Expected a rejection');
      return decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.chatProjectCreate,
          `${error.name}: ${error.message}`,
        ),
      );
    }

    function presented(error: unknown): unknown {
      const appError = decodedCreate(error)?.appError;
      return typeof appError === 'object' &&
        appError !== null &&
        'code' in appError
        ? appError.code
        : undefined;
    }

    async function waitFor(ready: () => boolean): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (!ready()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }

    function tokenOf(send: { params: unknown } | undefined): unknown {
      const params = send?.params;
      return typeof params === 'object' &&
        params !== null &&
        'creationToken' in params
        ? params.creationToken
        : undefined;
    }

    afterEach(async () => {
      unregisterSettings?.();
      unregisterSettings = undefined;
      await settleDetachedWork();
    });

    async function retire(id = 'notes'): Promise<string> {
      const file = getWorkspaceWorkEntriesFilePath(id);
      mkdirSync(path.dirname(file), { recursive: true });
      await workEntryRepository.retire(id);
      await retireWorkEntryRegistryDurably(id);
      return file;
    }

    function retired(): boolean {
      return existsSync(
        workEntryRegistryRetiredPath(getWorkspaceWorkEntriesFilePath('notes')),
      );
    }

    async function expectUncertain(request: Promise<unknown>): Promise<void> {
      expect(presented(await rejected(request))).toBe(
        'external.project_change_maybe_saved',
      );
    }
    it("sends a window's create, scaffolds the home main owns and lifts the Work Entry fence, writing no record in process", async () => {
      const sent = createDaemon();
      await retire();
      expect(retired()).toBe(true);
      const { project } = await chatProjectCreate()(
        windowSender,
        '  Notes  ',
        randomUUID(),
      );
      expect(sent).toHaveLength(1);
      expect(typeof sent[0]?.key).toBe('string');
      const token = tokenOf(sent[0]);
      expect(token).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(token).not.toBe(sent[0]?.key);
      expect(sent[0]).toEqual({
        operation: 'core.workspace.create',
        params: {
          name: 'Notes',
          source: { kind: 'empty', workspaceKind: 'cowork' },
          temporary: false,
          creationToken: token,
          revision: 3,
          _meta: { idempotencyKey: sent[0]?.key },
        },
        key: sent[0]?.key,
      });
      expect(project).toMatchObject({ id: 'notes', name: 'Notes' });
      expect(saves).toEqual([
        { operation: 'core.workspace.create', workspaceId: '' },
      ]);
      expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'notes']);
      const home = getWorkspaceHomeDir('notes');
      expect(await readFile(path.join(home, 'CLAUDE.md'), 'utf8')).not.toBe('');
      expect(await readdir(home)).toEqual(
        expect.arrayContaining(['AGENTS.md', 'CLAUDE.md']),
      );
      expect(retired()).toBe(false);
    });

    it("reads the project back by the daemon's own id, never as a legacy alias", async () => {
      createDaemon({ workspaceId: 'constructor' });
      const { project } = await chatProjectCreate()(
        windowSender,
        'Constructor',
      );
      expect(project).toMatchObject({
        id: 'constructor',
        name: 'Constructor',
      });
    });

    it('keeps a bridge, an older daemon and a blank name in process, with nothing sent', async () => {
      let sent = createDaemon();
      const create = chatProjectCreate();
      const bridged = await create(bridgeSender, 'Bridged');
      expect(sent).toHaveLength(0);
      expect(await readIndexIds()).toContain(bridged.project.id);

      sent = createDaemon({ offered: false });
      const older = await create(windowSender, 'Older');
      expect(sent).toHaveLength(0);
      expect(await readIndexIds()).toContain(older.project.id);

      sent = createDaemon({ revision: 2 });
      const tokenless = await create(windowSender, 'Tokenless');
      expect(sent).toHaveLength(0);
      expect(await readIndexIds()).toContain(tokenless.project.id);

      sent = createDaemon();
      await expect(create(windowSender, '   ')).rejects.toThrow(
        'Project name is required',
      );
      expect(sent).toHaveLength(0);
    });

    it('gives a project made in process an ID that is not the older ID of a moved project', async () => {
      const moved = { default: 'cowork-default', shop: 'shop-2' };
      await writeCoworkMigrationMap(moved);
      try {
        const sent = createDaemon();
        const create = chatProjectCreate();
        const givenIds: string[] = [];
        for (const name of ['Default', 'Shop'])
          givenIds.push((await create(bridgeSender, name)).project.id);
        expect(sent).toHaveLength(0);
        expect(await readIndexIds()).toEqual(expect.arrayContaining(givenIds));
        expect(
          Object.keys(moved).filter((older) => givenIds.includes(older)),
        ).toEqual([]);
      } finally {
        coworkMigrationMapTestExports.resetCache();
      }
    });

    it('refuses an unreachable daemon with nothing sent, and a lost reply or a failed readback as may have been saved', async () => {
      const before = await readFile(getWorkspaceIndexFilePath());
      let sent = createDaemon({ unreachable: true });
      const create = chatProjectCreate();
      const outage = await create(windowSender, 'Notes').catch(
        (error: unknown) => error,
      );
      expect(presented(outage)).toBe('external.background_service_unavailable');
      expect(sent).toHaveLength(0);
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);

      sent = createDaemon({ lost: true });
      await expectUncertain(create(windowSender, 'Notes'));
      expect(sent).toHaveLength(1);
      expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'notes']);

      sent = createDaemon({ workspaceId: 'ghost', writes: false });
      await expectUncertain(create(windowSender, 'Ghost'));
      expect(sent).toHaveLength(1);
      expect(
        await readdir(getWorkspaceHomeDir('ghost')).catch(() => null),
      ).toBeNull();
    });

    it('replays a failed submission under its submissionId, while a new submission or unkeyed call creates a fresh project', async () => {
      const sent = createDaemon({ lostOnce: true });
      const create = chatProjectCreate();
      const firstSubmission = randomUUID();
      await expectUncertain(create(windowSender, 'Notes', firstSubmission));
      const deliberateSecond = await create(
        windowSender,
        'Notes',
        randomUUID(),
      );
      expect(deliberateSecond.project.id).toBe('notes-2');
      expect(sent).toHaveLength(2);
      expect(sent[1]?.key).not.toBe(sent[0]?.key);
      expect(tokenOf(sent[1])).not.toBe(tokenOf(sent[0]));
      const { project } = await create(windowSender, 'Notes', firstSubmission);
      expect(project).toMatchObject({ id: 'notes', name: 'Notes' });
      expect(sent).toHaveLength(3);
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(tokenOf(sent[2])).toBe(tokenOf(sent[0]));
      expect(await readIndexIds()).toEqual([
        'alpha',
        'beta',
        'gamma',
        'notes',
        'notes-2',
      ]);
      expect(await readdir(getWorkspaceHomeDir('notes'))).toEqual(
        expect.arrayContaining(['CLAUDE.md']),
      );
      const third = await create(windowSender, 'Notes', firstSubmission);
      expect(sent).toHaveLength(4);
      expect(sent[3]?.key).not.toBe(sent[0]?.key);
      expect(tokenOf(sent[3])).not.toBe(tokenOf(sent[0]));
      expect(third.project.id).toBe('notes-3');

      const unkeyed = createDaemon({ lostOnce: true, workspaceId: 'plain' });
      await expectUncertain(create(windowSender, 'Plain'));
      const plainSecond = await create(windowSender, 'Plain');
      expect(unkeyed).toHaveLength(2);
      expect(unkeyed[1]?.key).not.toBe(unkeyed[0]?.key);
      expect(plainSecond.project.id).toBe('plain-2');
    });

    it('create rejects invalid input from a window, Remote Control and a window without a route', async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      const before = await readFile(getWorkspaceIndexFilePath());
      for (const source of ['window', 'bridge', 'unrouted']) {
        if (source === 'unrouted') {
          unregisterSettings?.();
          unregisterSettings = undefined;
        }
        const sender = source === 'bridge' ? bridgeSender : windowSender;
        for (const [name, id] of [
          ['Notes', 'not-a-uuid'],
          ['a'.repeat(513), randomUUID()],
          [123, undefined],
        ] as const) {
          expect(presented(await rejected(create(sender, name, id)))).toBe(
            'input.not_accepted',
          );
        }
        expect(sent).toHaveLength(0);
        expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);
      }
    });

    it('propagates a failed durable Work Entry activation as may have been saved and keeps the key for replay', async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      await retire();
      const failOnce = jest
        .spyOn(workEntryRepositoryModule, 'activateWorkEntryRegistryDurably')
        .mockRejectedValueOnce(new Error('EACCES: busy'));
      try {
        await expectUncertain(create(windowSender, 'Notes', submissionId));
        expect(retired()).toBe(true);
      } finally {
        failOnce.mockRestore();
      }
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
      expect(retired()).toBe(false);
    });

    it('releases the key of a create whose project was deleted before the resend, and never falls back in process while one is held', async () => {
      let sent = createDaemon({ lostOnce: true });
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      await expectUncertain(create(windowSender, 'Notes', submissionId));
      sent.rows.length = 0;
      await writeAllSidebarItems(
        ['alpha', 'beta', 'gamma'].map((id, order) => coworkItem(id, order)),
      );
      await expectUncertain(create(windowSender, 'Notes', submissionId));
      expect(sent[1]?.key).toBe(sent[0]?.key);
      const again = await create(windowSender, 'Notes', submissionId);
      expect(sent[2]?.key).not.toBe(sent[0]?.key);
      expect(again.project.id).toBe('notes');

      const offer: { offered?: boolean; lostOnce: boolean } = {
        lostOnce: true,
      };
      sent = createDaemon(offer);
      const heldSubmission = randomUUID();
      await expectUncertain(create(windowSender, 'Held', heldSubmission));
      const before = await readIndexIds();
      offer.offered = false;
      await expectUncertain(create(windowSender, 'Held', heldSubmission));
      expect(sent).toHaveLength(1);
      expect(await readIndexIds()).toEqual(before);
    });

    it("never adopts a project deleted and re-created under the held create's id", async () => {
      const sent = createDaemon({ lostOnce: true });
      const create = chatProjectCreate();
      const firstSubmission = randomUUID();
      await expectUncertain(create(windowSender, 'Notes', firstSubmission));
      sent.rows.length = 0;
      await writeAllSidebarItems(
        ['alpha', 'beta', 'gamma'].map((id, order) => coworkItem(id, order)),
      );
      const other = await create(windowSender, 'Notes!', randomUUID());
      expect(other.project.id).toBe('notes');
      const home = getWorkspaceHomeDir('notes');
      await rm(home, { recursive: true, force: true });
      await retire();
      await expectUncertain(create(windowSender, 'Notes', firstSubmission));
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(tokenOf(sent[2])).toBe(tokenOf(sent[0]));
      expect(tokenOf(sent[1])).not.toBe(tokenOf(sent[0]));
      expect(await readdir(home).catch(() => null)).toBeNull();
      expect(retired()).toBe(true);
      const fresh = await create(windowSender, 'Notes', firstSubmission);
      expect(sent[3]?.key).not.toBe(sent[0]?.key);
      expect(fresh.project.id).toBe('notes-2');
    });

    it('rejects a reply whose creationToken is missing or mismatched without running post-commit effects or dropping the held key', async () => {
      const options: { replyToken?: string | null } = {};
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      await retire();
      const submit = (): ReturnType<Create> =>
        create(windowSender, 'Notes', submissionId);
      for (const token of [randomUUID(), null]) {
        options.replyToken = token;
        await expectUncertain(submit());
        expect(existsSync(getWorkspaceHomeDir('notes'))).toBe(false);
        expect(retired()).toBe(true);
      }
      expect(sent[1]?.key).toBe(sent[0]?.key);
      options.replyToken = undefined;
      const { project } = await submit();
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
      expect(retired()).toBe(false);
    });

    it("keeps the held key while an indexed project's manifest can't be read, and a held resend's outage presents as may have been saved", async () => {
      const options: { lostOnce: boolean; unreachable?: boolean } = {
        lostOnce: true,
      };
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      await expectUncertain(create(windowSender, 'Notes', submissionId));
      const config = getWorkspaceConfigPath('notes');
      const stored = await readFile(config, 'utf8');
      writeFileSync(config, '{');
      await expectUncertain(create(windowSender, 'Notes', submissionId));
      expect(sent[1]?.key).toBe(sent[0]?.key);
      writeFileSync(config, stored);

      options.unreachable = true;
      await expectUncertain(create(windowSender, 'Notes', submissionId));
      expect(sent).toHaveLength(2);
      options.unreachable = false;
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
      expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'notes']);
    });

    it.each([
      'refusedSession',
      'preForwardSession',
      'preForward',
      'lapsedLease',
      'controlPlaneBusy',
    ] as const)(
      'create distinguishes a fresh %s refusal from a retry after a lost reply',
      async (reason) => {
        const options = {
          refusedSession: false,
          preForwardSession: false,
          preForward: false,
          lapsedLease: false,
          controlPlaneBusy: false,
          offered: true,
          lostOnce: false,
          refuse: false,
          outcomeExpired: false,
        };
        const sent = createDaemon(options);
        const create = chatProjectCreate();
        let submission = randomUUID();
        const submit = (): ReturnType<Create> =>
          create(windowSender, 'Notes', submission);
        const uncertain = (): Promise<void> => expectUncertain(submit());
        options[reason] = true;
        expect(presented(await rejected(submit()))).toBe(
          'external.background_service_unavailable',
        );
        expect(sent).toHaveLength(0);
        options[reason] = false;
        if (reason !== 'preForward') {
          options.offered = false;
          expect((await submit()).project.id).toBe('notes');
          expect(sent).toHaveLength(0);
          options.offered = true;
        }
        if (reason === 'preForwardSession') return;
        if (reason === 'lapsedLease' || reason === 'controlPlaneBusy')
          submission = randomUUID();
        options.lostOnce = true;
        await uncertain();
        options[reason] = true;
        await uncertain();
        expect(sent).toHaveLength(1);
        options[reason] = false;
        if (reason === 'refusedSession') {
          options.refuse = true;
          await uncertain();
          options.refuse = false;
          expect(sent[1]?.key).toBe(sent[0]?.key);
        }
        if (reason === 'lapsedLease' || reason === 'controlPlaneBusy') {
          options.outcomeExpired = true;
          await uncertain();
          expect(sent[1]?.key).toBe(sent[0]?.key);
          options.outcomeExpired = false;
          expect((await submit()).project.id).toBe('notes-2');
          expect(sent[2]?.key).not.toBe(sent[0]?.key);
        } else {
          expect((await submit()).project.id).toBe('notes');
          expect(sent).toHaveLength(reason === 'refusedSession' ? 3 : 2);
          expect(sent.at(-1)?.key).toBe(sent[0]?.key);
        }
      },
    );
    it("drains an admitted create at shutdown within the create's own bound", async () => {
      const { promise: gate, resolve: open } = Promise.withResolvers<void>();
      const sent = createDaemon({ gate });
      const create = chatProjectCreate();
      const first = create(windowSender, 'Notes', randomUUID());
      await waitFor(() => sent.length === 1);
      const drained = drainDaemonCoworkCreates(60_000);
      const later = create(bridgeSender, 'Bridged').catch(
        (error: unknown) => error,
      );
      open();
      const { project } = await first;
      expect(project.id).toBe('notes');
      expect(String(await later)).toContain(
        "Couldn't create the project while the app is closing.",
      );
      expect(await drained).toBe(0);
    });

    it('drains a create already admitted into the mutation queue before quit even after admission closes and the route withdraws', async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      const { promise: queueHeld, resolve: releaseQueue } =
        Promise.withResolvers<void>();
      let entered = false;
      const blocker = serializeChatProjectOperation(async () => {
        entered = true;
        await queueHeld;
      });
      await waitFor(() => entered);
      const queued = create(windowSender, 'Notes', randomUUID());
      const drained = drainDaemonCoworkCreates(60_000);
      unregisterSettings?.();
      unregisterSettings = undefined;
      const refusedAfter = create(windowSender, 'After', randomUUID()).catch(
        (error: unknown) => error,
      );
      expect(presented(await refusedAfter)).toBe(
        'external.background_service_unavailable',
      );
      releaseQueue();
      await blocker;
      const { project } = await queued;
      expect(project.id).toBe('notes');
      expect(sent).toHaveLength(1);
      expect(await drained).toBe(0);
    });

    it('settles an unsettled create at the shutdown bound immediately as may have been saved and fences late reply effects and afterSave', async () => {
      const { promise: gate, resolve: open } = Promise.withResolvers<void>();
      const sent = createDaemon({ gate });
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      await retire();
      const first = create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      await waitFor(() => sent.length === 1);
      expect(await drainDaemonCoworkCreates(10)).toBe(1);
      expect(presented(await first)).toBe(
        'external.project_change_maybe_saved',
      );
      open();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(saves).toEqual([]);
      expect(
        await readdir(getWorkspaceHomeDir('notes')).catch(() => null),
      ).toBeNull();
      expect(retired()).toBe(true);
      unregisterSettings?.();
      unregisterSettings = undefined;
      const refused = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(refused)).toBe(
        'external.background_service_unavailable',
      );
      expect(sent).toHaveLength(1);
    });

    it('fences in-progress scaffold writes, lock-waiting Work Entry activation, and in-process fallback writes when the shutdown drain bound expires', async () => {
      const create = chatProjectCreate();
      async function stalledScaffold(
        sender: typeof windowSender,
        id: string,
        name: string,
      ): Promise<void> {
        createDaemon();
        const home = getWorkspaceHomeDir(id);
        const claudeMd = path.join(home, 'CLAUDE.md');
        const gate = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        let scaffoldExit: Promise<unknown> | undefined;
        const realScaffold = chatProjectUtilsModule.ensureCoworkHomeScaffold;
        const scaffoldSpy = jest
          .spyOn(chatProjectUtilsModule, 'ensureCoworkHomeScaffold')
          .mockImplementation((workspaceId, signal) => {
            const run = realScaffold(workspaceId, signal);
            scaffoldExit = run.catch((error: unknown) => error);
            return run;
          });

        mockStalledDiscovery = {
          path: claudeMd,
          wait: gate.promise,
          started: entered.resolve,
        };
        try {
          const pending = rejected(create(sender, name, randomUUID()));
          await entered.promise;
          expect(await drainDaemonCoworkCreates(10)).toBe(1);
          expect(presented(await pending)).toBe(
            'external.project_change_maybe_saved',
          );
          gate.resolve();
          await waitFor(() => scaffoldExit !== undefined);
          await scaffoldExit;
          expect(existsSync(claudeMd)).toBe(false);
          expect(existsSync(path.join(home, 'AGENTS.md'))).toBe(false);
        } finally {
          gate.resolve();
          mockStalledDiscovery = undefined;
          scaffoldSpy.mockRestore();
        }
      }
      const notes = await retire('notes');
      await stalledScaffold(windowSender, 'notes', 'Notes');
      expect(existsSync(workEntryRegistryRetiredPath(notes))).toBe(true);
      expect(workEntryRepository.isRetired('notes')).toBe(true);
      createDaemon({ workspaceId: 'locked-notes' });

      const lockedRegistry = await retire('locked-notes');
      const lockedDir = path.dirname(lockedRegistry);
      const held = Promise.withResolvers<void>();
      const lock = Promise.withResolvers<void>();
      const lockHolder = withWorkEntryRegistryLock(lockedRegistry, () => {
        held.resolve();
        return lock.promise;
      });
      await held.promise;
      let activationExit: Promise<unknown> | undefined;
      const realActivate =
        workEntryRepositoryModule.activateWorkEntryRegistryDurably;
      const activateSpy = jest
        .spyOn(workEntryRepositoryModule, 'activateWorkEntryRegistryDurably')
        .mockImplementation((workspaceId, signal, strict) => {
          const run = realActivate(workspaceId, signal, strict);
          activationExit = run.catch((error: unknown) => error);
          return run;
        });
      try {
        const pendingLock = create(
          windowSender,
          'Locked Notes',
          randomUUID(),
        ).catch((error: unknown) => error);
        await waitFor(
          () =>
            activationExit !== undefined &&
            readdirSync(lockedDir).some(
              (entry) =>
                entry.startsWith('.work-entries.json.lock-') &&
                entry.endsWith('.tmp'),
            ),
        );
        expect(await drainDaemonCoworkCreates(10)).toBe(1);
        expect(presented(await pendingLock)).toBe(
          'external.project_change_maybe_saved',
        );
        await activationExit;
        lock.resolve();
        await lockHolder;
        expect(existsSync(workEntryRegistryRetiredPath(lockedRegistry))).toBe(
          true,
        );
        expect(workEntryRepository.isRetired('locked-notes')).toBe(true);
      } finally {
        lock.resolve();
        activateSpy.mockRestore();
      }

      await stalledScaffold(bridgeSender, 'bridge-notes', 'Bridge Notes');
      expect(await readIndexIds()).not.toContain('bridge-notes');
    });

    it('expires an unresolved submission after the TTL without minting a fresh key or duplicating the committed project', async () => {
      let now = 1_700_000_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const sent = createDaemon({
          workspaceId: 'sleep-notes',
          lostOnce: true,
        });
        const create = chatProjectCreate();
        const submissionId = randomUUID();

        await expectUncertain(
          create(windowSender, 'Sleep Notes', submissionId),
        );
        expect(sent).toHaveLength(1);
        expect(await readIndexIds()).toEqual([
          'alpha',
          'beta',
          'gamma',
          'sleep-notes',
        ]);

        now += 60 * 60 * 1_000 + 1;

        const afterSleep = await create(
          windowSender,
          'Sleep Notes',
          submissionId,
        ).catch((error: unknown) => error);
        const afterSleepDecoded = decodedCreate(afterSleep);
        expect(afterSleepDecoded?.appError).toMatchObject({
          code: 'external.project_change_maybe_saved',
        });
        expect(afterSleepDecoded?.operationFailure).toEqual({
          status: 'failed_precondition',
          code: 'core.workspace.outcomeExpired',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        });
        expect(sent).toHaveLength(1);
        expect(await readIndexIds()).toEqual([
          'alpha',
          'beta',
          'gamma',
          'sleep-notes',
        ]);

        const fresh = await create(windowSender, 'Fresh Notes', randomUUID());
        expect(fresh.project.id).toBe('sleep-notes-2');
        expect(sent).toHaveLength(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('fails closed as may have been saved when a foreign or malformed durable Work Entry fence remains in place', async () => {
      const sent = createDaemon({ workspaceId: 'foreign-fenced' });
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      const retiredMarker = workEntryRegistryRetiredPath(
        getWorkspaceWorkEntriesFilePath('foreign-fenced'),
      );
      mkdirSync(path.dirname(retiredMarker), { recursive: true });
      await workEntryRepository.retire('foreign-fenced');
      writeFileSync(retiredMarker, 'corrupt-foreign-fence', 'utf8');

      await expectUncertain(
        create(windowSender, 'Foreign Fenced', submissionId),
      );
      expect(workEntryRepository.isRetired('foreign-fenced')).toBe(true);
      expect(existsSync(retiredMarker)).toBe(true);
      expect(sent).toHaveLength(1);

      rmSync(retiredMarker, { force: true });
      const recovered = await create(
        windowSender,
        'Foreign Fenced',
        submissionId,
      );
      expect(recovered.project.id).toBe('foreign-fenced');
      expect(workEntryRepository.isRetired('foreign-fenced')).toBe(false);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.key).toBe(sent[0]?.key);
    });

    it.each([false, true])(
      'creates through the production worktree-settings session and real W5 daemon module (derived.ensure served: %s)',
      verifyFramedCoworkCreate,
      30_000,
    );

    async function verifyDefaultProvisionedByDaemon(
      setDaemonOwned: (ids: readonly string[]) => void,
    ): Promise<void> {
      const routePath = '../lib/daemon-cowork-chat-project-route';
      const { provisionCoworkWorkspaceInDaemon } =
        jest.requireActual<typeof CoworkChatProjectRoute>(routePath);
      const provision = jest
        .spyOn(
          jest.requireMock<typeof CoworkChatProjectRoute>(routePath),
          'provisionCoworkWorkspaceInDaemon',
        )
        .mockImplementation(provisionCoworkWorkspaceInDaemon);
      const before = await readIndexIds();
      setDaemonOwned(['workspace_index', 'workspace_manifest']);
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const listed = await listCoworkWorkspacesAsChatProjects();
          expect(listed.map(({ id }) => id)).toContain(
            DEFAULT_COWORK_WORKSPACE_ID,
          );
          expect(provision).toHaveBeenCalledTimes(1);
          expect(await readIndexIds()).toEqual([
            ...before,
            DEFAULT_COWORK_WORKSPACE_ID,
          ]);
        }
        expect(
          JSON.parse(
            await readFile(
              getWorkspaceConfigPath(DEFAULT_COWORK_WORKSPACE_ID),
              'utf8',
            ),
          ),
        ).toMatchObject({
          type: 'cowork',
          cowork: { archiveRetentionDays: 7 },
        });
        expect(
          await readdir(getWorkspaceHomeDir(DEFAULT_COWORK_WORKSPACE_ID)),
        ).toEqual(expect.arrayContaining(['AGENTS.md', 'CLAUDE.md']));
      } finally {
        setDaemonOwned([]);
        provision.mockRestore();
      }
    }

    async function verifyFramedCoworkCreate(
      serveDerived: boolean,
    ): Promise<void> {
      resetDaemonCoworkDerivedRouteForTests();
      const dataDir = getDataDir();
      const w5Host = workspaceCommitHost(dataDir);
      let runtime: ReturnType<typeof createRuntimeProfileGraph> | undefined;
      let connections:
        | ReturnType<
            typeof createElectronDaemonConnectionService<ElectronDaemonClient>
          >
        | undefined;
      const activeStreams: { close(): Promise<void> }[] = [];
      let filesContextSpy: jest.SpyInstance | undefined;
      let connectionsSpy: jest.SpyInstance | undefined;
      let quitSpy: jest.SpyInstance | undefined;
      const setDaemonOwned = (
        coreStorage as unknown as {
          setDaemonOwnedForTest: (ids: readonly string[]) => void;
        }
      ).setDaemonOwnedForTest;
      try {
        __setDesktopW5FileStoreForTests(
          createW5CommitLogFileStore(() => w5Host),
        );
        const daemonModule = createW5HostedWorktreeSettingsModule({
          host: w5Host,
          pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
        });
        runtime = createRuntimeProfileGraph({
          profile: 'core+worker',
          identity: {
            runtimeId: 'e2e-cowork-create-runtime',
            hostId: 'e2e-cowork-create-host',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          },
          modules: [
            daemonModule,
            createDaemonCoworkChatProjectModule({
              dataRoot: dataDir,
              w5Host,
              cloud: null,
              organizationProjectsAvailable: () => false,
            }),
            ...(serveDerived
              ? [createDaemonCoworkDerivedDirModule({ dataRoot: dataDir })]
              : []),
          ],
          principalFor: () => 'interface',
          phaseDeadlineMs: 2_000,
          shutdownTimeoutMs: 2_000,
        });
        await runtime.start();
        const activeRuntime = runtime;
        const auth = {
          secret: 'e2e-cowork-create-secret',
          dataRootHash: createHash('sha256').update(dataDir).digest('hex'),
        };
        const sessionGrants = new Map<string, readonly string[]>();
        const peerCaller: CanopyCallerDescriptor = {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:worktree-settings',
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: [
            'core.client.manage',
            'core.worktree.write',
            'core.sidebar.write',
            'core.workspace.write',
            'core.workspace.retention.write',
            'core.workspace.cowork.write',
            CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite,
          ],
        };
        connections =
          createElectronDaemonConnectionService<ElectronDaemonClient>({
            enabled: true,
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            attach: async (signal, connected) => {
              const [clientWire, serverWire] = duplexPair();
              const serverAbort = new AbortController();
              const iter = serverWire[Symbol.asyncIterator]();
              const serverStream: PlatformByteStream = {
                signal: serverAbort.signal,
                read: async (): Promise<Uint8Array | null> => {
                  try {
                    const next = await iter.next();
                    return next.done ? null : (next.value as Uint8Array);
                  } catch {
                    return null;
                  }
                },
                write: (chunk: Uint8Array): Promise<void> =>
                  new Promise((resolve, reject) => {
                    serverWire.write(chunk, (error) =>
                      error ? reject(error) : resolve(),
                    );
                  }),
                close: (): Promise<void> => {
                  serverAbort.abort();
                  serverWire.end();
                  serverWire.destroy();
                  return Promise.resolve();
                },
              };
              const served = serveCanopyControlStream({
                stream: serverStream,
                auth,
                caller: {
                  ...peerCaller,
                  dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
                },
                dispatcher: activeRuntime.dispatcher,
                operations: activeRuntime.operations,
                obligations: {
                  hold: (): (() => void) => (): void => undefined,
                },
                maxActiveRequests: 1,
                buildVersion: '0.0.0-test',
              });
              activeStreams.push(served);
              const connection = await createCanopyFramedConnection(
                clientWire,
                {
                  role: 'client',
                  auth,
                },
              );
              const client = await createCanopyClient({
                connection,
                clientName: 'desktop-test',
                clientVersion: '0.0.0-test',
                definitions: {
                  queries: ELECTRON_DAEMON_BASE_DEFINITIONS.queries,
                  instructions: {
                    ...ELECTRON_DAEMON_BASE_DEFINITIONS.instructions,
                    ...ELECTRON_DAEMON_WORKSPACE_SETTINGS_INSTRUCTIONS,
                    ...CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS,
                  },
                  streams: ELECTRON_DAEMON_BASE_STREAMS,
                },
                signal,
              });
              const typed = client as unknown as ElectronDaemonClient;
              connected(typed);
              return typed;
            },
            cleanupTimeoutMs: 1_000,
          });
        const realGet = connections.get.bind(connections);
        jest.spyOn(connections, 'get').mockImplementation((caller, signal) => {
          sessionGrants.set(caller.clientInstanceId, [...caller.grants]);
          return realGet(caller, signal);
        });
        filesContextSpy = jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            canonicalDataRoot: dataDir,
          });
        connectionsSpy = jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue(connections);
        const quitHooks: (() => void)[] = [];
        quitSpy = jest
          .spyOn(electronDaemonOwner, 'onDaemonOwnerQuit')
          .mockImplementation((hook) => {
            quitHooks.push(hook);
          });
        const tracked: Promise<unknown>[] = [];
        unregisterSettings?.();
        unregisterSettings = registerDesktopDaemonWorktreeSettingsRoute(
          (pending) => {
            tracked.push(pending);
          },
        );
        const create = chatProjectCreate();
        await workEntryRepository.retire('parity-daemon');
        expect(workEntryRepository.isRetired('parity-daemon')).toBe(true);

        setDaemonOwned([
          'workspace_index',
          'workspace_manifest',
          'worktree_list',
        ]);
        const daemonCreated = await create(
          windowSender,
          'Parity Daemon',
          randomUUID(),
        );
        expect(daemonCreated.project.id).toBe('parity-daemon');
        setDaemonOwned([]);

        const settingsGrants = sessionGrants.get(
          'electron-main:worktree-settings',
        );
        expect(settingsGrants).toContain('core.workspace.cowork.write');
        expect(settingsGrants).toContain('core.worktree.write');
        expect(sessionGrants.get('electron-main:cowork-derived-dir')).toEqual([
          'core.workspace.write',
        ]);
        const derived = path.join(
          getWorkspaceDir(daemonCreated.project.id),
          'derived',
        );
        expect(existsSync(derived)).toBe(serveDerived);
        if (serveDerived) {
          await expect(
            ensureCoworkDerivedDirInDaemon(daemonCreated.project.id),
          ).resolves.toBe('already_created');
          const workspaceId = 'refused-derived';
          await expect(
            activeRuntime.dispatcher.instruction(
              'core.workspace.cowork.derived.ensure',
              { workspaceId },
              { caller: { ...peerCaller, grants: ['core.workspace.read'] } },
            ),
          ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
          expect(
            existsSync(path.join(getWorkspaceDir(workspaceId), 'derived')),
          ).toBe(false);
        }
        expect(tracked.length).toBeGreaterThan(0);

        const manifestRaw = JSON.parse(
          await readFile(
            getWorkspaceConfigPath(daemonCreated.project.id),
            'utf8',
          ),
        ) as { type?: string; creationToken?: string };
        expect(manifestRaw.type).toBe('cowork');
        expect(manifestRaw.creationToken).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );

        expect(
          await readdir(getWorkspaceHomeDir(daemonCreated.project.id)),
        ).toEqual(expect.arrayContaining(['AGENTS.md', 'CLAUDE.md']));
        expect(workEntryRepository.isRetired('parity-daemon')).toBe(false);

        if (serveDerived)
          await verifyDefaultProvisionedByDaemon(setDaemonOwned);

        const { promise: hold, resolve: releaseHold } =
          Promise.withResolvers<void>();
        let holdEntered = false;
        const holdSpy = jest
          .spyOn(activeRuntime.dispatcher, 'instruction')
          .mockImplementationOnce(async () => {
            holdEntered = true;
            await hold;
            throw new Error('hold released');
          });
        try {
          setDaemonOwned([
            'workspace_index',
            'workspace_manifest',
            'worktree_list',
          ]);
          const session = await connections.get(
            peerCaller,
            new AbortController().signal,
          );
          const inFlight = session.client
            .instruction('core.workspace.create', {
              name: 'Hold Slot',
              source: { kind: 'empty', workspaceKind: 'cowork' },
              temporary: false,
              _meta: { idempotencyKey: `hold-slot-${randomUUID()}` },
            })
            .catch(() => undefined);
          await waitFor(() => holdEntered);
          const overloadSubmission = randomUUID();
          const overloaded = await create(
            windowSender,
            'Overloaded',
            overloadSubmission,
          ).catch((error: unknown) => error);
          expect(presented(overloaded)).toBe(
            'external.background_service_unavailable',
          );
          releaseHold();
          await inFlight;
          const recovered = await create(
            windowSender,
            'Overloaded',
            overloadSubmission,
          );
          expect(recovered.project.id).toBe('overloaded');
        } finally {
          releaseHold();
          holdSpy.mockRestore();
          setDaemonOwned([]);
        }

        expect(quitHooks).toHaveLength(1);
        quitHooks[0]?.();
        await expect(
          create(windowSender, 'After Quit', randomUUID()),
        ).rejects.toThrow(
          "Couldn't create the project while the app is closing.",
        );
      } finally {
        resetDaemonCoworkDerivedRouteForTests();
        setDaemonOwned([]);
        unregisterSettings?.();
        unregisterSettings = undefined;
        quitSpy?.mockRestore();
        connectionsSpy?.mockRestore();
        filesContextSpy?.mockRestore();
        await connections?.dispose().catch(() => undefined);
        await Promise.all(
          activeStreams.map((stream) => stream.close().catch(() => undefined)),
        );
        await runtime?.shutdown('test').catch(() => undefined);
        __setDesktopW5FileStoreForTests(nodeW5FileStore);
        await w5Host.shutdown().catch(() => undefined);
      }
    }

    function trackCoworkRecord(): {
      recordExitState: { current?: Promise<unknown> };
      recordSpy: jest.SpyInstance;
    } {
      const realRecordNewCowork =
        coworkWorkspaceRecordsModule.recordNewCoworkWorkspace;
      const recordExitState: { current?: Promise<unknown> } = {};
      const recordSpy = jest
        .spyOn(coworkWorkspaceRecordsModule, 'recordNewCoworkWorkspace')
        .mockImplementation((request, signal) => {
          const run = realRecordNewCowork(request, signal);
          recordExitState.current = run.catch((error: unknown) => error);
          return run;
        });
      return { recordExitState, recordSpy };
    }

    it('a bridge create stalled in preflight cannot commit after shutdown', async () => {
      const w5Host = workspaceCommitHost(getDataDir());
      const { recordExitState, recordSpy } = trackCoworkRecord();
      const realNodeRead = nodeW5FileStore.read.bind(nodeW5FileStore);
      let readSpy: jest.SpyInstance | undefined;
      let commitSpy: jest.SpyInstance | undefined;
      try {
        __setDesktopW5FileStoreForTests(
          createW5CommitLogFileStore(() => w5Host),
        );
        createDaemon();
        const create = chatProjectCreate();

        const stalledManifestPath = getWorkspaceConfigPath('preflight-stalled');
        const indexPath = getWorkspaceIndexFilePath();
        let manifestReadSeen = false;
        let preflightStalled = false;
        const { promise: preflightGate, resolve: releasePreflight } =
          Promise.withResolvers<void>();
        readSpy = jest
          .spyOn(nodeW5FileStore, 'read')
          .mockImplementation(async (filePath) => {
            if (filePath === stalledManifestPath) {
              const result = await realNodeRead(filePath);
              manifestReadSeen = true;
              return result;
            }
            if (
              manifestReadSeen &&
              !preflightStalled &&
              filePath === indexPath
            ) {
              preflightStalled = true;
              await preflightGate;
            }
            return realNodeRead(filePath);
          });
        commitSpy = jest.spyOn(w5Host, 'commit');

        const pendingStalled = create(
          bridgeSender,
          'Preflight Stalled',
          randomUUID(),
        ).catch((error: unknown) => error);
        await waitFor(() => preflightStalled);
        expect(await drainDaemonCoworkCreates(10)).toBe(1);
        expect(presented(await pendingStalled)).toBe(
          'external.project_change_maybe_saved',
        );
        releasePreflight();
        await waitFor(() => recordExitState.current !== undefined);
        await recordExitState.current;
        expect(commitSpy).toHaveBeenCalledTimes(0);
        expect(await readIndexIds()).not.toContain('preflight-stalled');
        expect(existsSync(stalledManifestPath)).toBe(false);
      } finally {
        readSpy?.mockRestore();
        commitSpy?.mockRestore();
        recordSpy.mockRestore();
        __setDesktopW5FileStoreForTests(nodeW5FileStore);
        await w5Host.shutdown().catch(() => undefined);
      }
    }, 30_000);

    it('skips post-commit sidebar refresh and worktree-removal cleanup when an already-dispatched in-process create lands after shutdown expiry', async () => {
      const dataDir = getDataDir();
      const repoWorkspaceId = 'repo-cleanup';
      const repoPath = path.join(dataDir, 'repos', repoWorkspaceId);
      const staleCreatedAt = '2026-01-01T00:00:00.000Z';
      const staleUuid = deriveWorktreeUuid(
        repoWorkspaceId,
        'wt-stale',
        staleCreatedAt,
      );
      mkdirSync(repoPath, { recursive: true });
      const indexPath = getWorkspaceIndexFilePath();
      const indexDoc = await readIndexDocument();
      indexDoc.workspaces.push({
        id: repoWorkspaceId,
        name: 'Repo Cleanup',
        type: 'single-repo',
        color: '#123456',
        collapsed: false,
        order: indexDoc.workspaces.length,
      });

      const worktreesPath = getWorkspaceWorktreesFilePath(repoWorkspaceId);
      writeFileSync(indexPath, JSON.stringify(indexDoc));
      mkdirSync(path.dirname(getWorkspaceConfigPath(repoWorkspaceId)), {
        recursive: true,
      });
      writeFileSync(
        getWorkspaceConfigPath(repoWorkspaceId),
        JSON.stringify({
          version: 1,
          type: 'single-repo',
          repoPath,
          repos: [],
        }),
      );
      const original = JSON.stringify({
        version: 1,
        worktrees: [
          {
            id: 'wt-stale',
            uuid: staleUuid,
            branchName: 'stale',
            createdAt: staleCreatedAt,
            worktreePath: path.join(repoPath, 'wt-stale'),
          },
        ],
      });
      writeFileSync(worktreesPath, original);
      markWorkspaceWorktreeRecentlyRemoved(
        repoWorkspaceId,
        staleUuid,
        staleCreatedAt,
      );

      const w5Host = workspaceCommitHost(getDataDir());
      const { recordExitState, recordSpy } = trackCoworkRecord();
      const realCommit = w5Host.commit.bind(w5Host);
      const { promise: commitGate, resolve: releaseCommit } =
        Promise.withResolvers<void>();
      let commitSpy: jest.SpyInstance | undefined;
      const readSidebarSpy = jest.spyOn(
        sidebarItemsModule,
        'readAllSidebarItems',
      );
      try {
        __setDesktopW5FileStoreForTests(
          createW5CommitLogFileStore(() => w5Host),
        );
        createDaemon();
        const create = chatProjectCreate();

        let commitDispatched = false;
        commitSpy = jest
          .spyOn(w5Host, 'commit')
          .mockImplementation(async (request) => {
            if (!commitDispatched) {
              commitDispatched = true;
              await commitGate;
            }
            return realCommit(request);
          });

        const pending = create(
          bridgeSender,
          'Late Cleanup Guard',
          randomUUID(),
        ).catch((error: unknown) => error);
        await waitFor(() => commitDispatched);
        expect(await drainDaemonCoworkCreates(10)).toBe(1);
        expect(presented(await pending)).toBe(
          'external.project_change_maybe_saved',
        );
        releaseCommit();
        await waitFor(() => recordExitState.current !== undefined);
        await Promise.resolve(recordExitState.current);

        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(readSidebarSpy).toHaveBeenCalledTimes(0);
        expect(await readIndexIds()).toContain('late-cleanup-guard');
        expect(existsSync(getWorkspaceConfigPath('late-cleanup-guard'))).toBe(
          true,
        );
        expect(readFileSync(worktreesPath, 'utf8')).toBe(original);

        commitSpy.mockClear();
        readSidebarSpy.mockClear();
        recordExitState.current = undefined;
        createDaemon();
        const normal = await create(
          bridgeSender,
          'Normal Cleanup Guard',
          randomUUID(),
        );
        expect(normal.project.id).toBe('normal-cleanup-guard');
        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(readSidebarSpy).toHaveBeenCalledWith({
          persistRemovalCleanup: false,
        });
        expect(readFileSync(worktreesPath, 'utf8')).toBe(original);
      } finally {
        releaseCommit();
        await recordExitState.current?.catch(() => undefined);
        readSidebarSpy.mockRestore();
        commitSpy?.mockRestore();
        recordSpy.mockRestore();
        __setDesktopW5FileStoreForTests(nodeW5FileStore);
        await w5Host.shutdown().catch(() => undefined);
      }
    }, 30_000);

    it('treats a concurrent CLAUDE.md wx EEXIST race on a regular file as idempotent success while still rejecting symlinks', async () => {
      const dataDir = getDataDir();
      const mockedReadFile = jest.mocked(readFile);
      const defaultReadImpl = mockedReadFile.getMockImplementation();
      const simulateInitialEnoentOnce = (targetPath: string): void => {
        let injected = false;
        mockedReadFile.mockImplementation(
          async (...args: Parameters<typeof readFile>) => {
            if (!injected && args[0] === targetPath) {
              injected = true;
              throw Object.assign(new Error('ENOENT: no such file'), {
                code: 'ENOENT',
              });
            }
            if (defaultReadImpl) return defaultReadImpl(...args);
            return jest
              .requireActual<typeof FsPromises>('node:fs/promises')
              .readFile(...args);
          },
        );
      };

      try {
        const regularHome = getWorkspaceHomeDir('claude-race-regular');
        const regularClaudeMd = path.join(regularHome, 'CLAUDE.md');
        mkdirSync(regularHome, { recursive: true });
        writeFileSync(regularClaudeMd, 'concurrent writer content', 'utf8');
        simulateInitialEnoentOnce(regularClaudeMd);
        await expect(
          chatProjectUtilsModule.ensureCoworkHomeScaffold(
            'claude-race-regular',
          ),
        ).resolves.toBeUndefined();
        expect(readFileSync(regularClaudeMd, 'utf8')).toBe(
          'concurrent writer content',
        );
        expect(existsSync(path.join(regularHome, 'AGENTS.md'))).toBe(true);

        const danglingHome = getWorkspaceHomeDir('claude-race-dangling');
        const danglingClaudeMd = path.join(danglingHome, 'CLAUDE.md');
        const danglingTarget = path.join(dataDir, 'outside-dangling-claude.md');
        mkdirSync(danglingHome, { recursive: true });
        symlinkSync(danglingTarget, danglingClaudeMd);
        await expect(
          chatProjectUtilsModule.ensureCoworkHomeScaffold(
            'claude-race-dangling',
          ),
        ).rejects.toMatchObject({ code: 'EEXIST' });
        expect(existsSync(danglingTarget)).toBe(false);

        const liveLinkHome = getWorkspaceHomeDir('claude-race-live-link');
        const liveLinkClaudeMd = path.join(liveLinkHome, 'CLAUDE.md');
        const liveTarget = path.join(dataDir, 'outside-live-claude.md');
        mkdirSync(liveLinkHome, { recursive: true });
        writeFileSync(liveTarget, 'outside secret', 'utf8');
        symlinkSync(liveTarget, liveLinkClaudeMd);
        simulateInitialEnoentOnce(liveLinkClaudeMd);
        await expect(
          chatProjectUtilsModule.ensureCoworkHomeScaffold(
            'claude-race-live-link',
          ),
        ).rejects.toMatchObject({ code: 'EEXIST' });
        expect(readFileSync(liveTarget, 'utf8')).toBe('outside secret');

        const dirHome = getWorkspaceHomeDir('claude-race-dir');
        const dirClaudeMd = path.join(dirHome, 'CLAUDE.md');
        mkdirSync(dirClaudeMd, { recursive: true });
        simulateInitialEnoentOnce(dirClaudeMd);
        await expect(
          chatProjectUtilsModule.ensureCoworkHomeScaffold('claude-race-dir'),
        ).rejects.toMatchObject({ code: 'EEXIST' });
      } finally {
        if (defaultReadImpl) mockedReadFile.mockImplementation(defaultReadImpl);
      }
    });

    it('refuses a create whose session answers without the create as quit begins, never creating it in process', async () => {
      const { promise: sessionGate, resolve: open } =
        Promise.withResolvers<void>();
      const sent = createDaemon({ offered: false, sessionGate });
      const create = chatProjectCreate();
      const before = await readFile(getWorkspaceIndexFilePath());
      const pending = create(windowSender, 'Late').catch(
        (error: unknown) => error,
      );
      await waitFor(() => sent.opened.length === 1);
      closeDaemonCoworkCreates();
      open();
      expect(String(await pending)).toContain(
        "Couldn't create the project while the app is closing.",
      );
      expect(sent).toHaveLength(0);
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);
    });

    it("refuses a window's create once the route is withdrawn at shutdown, never creating it in process", async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      const before = await readFile(getWorkspaceIndexFilePath());
      unregisterSettings?.();
      unregisterSettings = undefined;
      await expect(create(windowSender, 'Late')).rejects.toThrow(
        "Couldn't create the project while the app is closing.",
      );
      expect(sent).toHaveLength(0);
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);
      await expect(create(bridgeSender, 'Bridged')).rejects.toThrow(
        "Couldn't create the project while the app is closing.",
      );
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);
    });
  });
});

describe('archive retention decided only by the daemon (CAN-4414)', () => {
  let unregister: (() => void) | undefined;
  const window = windowCaller;
  const bridge = bridgeCaller;
  const decided = { workspaceId: 'alpha', activityBaselineRecorded: true };

  interface Sent {
    readonly params: unknown;
    readonly idempotencyKey: string;
  }

  function daemon(
    options: {
      readonly offered?: readonly string[];
      readonly answer?: () => Promise<unknown>;
      readonly unreachable?: boolean;
    } = {},
  ): Sent[] {
    const sent: Sent[] = [];
    const offered = options.offered ?? [
      'core.workspace.retention.update',
      'core.worktree.update',
    ];
    unregister?.();
    unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        platform: 'linux',
        session: () =>
          options.unreachable
            ? Promise.reject(new Error('ECONNREFUSED'))
            : Promise.resolve({
                signal: new AbortController().signal,
                manifest: {
                  has: (_kind: string, operation: string) =>
                    offered.includes(operation),
                },
                instruction: ((
                  operation: string,
                  params: unknown,
                  call: { metadata: { idempotencyKey: string } },
                ): Promise<unknown> => {
                  expect(operation).toBe('core.workspace.retention.update');
                  sent.push({
                    params,
                    idempotencyKey: call.metadata.idempotencyKey,
                  });
                  return options.answer
                    ? options.answer()
                    : Promise.resolve(decided);
                }) as never,
              } as never),
        unreachableReason: (error) =>
          error instanceof Error && error.message === 'ECONNREFUSED'
            ? 'connect_timeout'
            : null,
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
    return sent;
  }

  const ipc = (
    caller: CanopyCallerDescriptor,
    request: { workspaceId?: string; idempotencyKey?: string } = {},
  ): Promise<unknown> =>
    projectedWorkspaceGuardedCommands({
      dispatcher: {
        instruction: () => {
          throw new Error('Decided in process.');
        },
      } as never,
      caller,
    }).updateRetention({
      workspaceId: request.workspaceId ?? 'alpha',
      patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
      source: 'workspace_settings',
      ...(request.idempotencyKey !== undefined && {
        idempotencyKey: request.idempotencyKey,
      }),
    });

  async function records(): Promise<readonly (string | null)[]> {
    return Promise.all(
      [
        getWorkspaceConfigPath('alpha'),
        getWorkspaceWorktreesFilePath('alpha'),
      ].map((file) => readFile(file, 'utf8').catch(() => null)),
    );
  }

  setupWorkspaceDirectory('canopy-retention-', () => {
    unregister?.();
    unregister = undefined;
  });

  beforeEach(async () => {
    const dataDir = getDataDir();
    await writeAllSidebarItems([
      {
        id: 'alpha',
        name: 'Alpha',
        type: 'single-repo',
        color: '#123456',
        collapsed: false,
        order: 0,
        repoPath: path.join(dataDir, 'alpha'),
        worktrees: [],
      },
    ]);
  });

  it('sends window, bridge and keyed saves and writes nothing in process', async () => {
    const before = await records();
    expect(before[0]).not.toBeNull();
    const sent = daemon();
    await expect(ipc(window)).resolves.toEqual(decided);
    await expect(ipc(bridge)).resolves.toEqual(decided);
    await expect(
      ipc(window, { idempotencyKey: 'window-key' }),
    ).resolves.toEqual(decided);
    expect(sent).toHaveLength(3);
    for (const { params } of sent)
      expect(params).toMatchObject({
        workspaceId: 'alpha',
        patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
      });
    const keys = sent.map(({ idempotencyKey }) => idempotencyKey);
    expect(new Set(keys).size).toBe(3);
    expect(keys[2]).toBe(forwardedIdempotencyKey(window, 'window-key'));
    expect(await records()).toEqual(before);
  });

  it('refuses with nothing sent and nothing written in process', async () => {
    const before = await records();
    daemon({ unreachable: true });
    expect(
      payload(await ipc(window).catch((error: unknown) => error)),
    ).toMatchObject({
      kind: 'unavailable',
      code: 'core.worktree.settings.daemonUnavailable',
      details: { reason: 'connect_timeout', effects: 'none' },
      retry: { kind: 'same_request' },
    });
    for (const offered of [[], ['core.workspace.retention.update']]) {
      const sent = daemon({ offered });
      await expect(ipc(bridge)).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      expect(sent).toEqual([]);
    }
    const sent = daemon();
    await expect(
      ipc({
        ...window,
        principalId: 'remote-device:phone',
        clientInstanceId: 'remote-core:1',
      }),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      ipc(bridge, { workspaceId: SHARED_CONTAINER_VIEWER_PROJECT_ID }),
    ).rejects.toMatchObject({
      payload: { details: { reason: 'read-only-scope' } },
    });
    await expect(
      ipc(window, { workspaceId: 'code-review-chat' }),
    ).rejects.toMatchObject({
      payload: { details: { reason: 'invalid-request' } },
    });
    expect(sent).toEqual([]);
    expect(await records()).toEqual(before);
  });

  it('refuses a lost answer as "may have been saved" and decides nothing again', async () => {
    const before = await records();
    const sent = daemon({
      answer: () => Promise.reject(new Error('socket closed')),
    });
    expect(
      payload(await ipc(window).catch((error: unknown) => error)),
    ).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
    expect(sent).toHaveLength(1);
    expect(await records()).toEqual(before);
  });
});

describe('workspace settings and repository changes fail closed on daemon outage (CAN-9913)', () => {
  let unregister: (() => void) | undefined;
  const nonWindowCaller: CanopyCallerDescriptor = {
    principalId: 'agent:1',
    clientInstanceId: 'agent:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };

  interface Sent {
    readonly operation: string;
    readonly params: unknown;
    readonly idempotencyKey: string;
  }

  function setupRoute(
    options: {
      readonly platform?: PlatformOperatingSystem | null;
      readonly reachable?: () => boolean;
      readonly isRepositoryAddPeerProven?: () => boolean;
      readonly sessionError?: Error;
      readonly unreachableReasons?: ReadonlyMap<
        unknown,
        BackgroundServiceUnreachableReason
      >;
      readonly offered?: readonly string[];
      readonly answer?: (operation: string, params: unknown) => unknown;
    } = {},
  ): {
    readonly sent: Sent[];
    readonly sessionCalls: jest.Mock;
    readonly onFallback: jest.Mock<void, [BackgroundServiceUnreachableReason]>;
  } {
    const sent: Sent[] = [];
    const onFallback = jest.fn<void, [BackgroundServiceUnreachableReason]>();
    const sessionCalls = jest.fn(() =>
      options.sessionError !== undefined
        ? Promise.reject(options.sessionError)
        : Promise.resolve({
            signal: new AbortController().signal,
            manifest: {
              has: (_kind: string, operation: string) =>
                (
                  options.offered ?? [
                    'core.workspace.planDetection.update',
                    'core.workspace.privateMemory.update',
                  ]
                ).includes(operation),
            },
            instruction: ((
              operation: string,
              params: unknown,
              call: { metadata: { idempotencyKey: string } },
            ): Promise<unknown> => {
              sent.push({
                operation,
                params,
                idempotencyKey: call.metadata.idempotencyKey,
              });
              try {
                return Promise.resolve(
                  options.answer
                    ? options.answer(operation, params)
                    : operation === 'core.workspace.privateMemory.update'
                      ? {
                          workspaceId: 'alpha',
                          privateMemory:
                            (params as { privateMemory?: boolean })
                              .privateMemory ?? true,
                        }
                      : {},
                );
              } catch (error) {
                return Promise.reject(
                  error instanceof Error ? error : new Error(String(error)),
                );
              }
            }) as never,
          } as never),
    );
    unregister?.();
    unregister = registerDaemonWorkspaceMetadataRoute(
      createDaemonWorkspaceMetadataRoute({
        platform: options.platform === undefined ? 'linux' : options.platform,
        reachable: options.reachable,
        isRepositoryAddPeerProven: options.isRepositoryAddPeerProven,
        session: sessionCalls,
        unreachableReason: (error) =>
          options.unreachableReasons?.get(error) ?? null,
        onFallback,
      }),
    );
    return { sent, sessionCalls, onFallback };
  }

  function commands(
    caller: CanopyCallerDescriptor,
    allowLocal = false,
  ): {
    readonly api: ReturnType<typeof projectedWorkspaceMetadataCommands>;
    readonly localInstruction: jest.Mock;
  } {
    const localInstruction = jest.fn(async (operation: string) => {
      if (!allowLocal) throw new Error('Decided in process.');
      const projection = takeWorkspaceMetadataProjection(
        operation as
          | 'core.workspace.planDetection.update'
          | 'core.workspace.privateMemory.update',
      );
      if (projection) await runWorkspaceMetadataProjection(projection);
      throw new WorkspaceMetadataProjectionAnswered();
    });
    return {
      api: projectedWorkspaceMetadataCommands({
        dispatcher: {
          instruction: localInstruction,
        } as never,
        caller,
      }),
      localInstruction,
    };
  }

  async function snapshotRecords(): Promise<{
    readonly index: Buffer;
    readonly manifest: Buffer;
  }> {
    return {
      index: await readFile(getWorkspaceIndexFilePath()),
      manifest: await readFile(getWorkspaceConfigPath('alpha')),
    };
  }

  setupWorkspaceDirectory('canopy-711ab-', () => {
    unregister?.();
    unregister = undefined;
  });

  beforeEach(async () => {
    await writeAllSidebarItems([coworkItem('alpha', 0)]);
    mkdirSync(path.dirname(getWorkspaceConfigPath('alpha')), {
      recursive: true,
    });
    await writeFile(
      getWorkspaceConfigPath('alpha'),
      JSON.stringify({ version: 1, type: 'cowork' }),
    );
  });

  const add = {
    workspaceId: 'alpha',
    repository: { repoPath: '/repos/mobile' },
    source: 'workspace_settings',
    organizationSynced: false,
  } as const;
  const removal = {
    workspaceId: 'alpha',
    repoId: 'mobile',
    source: 'workspace_settings',
    organizationSynced: false,
  } as const;
  const repositoryOps = [
    'core.workspace.repository.add',
    'core.workspace.repository.remove',
  ];

  it.each<
    [
      PlatformOperatingSystem,
      BackgroundServiceUnreachableReason | 'latched' | 'lease_lapsed',
    ]
  >([
    ['linux', 'latched'],
    ['linux', 'host_unavailable'],
    ['linux', 'connect_timeout'],
    ['linux', 'connection_lost'],
    ['linux', 'lease_lapsed'],
    ['darwin', 'lease_lapsed'],
    ['win32', 'lease_lapsed'],
  ])(
    'workspace writes on %s refuse %s before dispatch',
    async (platform, reason) => {
      const before = await snapshotRecords();
      const failure = new Error(reason);
      const settings = [
        'core.workspace.planDetection.update',
        'core.workspace.privateMemory.update',
      ];
      const operations =
        platform === 'linux' ? [...repositoryOps, ...settings] : repositoryOps;
      const { sent, sessionCalls } = setupRoute({
        platform,
        offered: operations,
        reachable: () => reason !== 'latched',
        ...(reason === 'latched' || reason === 'lease_lapsed'
          ? {}
          : {
              sessionError: failure,
              unreachableReasons: new Map([[failure, reason]]),
            }),
        answer: () => {
          throw new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          });
        },
      });
      const { api, localInstruction } = commands(windowCaller);
      const notified = jest.fn();
      const unsubscribe = onScriptActionsRepositoryAdd(notified);
      try {
        const errors = [
          await rejected(api.saveRepositoryAdd(add)),
          await rejected(api.saveRepositoryRemoval(removal)),
        ];

        if (platform === 'linux') {
          errors.push(
            await rejected(api.updatePlanDetection(planSettings())),
            await rejected(api.updatePrivateMemory(memorySettings())),
          );
        }
        for (const error of errors) {
          expect(mayHaveBeenSaved(error)).toBe(false);
          expect(payload(error)).toMatchObject({
            kind: 'unavailable',
            details: { reason },
            retry: { kind: 'same_request' },
          });
        }
        expect(localInstruction).not.toHaveBeenCalled();
        expect(notified).not.toHaveBeenCalled();
        expect(sessionCalls).toHaveBeenCalledTimes(
          reason === 'latched' ? 0 : operations.length,
        );
        expect(sent.map(({ operation }) => operation)).toEqual(
          reason === 'lease_lapsed' ? operations : [],
        );
        expect(await snapshotRecords()).toEqual(before);
      } finally {
        unsubscribe();
      }
    },
  );

  it('keeps the original add key and selection across outages after a lost reply', async () => {
    let reachable = true;
    const disconnected = new Error('dropped during acquisition');
    const { sent, sessionCalls } = setupRoute({
      offered: repositoryOps,
      unreachableReasons: new Map([[disconnected, 'connection_lost']]),
      reachable: () => reachable,
      answer: () => {
        if (sent.length === 1) throw new Error('lost reply');
        throw new CanopyClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        });
      },
    });
    const { api, localInstruction } = commands(windowCaller);
    async function expectUncertainAdd(): Promise<void> {
      const error = await api
        .saveRepositoryAdd(add)
        .catch((failure: unknown) => failure);
      expect(mayHaveBeenSaved(error)).toBe(true);
      expect(payload(error)).toMatchObject({
        kind: 'unavailable',
        details: { idempotencyKey: sent[0]?.idempotencyKey },
        retry: { kind: 'same_idempotency_key' },
      });
    }

    await expectUncertainAdd();
    reachable = false;
    await expect(api.saveRepositoryRemoval(removal)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { reason: 'latched' },
        retry: { kind: 'same_request' },
      },
    });
    await expectUncertainAdd();
    reachable = true;
    sessionCalls.mockRejectedValueOnce(disconnected);
    await expectUncertainAdd();
    await expectUncertainAdd();
    reachable = false;
    await expectUncertainAdd();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(localInstruction).not.toHaveBeenCalled();
  });

  it.each(['accepted', 'lost reply', 'refused'])(
    'orders an add retry behind another window’s pending removal (%s)',
    async (outcome) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { sent } = setupRoute({
        offered: repositoryOps,
        answer: async (operation) => {
          if (sent.length === 1) throw new Error('lost add reply');
          if (operation === 'core.workspace.repository.remove') {
            entered.resolve();
            await release.promise;
            if (outcome === 'lost reply') throw new Error('lost removal reply');
            if (outcome === 'refused')
              throw new CanopyClientError({
                kind: 'not_found',
                message: DAEMON_LEASE_REQUIRED_MESSAGE,
                retry: { kind: 'never' },
              });
            return { removed: { id: 'mobile', name: 'mobile' } };
          }
          const replay =
            sent.at(-1)?.idempotencyKey === sent[0]?.idempotencyKey;
          return {
            repository: { id: replay ? 'mobile' : 'mobile-2', name: 'mobile' },
          };
        },
      });
      const { api, localInstruction } = commands(windowCaller);
      const other = commands({
        ...windowCaller,
        clientInstanceId: 'electron-web-contents:2',
      });
      const notified = jest.fn();
      const unsubscribe = onScriptActionsRepositoryAdd(notified);
      try {
        await expect(api.saveRepositoryAdd(add)).rejects.toMatchObject({
          payload: { retry: { kind: 'same_idempotency_key' } },
        });
        const removing = other.api
          .saveRepositoryRemoval(removal)
          .catch((error: unknown) => payload(error));
        await entered.promise;
        const retry = api.saveRepositoryAdd(add);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const pendingSends = sent.length;
        const pendingNotifications = notified.mock.calls.length;
        release.resolve();
        const [result, added] = await Promise.all([removing, retry]);
        if (outcome === 'accepted') expect(result).toBeUndefined();
        else
          expect(result).toMatchObject({
            kind: 'unavailable',
            retry: {
              kind: outcome === 'refused' ? 'same_request' : 'after_refresh',
            },
          });
        const id = outcome === 'refused' ? 'mobile' : 'mobile-2';
        expect(added.id).toBe(id);
        expect(notified).toHaveBeenCalledTimes(1);
        expect(notified).toHaveBeenCalledWith({
          projectId: 'alpha',
          repoIds: [id],
          operationId: added.scriptActionsOperationId,
        });
        expect(pendingSends).toBe(2);
        expect(pendingNotifications).toBe(0);
        expect(sent).toHaveLength(3);
        if (outcome === 'refused') expect(sent[2]).toEqual(sent[0]);
        else {
          expect(sent[2]?.idempotencyKey).not.toBe(sent[0]?.idempotencyKey);
          expect(sent[2]?.params).not.toEqual(sent[0]?.params);
        }
        expect(localInstruction).not.toHaveBeenCalled();
        expect(other.localInstruction).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        unsubscribe();
      }
    },
  );

  it('finishes an in-flight add retry and its notification before removal', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const { sent } = setupRoute({
      offered: repositoryOps,
      answer: async (operation) => {
        if (sent.length === 1) throw new Error('lost add reply');
        if (operation === 'core.workspace.repository.remove') {
          events.push('remove');
          return { removed: { id: 'mobile', name: 'mobile' } };
        }
        entered.resolve();
        await release.promise;
        return { repository: { id: 'mobile', name: 'mobile' } };
      },
    });
    const { api } = commands(windowCaller);
    const unsubscribe = onScriptActionsRepositoryAdd(({ repoIds }) => {
      events.push(...repoIds);
    });
    try {
      await expect(api.saveRepositoryAdd(add)).rejects.toMatchObject({
        payload: { retry: { kind: 'same_idempotency_key' } },
      });
      const retry = api.saveRepositoryAdd(add);
      await entered.promise;
      const removing =
        commands(windowCaller).api.saveRepositoryRemoval(removal);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      const [added] = await Promise.all([retry, removing]);
      expect(added.id).toBe('mobile');
      expect(sent[1]).toEqual(sent[0]);
      expect(events).toEqual(['mobile', 'remove']);
    } finally {
      release.resolve();
      unsubscribe();
    }
  });

  it('keeps other workspaces independent and refuses queued work if the route closes', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { sent } = setupRoute({
      offered: repositoryOps,
      answer: async () => {
        if (sent.length === 1) {
          entered.resolve();
          await release.promise;
        }
        return { removed: { id: 'mobile', name: 'mobile' } };
      },
    });
    const { api, localInstruction } = commands(windowCaller);
    const removing = api.saveRepositoryRemoval(removal);
    await entered.promise;
    const queued = api.saveRepositoryAdd(add);
    try {
      await api.saveRepositoryRemoval({ ...removal, workspaceId: 'beta' });
      expect(sent.map(({ operation }) => operation)).toEqual([
        'core.workspace.repository.remove',
        'core.workspace.repository.remove',
      ]);
      unregister?.();
    } finally {
      release.resolve();
    }
    await removing;
    await expect(queued).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(localInstruction).not.toHaveBeenCalled();
  });

  it('keeps a retained add at capacity after a refused removal', async () => {
    const { sent } = setupRoute({
      offered: repositoryOps,
      answer: (operation) => {
        if (operation === 'core.workspace.repository.remove')
          throw new CanopyClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          });
        throw new Error('lost add reply');
      },
    });
    const { api } = commands(windowCaller);
    const lost = { payload: { retry: { kind: 'same_idempotency_key' } } };
    await expect(api.saveRepositoryAdd(add)).rejects.toMatchObject(lost);
    for (let i = 1; i < 128; i++) {
      await expect(
        api.saveRepositoryAdd({
          ...add,
          repository: { repoPath: `/repos/other-${i}` },
        }),
      ).rejects.toMatchObject(lost);
    }
    await expect(api.saveRepositoryRemoval(removal)).rejects.toMatchObject({
      payload: { retry: { kind: 'same_request' } },
    });
    await expect(api.saveRepositoryAdd(add)).rejects.toMatchObject(lost);
    expect(sent.at(-1)).toEqual(sent[0]);
  });

  it('keeps organization sync and unproven attached adds in process', async () => {
    const { sent, sessionCalls } = setupRoute({
      offered: repositoryOps,
      isRepositoryAddPeerProven: () => false,
    });
    await expect(
      routeWorkspaceRepositoryAdd(
        { ...add, organizationSynced: true },
        windowCaller,
      ),
    ).resolves.toBeNull();
    await expect(
      routeWorkspaceRepositoryRemove(
        { ...removal, organizationSynced: true },
        windowCaller,
      ),
    ).resolves.toBe(false);
    for (const caller of [bridgeCaller, nonWindowCaller]) {
      await expect(
        routeWorkspaceRepositoryAdd(add, caller),
      ).resolves.toBeNull();
      await expect(
        routeWorkspaceRepositoryRemove(removal, caller),
      ).resolves.toBe(false);
    }
    expect(sessionCalls).not.toHaveBeenCalled();
    await expect(
      routeWorkspaceRepositoryAdd(add, windowCaller),
    ).resolves.toBeNull();
    expect(sessionCalls).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  const planSettings = (
    rule = 'rule-a',
  ): {
    workspaceId: string;
    planDetection: { disabledRuleIds: string[] };
    source: 'desktop';
  } => ({
    workspaceId: 'alpha',
    planDetection: { disabledRuleIds: [rule] },
    source: 'desktop',
  });
  const memorySettings = (
    privateMemory = true,
  ): {
    workspaceId: string;
    privateMemory: boolean;
    source: 'workspace_settings';
  } => ({
    workspaceId: 'alpha',
    privateMemory,
    source: 'workspace_settings',
  });

  it('preserves domain not_found and unclassified errors', async () => {
    const before = await snapshotRecords();
    const { api, localInstruction } = commands(windowCaller);

    setupRoute({
      answer: () => {
        throw new CanopyClientError({
          kind: 'not_found',
          code: 'core.workspace.notFound',
          message: 'Project was not found.',
          retry: { kind: 'never' },
        });
      },
    });
    const domainNotFound = await api
      .updatePrivateMemory(memorySettings())
      .catch((error: unknown) => error);
    expect(payload(domainNotFound)).toMatchObject({
      kind: 'not_found',
      code: 'core.workspace.notFound',
      retry: { kind: 'never' },
    });

    const unexpected = new Error('unexpected-session-bug');
    const { onFallback } = setupRoute({ sessionError: unexpected });
    await expect(api.updatePlanDetection(planSettings())).rejects.toBe(
      unexpected,
    );
    expect(onFallback).not.toHaveBeenCalled();

    expect(localInstruction).not.toHaveBeenCalled();
    expect(await snapshotRecords()).toEqual(before);
  });

  it('routes a selected window on Windows and preserves Remote Control, non-window, and missing-operation paths', async () => {
    const win = setupRoute({ platform: 'win32' });
    const winCmds = commands(windowCaller);
    await winCmds.api.updatePlanDetection(planSettings('rule-win'));
    const winMemory = await winCmds.api.updatePrivateMemory(memorySettings());
    expect(winMemory).toEqual({ workspaceId: 'alpha', privateMemory: true });
    expect(win.sent.map(({ operation }) => operation)).toEqual([
      'core.workspace.planDetection.update',
      'core.workspace.privateMemory.update',
    ]);
    expect(winCmds.localInstruction).not.toHaveBeenCalled();

    const latched = setupRoute({ reachable: () => false });
    for (const caller of [bridgeCaller, nonWindowCaller]) {
      const local = commands(caller, true);
      await local.api.updatePlanDetection(planSettings('rule-rc'));
      const memory = await local.api.updatePrivateMemory(memorySettings());
      expect(memory).toEqual({ workspaceId: 'alpha', privateMemory: true });
      expect(local.localInstruction).toHaveBeenCalledTimes(2);
    }
    expect(latched.sessionCalls).not.toHaveBeenCalled();
    expect(latched.sent).toEqual([]);

    const unadvertised = setupRoute({ offered: [] });
    const localWindow = commands(windowCaller, true);
    await localWindow.api.updatePlanDetection(
      planSettings('rule-unadvertised'),
    );
    const unadvertisedMemory = await localWindow.api.updatePrivateMemory(
      memorySettings(false),
    );
    expect(unadvertisedMemory).toEqual({
      workspaceId: 'alpha',
      privateMemory: false,
    });
    expect(unadvertised.sent).toEqual([]);
    expect(localWindow.localInstruction).toHaveBeenCalledTimes(2);
  });

  it('propagates definite post-send refusals and refuses lost or malformed answers without replay or local fallback', async () => {
    const before = await snapshotRecords();
    const { api, localInstruction } = commands(windowCaller);

    const conflictRoute = setupRoute({
      answer: () => {
        throw new CanopyClientError({
          kind: 'conflict',
          code: 'core.workspace.revisionConflict',
          message: 'Project changed elsewhere.',
          retry: { kind: 'after_refresh', resource: 'workspaces' },
        });
      },
    });
    const conflict = await api
      .updatePlanDetection(planSettings())
      .catch((error: unknown) => error);
    expect(mayHaveBeenSaved(conflict)).toBe(false);
    expect(payload(conflict)).toMatchObject({
      kind: 'conflict',
      code: 'core.workspace.revisionConflict',
    });
    expect(conflictRoute.sent).toHaveLength(1);

    const lostRoute = setupRoute({
      answer: () => {
        throw new Error('socket closed');
      },
    });
    const lost = await api
      .updatePlanDetection(planSettings())
      .catch((error: unknown) => error);
    expect(mayHaveBeenSaved(lost)).toBe(true);
    expect(payload(lost)).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
    expect(lostRoute.sent).toHaveLength(1);

    const malformedRoute = setupRoute({
      answer: () => ({ unexpected: true }),
    });
    const malformed = await api
      .updatePrivateMemory(memorySettings())
      .catch((error: unknown) => error);
    expect(mayHaveBeenSaved(malformed)).toBe(true);
    expect(payload(malformed)).toMatchObject({
      kind: 'unavailable',
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
    expect(malformedRoute.sent).toHaveLength(1);

    expect(localInstruction).not.toHaveBeenCalled();
    expect(await snapshotRecords()).toEqual(before);
  });
});
