import { standIn } from '@canopy/core-runtime/platform/testing';
import type * as LegacyStorage from '../lib/__tests__/fixtures/w5-legacy-storage';
jest.mock('@canopy/core-runtime/storage', () =>
  jest
    .requireActual<typeof LegacyStorage>(
      '../lib/__tests__/fixtures/w5-legacy-storage',
    )
    .createLegacyW5StorageMock(),
);
import type * as TsxWorkerThreads from '../ledger/__tests__/fixtures/tsx-worker-threads';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof TsxWorkerThreads>(
      '../ledger/__tests__/fixtures/tsx-worker-threads',
    )
    .createTsxWorkerThreads(),
);
import type * as FsPromises from 'node:fs/promises';
import { z } from 'zod';
let mockRead: ((target: string) => Promise<string | undefined>) | undefined;
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  return {
    ...actual,
    readFile: async (
      ...args: Parameters<typeof actual.readFile>
    ): Promise<unknown> =>
      (await mockRead?.(typeof args[0] === 'string' ? args[0] : '')) ??
      actual.readFile(...args),
  };
});
jest.mock('../observability', () => ({
  getObservabilityService: (): object => ({ recordAppDiagnostic: jest.fn() }),
}));
jest.mock('../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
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
import type * as RecordClient from '../terminal/record-client';
jest.mock('../terminal/record-client', () => ({
  ...jest.requireActual<typeof RecordClient>('../terminal/record-client'),
  daemonTerminalRecordClient: {
    peekAvailable: (): boolean => false,
    available: (): Promise<boolean> => Promise.resolve(false),
  },
}));
import type * as HistoryRoute from '../canopy-runtime/daemon-chat-history-route';
jest.mock('../canopy-runtime/daemon-chat-history-route', () => ({
  ...jest.requireActual<typeof HistoryRoute>(
    '../canopy-runtime/daemon-chat-history-route',
  ),
  scaffoldChatHistoryOnDaemon: async (
    params: object,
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
import type * as DesktopTelemetry from '../lib/desktop-telemetry';
jest.mock('../lib/desktop-telemetry', () => ({
  ...jest.requireActual<typeof DesktopTelemetry>('../lib/desktop-telemetry'),
  recordStandaloneProjectCrudTelemetry: jest.fn(),
}));
const mockExternalProjectScan = jest.fn<Promise<unknown>, []>();
jest.mock(
  '../external-projects/daemon-external-project-discovery-route',
  () => ({
    scanExternalProjectsInDaemon: (): Promise<unknown> =>
      mockExternalProjectScan(),
  }),
);
import type * as ExternalProjectLedger from '../external-projects/ledger';
const mockImportStep = jest.fn<Promise<unknown>, [unknown]>();
jest.mock('../external-projects/ledger', () => ({
  ...jest.requireActual<typeof ExternalProjectLedger>(
    '../external-projects/ledger',
  ),
  markExternalProjectScan: (): Promise<void> => Promise.resolve(),
  runExternalProjectImportStep: (action: unknown): Promise<unknown> =>
    mockImportStep(action),
}));
jest.mock('../pipelines/execution-runtime', () => ({}));
jest.mock('../ledger/lifecycle', () => ({}));

import { createHash, randomUUID } from 'node:crypto';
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
import os from 'node:os';
import path from 'node:path';
import { duplexPair } from 'node:stream';
import { CanopyClientError, createCanopyClient } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import * as hostPlatform from '@canopy/core-platform/host-platform';
import { installItemFile } from '@canopy/core-platform/item-file-install';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  createRuntimeProfileGraph,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
} from '@canopy/core-runtime';
import { serveCanopyControlStream } from '@canopy/core-runtime/node/daemon/control-plane';
import {
  createCoreExternalProjectLedgerModule,
  createExternalProjectLedgerStore,
} from '@canopy/core-runtime/node/external-projects/ledger-store';
import {
  W5CommitRefusedError,
  W5ProcessFileLockTimeoutError,
} from '@canopy/core-runtime/node/w5/commit-log/errors';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { mainAdvisorChatReadHost } from '../app-advisor/advisor-chat-read-host';
import { scheduleDesktopStructureChanged } from '../services/desktop-structure-signal';
import { createW5HostedWorktreeSettingsModule } from '@canopy/core-runtime/node/w5/workspace-metadata/worktree-settings-module';
import { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
import { createDaemonWorkspaceItemsHost } from '@canopy/core-runtime/node/workspace/daemon-workspace-items';
import { createDaemonWorkspaceTextItemsHost } from '@canopy/core-runtime/node/workspace/daemon-workspace-text-items';
import {
  createProjectTaskLookup,
  type ProjectTaskAnswer,
} from '@canopy/core-runtime/node/workspace/project-task-lookup';
import { createTaskRunCheck } from '@canopy/core-runtime/node/workspace/task-run-check';
import { createCoreWorkspaceItemHandlers } from '@canopy/core-runtime/node/workspace/workspace-items';
import { createWorkspaceTextItemProviders } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { workEntryRegistryRetiredPath } from '@canopy/core-runtime/node/work-entries';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
import * as coreStorage from '@canopy/core-runtime/storage';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import {
  getCoworkManagedDir,
  getCoworkManagedSubdir,
} from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import * as worktreeDataCleanup from '@canopy/desktop-shared/node/lib/worktree-data-cleanup';
import { byteStream } from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-daemon-record-harness';
import {
  DEFAULT_COWORK_WORKSPACE_ID,
  IPC_CHANNELS,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type CoworkSidebarItem,
  type SidebarItem,
} from '@canopy/desktop-shared/types';
import { refusalText } from '@/lib/inline-app-error';
import { AppErrorSchema } from '@canopy/protocol/app-errors';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  CORE_COWORK_CHAT_PROJECT_GRANTS,
  CORE_COWORK_CHAT_PROJECT_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_ITEM_INSTRUCTIONS,
  CORE_WORKSPACE_ITEM_QUERIES,
} from '@canopy/protocol/canopy-core';
import { ipcMain } from 'electron';
import { createDaemonCoworkChatProjectModule } from '../../../../core-daemon/src/cowork-chat-project';
import { createDaemonCoworkDerivedDirModule } from '../../../../core-daemon/src/cowork-derived-dir';
import { createDaemonPersonalUpgradeListModule } from '../../../../core-daemon/src/personal-upgrade-list';
import {
  createCoreWorkspaceItemsAdapter,
  desktopWorkspaceItemScopeHost,
} from '../canopy-runtime/core-workspace-items-adapter';
import { createDesktopWorkspaceTextItemProviders } from '../canopy-runtime/core-workspace-note-items-host';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import { createElectronDaemonConnectionService } from '../canopy-runtime/electron-daemon-connection';
import {
  ELECTRON_DAEMON_BASE_DEFINITIONS,
  ELECTRON_DAEMON_BASE_STREAMS,
  ELECTRON_DAEMON_WORKSPACE_SETTINGS_INSTRUCTIONS,
} from '../canopy-runtime/electron-daemon-definitions/electron-daemon-lanes';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import * as electronDaemonOwner from '../canopy-runtime/electron-daemon-owner';
import { registerDesktopDaemonWorktreeSettingsRoute } from '../canopy-runtime/electron-daemon-worktree-settings-access';
import * as repositoryCreation from '../canopy-runtime/worker-git-repository-creation-dispatch';
import type { WorkspaceItemsDispatcher } from '../canopy-runtime/workspace-item-attachments-dispatch';
import { projectedWorkspaceGuardedCommands } from '../canopy-runtime/workspace-guarded-dispatch';
import { projectedWorkspaceMetadataCommands } from '../canopy-runtime/workspace-metadata-dispatch';
import { discoverExternalProjects } from '../external-projects/discovery';
import { importExternalProjects } from '../external-projects/import';
import * as appErrorPolicy from '../ipc/app-error-policy';
import { registerChatProjectHandlers } from '../ipc/chat-projects';
import { registerIpcHandler } from '../ipc/register';
import { registerWorkspaceItemHandlers } from '../ipc/workspace-items';
import {
  createOrReuseTemporaryWorkspaceFromRepos,
  createOrReuseTemporaryWorkspaceFromWorkspaces,
} from '../lib/adhoc-multi-repo-workspaces';
import { CanopyCloudConfigError } from '../canopy-cloud/config';
import { getCanopyJsonPath } from '../lib/canopy-json';
import * as boundCreateRoute from '../lib/daemon-workspace-bound-create-route';
import {
  serializeChatProjectOperation,
  serializeWorkspaceMutation,
} from '../lib/chat-project-operation-queue';
import { ensureCoworkHomeScaffold } from '../lib/chat-project-utils';
import {
  assertCoworkChatRootPresent,
  assertCoworkWorkspaceRootPresent,
  withWorkspaceDirectoryWrite,
} from '../lib/cowork-folder-guard';
import { listCoworkWorkspacesAsChatProjects } from '../lib/cowork-workspace-crud';
import {
  coworkMigrationMapTestExports,
  writeCoworkMigrationMap,
} from '../lib/cowork-migration-map';
import {
  discardCoworkWorkspaceRecord,
  provisionCoworkWorkspaceRecord,
} from '../lib/cowork-workspace-records';
import type * as CoworkChatProjectRoute from '../lib/daemon-cowork-chat-project-route';
import {
  ensureCoworkDerivedDirInDaemon,
  resetDaemonCoworkDerivedRouteForTests,
} from '../lib/daemon-cowork-derived-route';
import * as sidebarItemsModule from '../lib/sidebar-items';
import {
  W5AuthorityUnreachableError,
  W5RecordOverloadedError,
  type W5FileRead,
} from '@canopy/core-runtime/node/w5/file-store';
import {
  createDaemonWorkspaceMetadataRoute,
  forwardedIdempotencyKey,
  registerDaemonWorkspaceMetadataRoute,
} from '../lib/daemon-workspace-metadata-route';
import {
  createDaemonWorktreeSettingsRoute,
  drainDaemonCoworkCreates,
  registerDaemonWorktreeSettingsRoute,
} from '../lib/daemon-worktree-settings-route';
import {
  captureDirectoryEffects,
  directoryEffectsAdmitted,
} from '../lib/directory-effect-admission';
import * as git from '../lib/git';
import { getOrgMemberFolderInspector } from '../lib/org-member-folder-inspection';
import {
  createOrgProjectMaterialization,
  type OrgProjectMaterializationDeps,
} from '../lib/org-project-materialization';
import { createProductionDeps } from '../lib/org-project-materialization-deps';
import {
  getAppAdvisorHomeDir,
  getArchivedContainerManifestPath,
  getOrgProjectSetupsDir,
  getSidebarItemGroupsFilePath,
  getWorkspaceConfigPath,
  getWorkspaceDir,
  getWorkspaceHomeDir,
  getWorkspaceIndexFilePath,
  getWorkspaceWorkEntriesFilePath,
  getWorkspaceWorktreesFilePath,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import { flushPreferencesWrites } from '../lib/preferences-store';
import { READ_ONLY_SCOPE_ERROR } from '../lib/read-only-scope';
import {
  __resetSidebarItemsStateForTests,
  readAllSidebarItems,
  setWorkspaceActivitySectionOrder,
  writeAllSidebarItems,
} from '../lib/sidebar-items';
import { removeSplitCreatedWorkspace } from '../lib/split-temporary-workspace-records';
import {
  __setDesktopW5FileStoreForTests,
  createW5CommitLogFileStore,
  W5FileWriteRefusedError,
  W5RevisionConflictError,
  withW5Commit,
} from '../lib/w5-commit-log-file-store';
import { nodeW5FileStore } from '../lib/w5-file-store';
import {
  createW5DegradedStore,
  W5DaemonHandoffError,
} from '../lib/w5-handoff-store';
import { withW5RepositoryLock } from '../lib/w5-repository-locks';
import {
  WORKSPACE_MANIFEST_STORAGE,
  withStorageAdmission,
} from '../lib/w5-storage';
import * as workEntryRepositoryModule from '../lib/work-entry-repository';
import { cleanupCompositionDestination } from '../lib/workspace-composition-records';
import { saveDefaultPluginsAndVisibility } from '../lib/workspace-default-plugins-save';
import type { WorkspacePluginsUpdateOutcome } from '../lib/workspace-plugin-defaults';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  markWorkspaceWorktreeRecentlyRemoved,
  readAttachedRepositories,
  removeWorkspaceWorktrees,
  setBeforeProjectPluginDefaultsChangeHandler,
  updateWorkspaceOwnership,
} from '../lib/workspace-persistence';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import {
  addWorkspaceFromRemote,
  findOrCreateSingleRepoWorkspaceForRepo,
  importWorkspaceFromRepoPath,
} from '../lib/workspace-service';
import { withPersonalProjectPreviewDeadline } from '../services/personal-project-preview';
import { onScriptActionsRepositoryAdd } from '@canopy/core-runtime/node/workspace/script-actions-lifecycle';
import { sidebarItemGroupsService } from '../services/sidebar-item-groups-service';
import { W5CommitLogHost } from '../w5-commit-log/commit-log-host';

const containing = (text: string): unknown => expect.stringContaining(text);
const anyOf = (type: unknown): unknown => expect.any(type);

jest.setTimeout(30_000);

const createdAt = '2026-01-01T00:00:00.000Z';
const owner = {
  type: 'organization',
  organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  projectId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  instanceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  bindingGeneration: 2,
} as const;
const item = (id: string, order: number): CoworkSidebarItem => ({
  id,
  name: `Project ${id}`,
  type: 'cowork',
  color: '#7C3AED',
  collapsed: false,
  order,
  cowork: { createdAt },
});
const projects = ['alpha', 'beta', 'gamma'].map(item);
const mockedFs = jest.requireMock<typeof FsPromises>('node:fs/promises');
const originalDataDir = process.env.CANOPY_DATA_DIR;
let dataDir: string;
let root: string;
let host: W5CommitLogHost | undefined;
let unregister: (() => void)[] = [];

function seed(file: string, value: unknown): void {
  const target = path.resolve(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(
    target,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}
const bytes = (file: string): string | null =>
  existsSync(path.resolve(root, file))
    ? readFileSync(path.resolve(root, file), 'utf8')
    : null;
function indexed(file = 'index.json'): Record<string, unknown>[] {
  return z
    .object({ workspaces: z.array(z.record(z.string(), z.unknown())) })
    .parse(JSON.parse(bytes(file) ?? '')).workspaces;
}
const ids = (file?: string): unknown[] => indexed(file).map(({ id }) => id);
const records = (): unknown => [
  bytes('index.json'),
  bytes('alpha/workspace.json'),
  bytes('alpha/worktrees.json'),
];
function useCommitLog(): W5CommitLogHost {
  const started = new W5CommitLogHost({
    root,
    dbPath: path.join(dataDir, 'w5/commit-log.sqlite'),
    workerEntry: path.join(
      __dirname,
      '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
    ),
  });
  host = started;
  __setDesktopW5FileStoreForTests(createW5CommitLogFileStore(() => started));
  return started;
}

beforeEach(async () => {
  dataDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'index-')));
  root = path.join(dataDir, 'workspaces');
  process.env.CANOPY_DATA_DIR = dataDir;
  __resetSidebarItemsStateForTests();
  await writeAllSidebarItems(projects);
});
afterEach(async () => {
  for (const stop of unregister) stop();
  unregister = [];
  mockRead = undefined;
  await settleDetachedWork();
  await flushPreferencesWrites();
  jest.restoreAllMocks();
  __setDesktopW5FileStoreForTests(nodeW5FileStore);
  await host?.shutdown();
  host = undefined;
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('the project list on disk', () => {
  it('adds the default project after the others, but never from a half-written list', async () => {
    mockRead = (target): Promise<string> | Promise<undefined> => {
      if (!target.endsWith('index.json')) return Promise.resolve(undefined);
      mockRead = undefined;
      return Promise.resolve('{"version": 1, "workspa');
    };
    await listCoworkWorkspacesAsChatProjects();
    expect(ids()).toEqual(['alpha', 'beta', 'gamma']);
    await listCoworkWorkspacesAsChatProjects();
    expect(ids()).toEqual([
      'alpha',
      'beta',
      'gamma',
      DEFAULT_COWORK_WORKSPACE_ID,
    ]);
    expect(ids('index.json.bak')).toEqual(['alpha', 'beta', 'gamma']);
    seed(`${DEFAULT_COWORK_WORKSPACE_ID}/workspace.json`, '{"version":');
    __resetSidebarItemsStateForTests();
    const before = bytes('index.json');
    const listed = await listCoworkWorkspacesAsChatProjects();
    expect(listed.map(({ id }) => id)).toEqual(['alpha', 'beta', 'gamma']);
    expect(bytes(`${DEFAULT_COWORK_WORKSPACE_ID}/workspace.json`)).toBe(
      '{"version":',
    );
    expect(bytes('index.json')).toBe(before);
  });

  it('adds nothing while the storage handoff is broken', async () => {
    rmSync(getWorkspaceIndexFilePath());
    const cause = new W5DaemonHandoffError('backup_refused', 'missing-source');
    __setDesktopW5FileStoreForTests(createW5DegradedStore(cause));
    await expect(listCoworkWorkspacesAsChatProjects()).resolves.toEqual([]);
    await expect(
      provisionCoworkWorkspaceRecord({
        source: 'default_cowork_provision',
        workspaceId: DEFAULT_COWORK_WORKSPACE_ID,
      }),
    ).rejects.toMatchObject({ reason: 'index-unavailable', cause });
    expect(existsSync(getWorkspaceDir(DEFAULT_COWORK_WORKSPACE_ID))).toBe(
      false,
    );
  });

  it('refuses to save over a damaged list', async () => {
    seed('index.json', '{"version": 1, "work');
    await expect(writeAllSidebarItems([item('delta', 0)])).rejects.toThrow(
      /workspace index/i,
    );
    expect(bytes('index.json')).toBe('{"version": 1, "work');
  });

  it('keeps every project when saves overlap', async () => {
    const saved = (await readAllSidebarItems()).items;
    const save = (): Promise<unknown> =>
      writeAllSidebarItems(saved, { preserveUnmentionedWorkspaceIds: true });
    for (let round = 0; round < 10; round += 1) {
      await Promise.all([save(), listCoworkWorkspacesAsChatProjects(), save()]);
      expect(ids()).toEqual(expect.arrayContaining(['alpha', 'beta', 'gamma']));
    }
  });

  it('keeps what a newer version wrote', async () => {
    const future = { ...item('future', 3), type: 'notebook' };
    seed('index.json', {
      version: 1,
      futureTopLevel: true,
      workspaces: [
        ...indexed().map((entry) => ({ ...entry, futureField: 'kept' })),
        future,
      ],
    });
    await setWorkspaceActivitySectionOrder('beta', ['plans', 'summary']);
    expect(indexed()[1]).toMatchObject({
      activitySectionOrder: ['plans', 'summary'],
    });
    await writeAllSidebarItems(
      projects.map((project) => ({
        ...project,
        collapsed: true,
        pinned: project.id === 'alpha',
      })),
    );
    expect(JSON.parse(bytes('index.json') ?? '')).toHaveProperty(
      'futureTopLevel',
      true,
    );
    expect(indexed()[0]).toMatchObject({
      collapsed: true,
      pinned: true,
      futureField: 'kept',
    });
    expect(indexed()[1].pinned).not.toBe(true);
    expect(indexed()).toContainEqual(future);
  });

  it('leaves out a project it cannot read, refuses its chats and keeps its files', async () => {
    const externalPath = path.join(dataDir, 'external');
    mkdirSync(externalPath);
    await writeAllSidebarItems([
      { ...item('alpha', 0), externalPath },
      ...projects.slice(1),
    ]);
    seed('alpha/workspace.json', '{"externalPath":');
    __resetSidebarItemsStateForTests();
    const shown = await readAllSidebarItems();
    expect(shown.items.map(({ id }) => id)).toEqual(['beta', 'gamma']);
    expect(shown.warnings).toMatchObject([
      {
        code: 'workspace-load-failed',
        workspaceId: 'alpha',
        settingsUnreadable: true,
      },
    ]);
    const home = getWorkspaceHomeDir('alpha');
    mkdirSync(home, { recursive: true });
    const write = jest.fn();
    for (const attempt of [
      assertCoworkWorkspaceRootPresent('alpha'),
      assertCoworkChatRootPresent('alpha', 'entry-1'),
      assertCoworkChatRootPresent(STANDALONE_CHAT_PROJECT_ID, 'alpha'),
      withWorkspaceDirectoryWrite(path.join(home, 'nested'), write),
    ])
      await expect(attempt).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
    expect(write).not.toHaveBeenCalled();
    await setWorkspaceActivitySectionOrder('beta', ['plans', 'summary']);
    expect(ids()).toEqual(['alpha', 'beta', 'gamma']);
    expect(bytes('alpha/workspace.json')).toBe('{"externalPath":');
    expect([...readdirSync(home), ...readdirSync(externalPath)]).toEqual([]);
  });

  it('shows projects and groups while another change is still saving', async () => {
    const group = {
      id: 'grp-00000000-0000-4000-8000-000000000001',
      name: 'Focus',
      color: 'blue',
      collapsed: false,
      memberIds: ['entry-1', 'deleted-entry'],
    };
    seed(getWorkspaceWorkEntriesFilePath('alpha'), {
      version: 1,
      entries: [{ id: 'entry-1', createdAt }],
    });
    seed(getSidebarItemGroupsFilePath('alpha'), {
      version: 1,
      groups: [group],
    });
    await listCoworkWorkspacesAsChatProjects();
    const before = bytes(getSidebarItemGroupsFilePath('alpha'));
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const saving = serializeChatProjectOperation((): Promise<void> => {
      entered.resolve();
      return release.promise;
    });
    try {
      await entered.promise;
      expect(await ipc(IPC_CHANNELS.chatProjectList, window)).toMatchObject({
        projects: [
          { id: DEFAULT_COWORK_WORKSPACE_ID },
          ...projects.map(({ id }) => ({ id })),
        ],
      });
      await expect(
        sidebarItemGroupsService.list({ workspaceLocalId: 'alpha' }),
      ).resolves.toMatchObject([{ id: group.id, memberIds: ['entry-1'] }]);
      const advisor = mainAdvisorChatReadHost({
        chatId: 'advisor-test',
        readUiState: (): Promise<null> => Promise.resolve(null),
      });
      expect(await advisor.listChatProjects()).toMatchObject([
        { id: DEFAULT_COWORK_WORKSPACE_ID },
        ...projects.map(({ id }): object => ({ id })),
      ]);
      const scope = { workspaceLocalId: 'alpha' };
      expect(await sidebarItemGroupsService.describe(scope)).toMatchObject([
        { memberIds: ['entry-1'] },
      ]);
      expect(
        await sidebarItemGroupsService.listItems({ scope, groupId: group.id }),
      ).toMatchObject({
        items: [{ id: 'entry-1' }],
      });
      expect(bytes(getSidebarItemGroupsFilePath('alpha'))).toBe(before);
    } finally {
      release.resolve();
      await saving;
    }
  });
});

describe('finding a task by its project and task IDs', () => {
  const taskId = '11111111-1111-4111-8111-111111111111';
  const long = 'n'.repeat(513);
  const repo = (id: string): Record<'id' | 'name' | 'repoPath', string> => ({
    id,
    name: id,
    repoPath: `/${id}`,
  });
  const [web, api] = [repo('web'), repo('api')];
  const cowork = { version: 1, type: 'cowork' };
  const list = (...worktrees: object[]): object => ({ version: 2, worktrees });
  const otter = (change: object = {}): object =>
    list({
      uuid: taskId,
      displayName: 'otter',
      storageKey: 'otter',
      branchName: 'otter',
      createdAt,
      includedRepoIds: ['web'],
      ...change,
    });
  const tasks = (...names: string[]): object => ({
    version: 1,
    entries: names.map((id) => ({ id, createdAt })),
  });
  interface Saved {
    readonly types?: readonly string[];
    readonly project?: object;
    readonly worktrees?: object;
    readonly entries?: object;
  }
  const mixed = (
    worktrees?: object,
    entries?: object,
    repos: unknown = [web, api],
  ): Saved => ({
    project: { version: 2, type: 'cowork', repos },
    worktrees,
    entries,
  });
  function save(saved: Saved): void {
    const { types = ['cowork'], project = cowork, worktrees, entries } = saved;
    seed('index.json', {
      version: 1,
      workspaces: types.map((type) => ({ ...item('alpha', 0), type })),
    });
    seed('alpha/workspace.json', project);
    if (worktrees) seed('alpha/worktrees.json', worktrees);
    if (entries) seed('alpha/work-entries.json', entries);
  }
  function brief(found: ProjectTaskAnswer): string {
    if (found.answer === 'unavailable') return found.reason;
    if (found.answer === 'missing')
      return ['missing', ...found.listsNotFound].join(' ');
    if (found.answer === 'ambiguous') return 'two owners';
    const { task, revisions } = found;
    const phase = found.answer === 'pending' ? found.phase : 'found';
    const ready = task.ready ? 'ready' : 'not ready';
    if (task.kind === 'home')
      return `${phase} home ${revisions.workEntries ? 'and' : 'without'} tasks`;
    return task.kind === 'worktree'
      ? `${phase} ${ready} ${task.taskId} of ${task.repositoryIds?.join(' ') ?? 'unnamed'}`
      : `${phase} ${ready} shared ${task.taskId}`;
  }
  const home = 'found home and tasks';
  const notes = 'found ready shared notes';
  const checkout = (repos?: unknown): string =>
    `found ready ${taskId} of ${Array.isArray(repos) ? repos.join(' ') : 'unnamed'}`;
  async function expectAnswers(
    saved: Saved,
    answers: Readonly<Record<string, string>>,
    mixedProjects?: boolean,
  ): Promise<void> {
    save(saved);
    const find = createProjectTaskLookup({ dataRoot: dataDir, mixedProjects });
    const found = await Promise.all(
      Object.keys(answers).map(async (id) => [
        id,
        brief(await find({ projectId: 'alpha', taskId: id })),
      ]),
    );
    expect(Object.fromEntries(found)).toEqual(answers);
  }

  const newerList = { version: 3, worktrees: [] };
  const badList = otter({ uuid: 'damaged' });
  const unreadable = 'project_unreadable';
  const noList = 'worktrees_unreadable';
  const noTasks = 'work_entries_unreadable';
  const twice = 'two owners';

  const none = (reason: string): Record<string, string> => ({
    notes: reason,
    home: reason,
    gone: reason,
  });
  it.each<[string, object | undefined, Record<string, string>]>([
    ['no', undefined, none('worktrees_missing')],
    ['a newer', newerList, none(noList)],
    ['a damaged', badList, none(noList)],
    ['a clashing', otter({ storageKey: 'notes' }), { notes: twice, home }],
  ])(
    'beside %s worktree list, finds the tasks of a Cowork project but guesses none of a mixed one',
    async (_list, worktrees, ofMixed) => {
      const saved = { worktrees, entries: tasks('notes') };
      const ofCowork = { home, notes, gone: 'missing' };
      await expectAnswers(saved, ofCowork);
      await expectAnswers(saved, ofCowork, true);
      await expectAnswers(mixed(worktrees, tasks('notes')), ofMixed, true);
    },
  );

  it.each<[string, Saved, Record<string, string>]>([
    [
      'no task but home in a damaged task list',
      { entries: { version: 1, entries: 'damaged' } },
      { home, notes: noTasks },
    ],
    [
      'no shared task with an ID too long for the service',
      { entries: tasks('notes', long) },
      { [long]: noTasks },
    ],
    [
      'no built-in home in a Code project',
      {
        types: ['multi-repo'],
        project: { version: 1 },
        worktrees: otter({ storageKey: 'home' }),
      },
      { [taskId]: checkout(), home: checkout() },
    ],
    [
      'nothing in a project without its type',
      { project: { version: 1 } },
      { home: unreadable },
    ],
    [
      'nothing in a project listed with another type',
      { types: ['multi-repo'] },
      { home: unreadable },
    ],
    [
      'nothing in a project listed with two types',
      { types: ['cowork', 'multi-repo'] },
      { home: unreadable },
    ],
    [
      'nothing in a project with both kinds of task until those ship',
      mixed(otter(), tasks('notes')),
      { notes: unreadable, home: unreadable, [taskId]: unreadable },
    ],
  ])('finds %s', (_what, saved, answers) => expectAnswers(saved, answers));

  it.each<[string, Saved, Record<string, string>]>([
    [
      'by either ID',
      mixed(otter(), tasks('notes')),
      {
        home,
        notes,
        [taskId]: checkout(['web']),
        otter: checkout(['web']),
        gone: 'missing',
      },
    ],
    [
      'without a task list',
      mixed(otter()),
      { home: 'found home without tasks', gone: 'missing work_entries' },
    ],
    [
      'when a shared task has the ID of a worktree',
      mixed(otter(), tasks('notes', taskId)),
      { [taskId]: twice, otter: twice },
    ],
    [
      'when a worktree has the key of home',
      mixed(otter({ storageKey: 'home' })),
      { [taskId]: twice, home: twice },
    ],
    [
      'when a shared task has the ID of home',
      mixed(list(), tasks('home')),
      { home: twice },
    ],
    [
      'when a damaged task list could hold a second home',
      mixed(list(), { version: 1, entries: [{ id: 'home', createdAt }, null] }),
      { home: noTasks },
    ],
    [
      'while it is split off',
      mixed(otter({ splitRecoveryRequired: true, setupPhase: 'git-pending' })),
      { [taskId]: `creating not ready ${taskId} of web` },
    ],
    [
      'after its split was interrupted',
      mixed(
        otter({
          splitRecoveryRequired: true,
          healthIssue: { status: 'broken' },
        }),
      ),
      { [taskId]: `needs_repair not ready ${taskId} of web` },
    ],
    [
      'when its name is too long for the service',
      mixed(otter({ displayName: long })),
      { [taskId]: noList },
    ],
    [
      'when its name is too long and it is not ready',
      mixed(otter({ displayName: long, setupPhase: 'git-pending' })),
      { [taskId]: noList },
    ],
    [
      'when its key is too long for the service',
      mixed(otter({ storageKey: long })),
      { [taskId]: noList },
    ],
  ])(
    'finds a task beside the other kind only when its one owner is certain: %s',
    (_when, saved, answers) => expectAnswers(saved, answers, true),
  );

  it.each<[string, object, unknown]>([
    ['one repository', { type: 'single-repo' }, undefined],
    ['no list of its own', { repos: [web, api] }, undefined],
    ['a list that leaves one out', { repos: [web, api] }, ['web']],
    ['a list with a removed one', { repos: [web] }, ['web', 'api']],
    ['a damaged list', { repos: [web, api] }, 'damaged'],
    ['a damaged one', { repos: [web, { id: 'api' }] }, ['web', 'api']],
    [
      'a hidden one',
      { repos: [web, api], suppressedRepoIds: ['api'] },
      undefined,
    ],
  ])(
    'finds a Code worktree without saying which repositories it has: %s',
    (_name, change, includedRepoIds) => {
      const project = { version: 1, type: 'multi-repo', ...change };
      const worktrees = otter({ includedRepoIds });
      return expectAnswers(
        { types: [project.type], project, worktrees },
        { [taskId]: checkout() },
      );
    },
  );

  it.each<[string, boolean, unknown, unknown]>([
    ['its whole list', true, [web, api], ['web', 'api']],
    ['damage outside its list', true, [web, { id: 'api' }], ['web']],
    ['one listed twice', true, [web, api, api], ['web', 'api']],
    ['no list', false, [web, api], undefined],
    ['an empty list', false, [web, api], []],
    ['a list that is not a list', false, [web, api], 'web'],
    ['one named twice', false, [web, api], ['web', 'web']],
    ['one the project lacks', false, [web], ['web', 'api']],
    ['a project without a list', false, { web }, ['web']],
    ['one without a name', false, [{ ...web, name: undefined }], ['web']],
    ['one without a path', false, [{ ...web, repoPath: undefined }], ['web']],
    ['an ID that is a number', false, [web, { ...api, id: 7 }], ['web', 7]],
    ['an empty ID', false, [web, repo('')], ['web', '']],
    ['an over-long ID', false, [web, repo(long)], ['web', long]],
  ])(
    'names the repositories of a Cowork worktree only when its list is sound: %s (%s)',
    (_name, sound, repos, includedRepoIds) =>
      expectAnswers(
        mixed(otter({ includedRepoIds }), undefined, repos),
        {
          [taskId]: sound ? checkout(includedRepoIds) : 'repositories_unknown',
        },
        true,
      ),
  );

  it('refuses to run a task while it or its project is being removed', async () => {
    save(mixed(otter(), tasks('notes', 'drafts')));
    const mayRun = createTaskRunCheck({
      dataRoot: dataDir,
      mixedProjects: true,
      isRetiringSharedTask: ({ worktreeId }) =>
        Promise.resolve(worktreeId === 'drafts'),
    });
    const answers = async (): Promise<string[]> => {
      const results = await Promise.all(
        [taskId, 'notes', 'drafts', 'home'].map((id) =>
          mayRun({ projectId: 'alpha', taskId: id }),
        ),
      );
      return results.map(({ answer }) => answer);
    };
    const removes = (worktreeId: string | undefined, value: unknown): void =>
      seed(
        path.join(
          dataDir,
          'w5/destructive-lifecycles',
          lifecycleJournalSlotName('alpha', worktreeId),
        ),
        value,
      );
    const removal = {
      version: 1,
      operationId: taskId,
      operation: 'worktree-delete',
      workspaceId: 'alpha',
      worktreeId: taskId,
      directoryIdentity: null,
      state: 'active',
      steps: [],
    };
    const others = ['found', 'being_removed', 'found'];
    expect(await answers()).toEqual(['found', ...others]);
    for (const [record, answer] of [
      [removal, 'being_removed'],
      ['damaged', 'unavailable'],
      [{ ...removal, worktreeId: 'other' }, 'unavailable'],
    ] as const) {
      removes(taskId, record);
      expect(await answers()).toEqual([answer, ...others]);
    }
    removes(undefined, {
      ...removal,
      operation: 'workspace-delete',
      worktreeId: undefined,
    });
    expect(await answers()).toEqual(Array(4).fill('being_removed'));
    seed('Alpha/workspace.json', cowork);
    expect(await mayRun({ projectId: 'Alpha', taskId: 'home' })).toEqual({
      answer: 'unavailable',
      reason: 'project_missing',
    });
  });
});

describe('personal projects offered for an organization', () => {
  async function offered(
    signal = AbortSignal.timeout(2_500),
  ): Promise<unknown> {
    const { definitions, handlers } = createDaemonPersonalUpgradeListModule({
      dataRoot: dataDir,
      os: hostPlatformOperatingSystem(),
    });
    return createCanopyDispatcher({
      profile: 'core+worker',
      definitions,
      handlers,
    }).query(
      'core.workspace.personalUpgrade.list',
      {},
      {
        signal,
        caller: { ...window, grants: ['core.workspace.read'] },
      },
    );
  }
  const shown = { color: '#123456', collapsed: false };
  const repository = {
    ...shown,
    type: 'single-repo' as const,
    worktrees: [],
  };
  const temporary = {
    ...shown,
    type: 'multi-repo' as const,
    worktrees: [],
    repos: [],
    temporary: true,
  };

  it('lists them under the usual deadline when no signal is given', async () => {
    await writeAllSidebarItems([
      { ...repository, id: 'mine', name: 'Mine', order: 0, repoPath: '/mine' },
    ]);
    await expect(
      withPersonalProjectPreviewDeadline(offered, undefined),
    ).resolves.toEqual({
      projects: [{ workspaceId: 'mine', name: 'Mine', kind: 'single-repo' }],
    });
  });

  it('leaves out organization projects and does not wait for a busy or damaged one', async () => {
    await writeAllSidebarItems([
      ...projects,
      { ...repository, id: 'mine', name: 'Mine', order: 3, repoPath: '/mine' },
      { ...repository, id: 'team', name: 'Team', order: 4, repoPath: '/team' },
      { ...temporary, id: 'saved', name: 'Saved', order: 5, alwaysShow: false },
    ]);
    seed(getArchivedContainerManifestPath('saved', 'old'), {
      version: 1,
      id: 'old',
      projectId: 'saved',
      kind: 'worktree',
      name: 'Old',
      createdAt,
      archivedAt: createdAt,
      retentionDays: 7,
      expiresAt: null,
      chatCount: 0,
      archivedChatCount: 0,
      executionCount: 0,
      workspaceType: 'multi-repo',
      originalWorktree: { id: 'old', branchName: 'old', createdAt },
    });
    seed('saved/worktrees.json', '{"version":1,"worktrees":[');
    await updateWorkspaceOwnership('team', () => ({ owner }));
    const release = Promise.withResolvers<void>();
    const busy = withW5RepositoryLock(
      { kind: 'list', path: getWorkspaceWorktreesFilePath('team') },
      () => release.promise,
    );
    try {
      await expect(offered()).resolves.toEqual({
        projects: [
          { workspaceId: 'mine', name: 'Mine', kind: 'single-repo' },
          { workspaceId: 'saved', name: 'Saved', kind: 'multi-repo' },
        ],
      });
    } finally {
      release.resolve();
      await busy;
    }
  });

  it('keeps a temporary project until its last worktree is really removed', async () => {
    const commitLog = useCommitLog();
    const worktree = {
      uuid: '44444444-4444-4444-8444-444444444444',
      displayName: 'pending',
      branchName: 'pending',
      createdAt,
    };
    await writeAllSidebarItems([
      { ...temporary, id: 'temp', name: 'T', order: 0, worktrees: [worktree] },
    ]);
    const remove = (): Promise<unknown> =>
      withW5Commit({ operation: 'w5.worktree_list.write' }, () =>
        removeWorkspaceWorktrees('temp', () => true),
      );
    jest
      .spyOn(commitLog, 'commit')
      .mockRejectedValueOnce(new Error('List write refused'));
    await expect(remove()).rejects.toThrow('List write refused');
    expect(isWorkspaceWorktreeRecentlyRemoved('temp', worktree.uuid)).toBe(
      false,
    );
    await expect(offered()).resolves.toMatchObject({
      projects: [{ workspaceId: 'temp' }],
    });
    await expect(remove()).resolves.toHaveLength(1);
    expect(isWorkspaceWorktreeRecentlyRemoved('temp', worktree.uuid)).toBe(
      true,
    );
    await expect(offered()).resolves.toEqual({ projects: [] });
  });
});

describe('removing a project that was only half made', () => {
  const sites = ['discard', 'split', 'composition'] as const;
  type Site = (typeof sites)[number];
  const row = { id: 'entry', createdAt, branchName: 'topic' };
  const split = (
    worktreeIds: string[] = [],
    rollback = false,
  ): Promise<unknown> =>
    removeSplitCreatedWorkspace({
      source: 'temporary_split',
      workspaceId: 'a',
      worktreeIds,
      containsRollbackData: () => Promise.resolve(rollback),
    });
  const cleanup: Record<Site, () => Promise<unknown>> = {
    discard: () =>
      discardCoworkWorkspaceRecord({
        source: 'org_cowork_discard',
        workspaceId: 'a',
        projectId: owner.projectId,
      }),
    split,
    composition: () =>
      cleanupCompositionDestination({
        source: 'workspace_combine',
        workspaceId: 'a',
      }),
  };
  function index(...listed: string[]): void {
    seed('index.json', {
      version: 1,
      future: { retained: true },
      workspaces: listed.map(item),
    });
  }
  function staged(manifest: object = {}): void {
    seed('a/workspace.json', {
      version: 1,
      type: 'cowork',
      repos: [],
      owner,
      ...manifest,
    });
  }
  function prepare(site: Site): W5CommitLogHost {
    index(...(site === 'discard' ? [] : ['a']), 'other');
    staged();
    seed('a/worktrees.json', { version: 1, worktrees: [] });
    seed('other/workspace.json', 'other manifest');
    seed('other/worktrees.json', 'other list');
    return useCommitLog();
  }
  const present = (): boolean[] =>
    ['a/workspace.json', 'a/worktrees.json'].map(
      (file) => bytes(file) !== null,
    );
  async function overwrite(
    commitLog: W5CommitLogHost,
    workspaceId: string,
    previousRaw: string | null,
  ): Promise<unknown> {
    return withStorageAdmission([WORKSPACE_MANIFEST_STORAGE], () =>
      createW5CommitLogFileStore(() => commitLog).replace(
        path.join(root, workspaceId, 'workspace.json'),
        '{"peer":"kept"}',
        WORKSPACE_MANIFEST_STORAGE,
        {
          operation: 'test.peer',
          advance: [{ kind: 'workspace', workspaceId }],
          previousRaw,
        },
      ),
    );
  }

  const listResource = { kind: 'worktrees', workspaceId: 'a' } as const;
  const entryResource = {
    kind: 'worktree',
    workspaceId: 'a',
    worktreeId: deriveWorktreeUuid('a', 'entry', createdAt),
  } as const;

  it.each(sites)(
    '%s takes it away for good and leaves the others alone',
    async (site) => {
      const commitLog = prepare(site);
      if (site !== 'split')
        seed('a/worktrees.json', { version: 1, worktrees: [row] });
      seed('a/child', 'x');
      const manifest = bytes('a/workspace.json');
      const peer = createW5CommitLogFileStore(() => commitLog);
      const resources = [
        { kind: 'workspace', workspaceId: 'a' },
        ...(site === 'split'
          ? []
          : [{ kind: 'worktrees', workspaceId: 'a' } as const]),
      ] as const;
      const seen = await peer.readRevisions([...resources]);
      expect(seen).toHaveLength(resources.length);
      const before = await commitLog.revision(listResource);
      await cleanup[site]();
      if (site !== 'split') {
        expect(await commitLog.revision(listResource)).toBe(before + 1);
        expect(await commitLog.revision(entryResource)).toBe(1);
      }
      expect(existsSync(path.join(root, 'a'))).toBe(false);
      await expect(overwrite(commitLog, 'a', manifest)).rejects.toBeInstanceOf(
        W5FileWriteRefusedError,
      );
      for (const expected of seen)
        await expect(
          peer.withCommit(
            { operation: 'test.stale', expectedRevisions: [expected] },
            async () => {},
          ),
        ).rejects.toBeInstanceOf(W5RevisionConflictError);
      expect(present()).toEqual([false, false]);
      expect(bytes('other/workspace.json')).toBe('other manifest');
      expect(bytes('other/worktrees.json')).toBe('other list');
      expect(bytes('index.json')).toContain('retained');
      expect(ids()).toEqual(['other']);
      expect((await commitLog.recoveryReport()).recoveryRequired).toEqual([]);
    },
  );

  it.each<[Site, string, string | null]>([
    ['discard', 'a/worktrees.json', '{broken'],
    ['composition', 'a/worktrees.json', '{broken'],
    ['composition', 'a/workspace.json', '{broken'],
    ['split', 'a/workspace.json', '{broken'],
    ['composition', 'index.json', '{broken'],
    ['discard', 'index.json', null],
  ])('%s still works when %s holds %s', async (site, file, contents) => {
    const commitLog = prepare(site);
    if (contents === null) rmSync(path.join(root, file));
    else seed(file, contents);
    await cleanup[site]();
    expect(present()).toEqual([false, false]);
    if (file !== 'index.json') {
      expect(await commitLog.revision(listResource)).toBe(
        file === 'a/worktrees.json' ? 1 : 0,
      );
      expect(await commitLog.revision(entryResource)).toBe(0);
    }
    if (file === 'index.json') expect(bytes(file)).toBe(contents);
    expect(bytes('other/workspace.json')).toBe('other manifest');
  });

  it.each(
    sites.flatMap((site) =>
      (['busy file', 'refused save', 'busy folder', 'new owner'] as const).map(
        (trouble) => [site, trouble] as const,
      ),
    ),
  )('%s stays consistent after a %s', async (site, trouble) => {
    const commitLog = prepare(site);
    seed('a/child', 'keep');
    const before = [bytes('a/workspace.json'), bytes('a/worktrees.json')];
    const failure = new Error(trouble);
    const { rm, rmdir } = mockedFs;
    const removeDirectory = jest.spyOn(mockedFs, 'rmdir');
    const commit = commitLog.commit.bind(commitLog);
    if (trouble === 'busy file')
      jest
        .spyOn(mockedFs, 'rm')
        .mockImplementation((target, options) =>
          target === path.join(root, 'a/child')
            ? Promise.reject(failure)
            : rm(target, options),
        );
    if (trouble === 'refused save')
      jest
        .spyOn(commitLog, 'commit')
        .mockImplementation((request) =>
          request.files.some((file) => file.contents === null)
            ? Promise.reject(failure)
            : commit(request),
        );
    if (trouble === 'busy folder')
      jest.spyOn(mockedFs, 'rmdir').mockRejectedValueOnce(failure);
    if (trouble === 'new owner')
      jest
        .spyOn(mockedFs, 'rmdir')
        .mockImplementationOnce(async (target, options) => {
          await overwrite(commitLog, 'a', null);
          return rmdir(target, options);
        });
    const outcome = await cleanup[site]().then(
      () => 'done',
      (error: unknown) => error,
    );
    expect(outcome).toBe(
      trouble === 'new owner' || site === 'composition' ? 'done' : failure,
    );
    if (trouble === 'refused save')
      expect(removeDirectory).not.toHaveBeenCalled();
    const kept = trouble === 'busy file' || trouble === 'refused save';
    expect([bytes('a/workspace.json'), bytes('a/worktrees.json')]).toEqual(
      kept
        ? before
        : [trouble === 'new owner' ? '{"peer":"kept"}' : null, null],
    );
    if (trouble === 'busy file') expect(bytes('a/child')).toBe('keep');
    expect(ids()).toEqual(
      kept && site === 'split' ? ['a', 'other'] : ['other'],
    );
    expect((await commitLog.recoveryReport()).recoveryRequired).toEqual([]);
  });

  it.each([null, new Error('persisted data busy')])(
    'a refused split leaves its folders usable, and one whose data is busy is still unlisted (%s)',
    async (busy): Promise<void> => {
      const commitLog = prepare('split');
      const refused = new W5CommitRefusedError(
        'unapplied-change',
        'A file this change writes has a committed change not yet applied.',
      );
      for (const error of [
        refused,
        new W5ProcessFileLockTimeoutError('worktrees.json'),
      ]) {
        jest.spyOn(commitLog, 'commit').mockRejectedValueOnce(error);
        await expect(split(['entry'])).rejects.toBe(error);
        expect(present()).toEqual([true, true]);
        expect(ids()).toEqual(['a', 'other']);
        expect(
          directoryEffectsAdmitted(
            captureDirectoryEffects(path.join(root, 'a/worktree-data/entry')),
          ),
        ).toBe(true);
      }
      jest.mocked(scheduleDesktopStructureChanged).mockClear();
      jest
        .spyOn(worktreeDataCleanup, 'removePersistedWorktreeDataDirectory')
        .mockRejectedValueOnce(busy);
      await expect(
        split([deriveWorktreeUuid('a', 'entry', createdAt)]),
      ).rejects.toBe(busy);
      expect(present()).toEqual([false, false]);
      expect(ids()).toEqual(['other']);
      expect(scheduleDesktopStructureChanged).toHaveBeenCalled();
    },
  );

  it.each<[string, unknown, boolean, boolean]>([
    ['has worktrees', { version: 1, worktrees: [row] }, false, false],
    ['has data to roll back', { version: 1, worktrees: [] }, true, false],
    ['has no worktree list', null, false, true],
    ['has a damaged worktree list', '{broken', false, true],
    [
      'has a worktree from a newer version',
      { version: 1, worktrees: [{ id: 'future', futureVersion: 2 }] },
      false,
      true,
    ],
  ])(
    'split keeps a project that %s',
    async (_name, list, rollback, unreadable): Promise<void> => {
      prepare('split');
      if (list === null) rmSync(path.join(root, 'a/worktrees.json'));
      else seed('a/worktrees.json', list);
      seed('a/child', 'untouched');
      const read = (): unknown =>
        ['a/workspace.json', 'a/worktrees.json', 'a/child', 'index.json'].map(
          bytes,
        );
      const before = read();
      const cleanupSplit = split([], rollback);
      if (unreadable)
        await expect(cleanupSplit).rejects.toMatchObject({
          reason: 'worktrees-unavailable',
        });
      else await expect(cleanupSplit).resolves.toBe(false);
      expect(read()).toEqual(before);
    },
  );

  it('discard keeps attached folders, listed projects and projects of others', async () => {
    prepare('discard');
    const attached = path.join(dataDir, 'attached');
    seed(path.join(attached, 'sentinel'), 'user data');
    staged({ externalPath: attached });
    index('a', 'other');
    await cleanup.discard();
    expect(present()).toEqual([true, true]);
    index('other');
    staged({
      owner: { ...owner, projectId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    });
    await cleanup.discard();
    expect(present()).toEqual([true, true]);
    staged({ externalPath: attached });
    await cleanup.discard();
    expect(existsSync(path.join(root, 'a'))).toBe(false);
    expect(bytes(path.join(attached, 'sentinel'))).toBe('user data');
  });

  it('leaves nothing behind when a temporary project cannot be made', async () => {
    const workspaces = ['a', 'b'].map((id, order) => ({
      id,
      name: id.toUpperCase(),
      type: 'single-repo',
      color: '#123456',
      collapsed: false,
      order,
    }));
    seed('index.json', { version: 1, workspaces });
    const repos = ['a', 'b'].map((id) => ({
      name: id.toUpperCase(),
      path: path.join(dataDir, 'repos', id),
    }));
    for (const [at, { path: repoPath }] of repos.entries()) {
      mkdirSync(repoPath, { recursive: true });
      const id = workspaces[at].id;
      seed(`${id}/workspace.json`, {
        version: 1,
        type: 'single-repo',
        repoPath,
        repos: [],
      });
      seed(`${id}/worktrees.json`, { version: 1, worktrees: [] });
    }
    jest.spyOn(git, 'getRemoteUrl').mockResolvedValue(null);
    const commitLog = useCommitLog();
    const commit = commitLog.commit.bind(commitLog);
    const { writeFile } = mockedFs;
    const target = path.join(root, 'a-b/workspace.json');
    for (const make of [
      (): Promise<unknown> => createOrReuseTemporaryWorkspaceFromRepos(repos),
      (): Promise<unknown> =>
        createOrReuseTemporaryWorkspaceFromWorkspaces(['b', 'a']),
    ])
      for (const [file, committed] of [
        [target, false],
        [target, true],
        ['CLAUDE.md', false],
        [path.join(root, 'index.json'), false],
        [path.join(root, 'index.json'), true],
      ] as const) {
        let manifest: string | null = null;
        let failed = false;
        const commits = jest
          .spyOn(commitLog, 'commit')
          .mockImplementation(async (request) => {
            const fails =
              !failed &&
              request.files.some(
                (entry) => entry.path === file && entry.contents !== null,
              );
            failed ||= fails;
            if (fails && !committed) throw new Error('unavailable');
            const result = await commit(request);
            manifest ??= bytes('a-b/workspace.json');
            if (fails) throw new Error('unavailable');
            return result;
          });
        const writes = jest
          .spyOn(mockedFs, 'writeFile')
          .mockImplementation((...args) =>
            file === 'CLAUDE.md' &&
            typeof args[0] === 'string' &&
            args[0].endsWith(file)
              ? Promise.reject(new Error('unavailable'))
              : writeFile(...args),
          );
        await expect(make()).rejects.toThrow('unavailable');
        writes.mockRestore();
        commits.mockRestore();
        expect(existsSync(path.join(root, 'a-b'))).toBe(false);
        expect(ids()).toEqual(['a', 'b']);
        if (manifest !== null)
          await expect(
            overwrite(commitLog, 'a-b', manifest),
          ).rejects.toBeInstanceOf(W5FileWriteRefusedError);
        expect((await commitLog.recoveryReport()).recoveryRequired).toEqual([]);
      }
    for (const id of ['a', 'b'])
      expect(bytes(`${id}/workspace.json`)).toContain('single-repo');
  });
});

const window: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};
const phone = remoteBridgeCaller(
  { controllerDeviceId: 'phone', bridgeId: 7 },
  [],
);
const agent = {
  ...window,
  principalId: 'agent:1',
  clientInstanceId: 'agent:1',
};
const parsed = (file: string): Record<string, unknown> =>
  z.record(z.string(), z.unknown()).parse(JSON.parse(bytes(file) ?? ''));
function changeSettings(id: string, change: object): void {
  const file = `${id}/workspace.json`;
  seed(file, { ...parsed(file), ...change });
  __resetSidebarItemsStateForTests();
}
const attach = (id: string, ...repoPaths: string[]): void =>
  changeSettings(id, {
    repos: repoPaths.map((repoPath) => ({
      id: path.basename(repoPath),
      name: path.basename(repoPath),
      repoPath,
    })),
  });

describe('folders of people on this computer', () => {
  let outside: string;
  beforeEach(() => {
    outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'folders-')));
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockImplementation(() => {
        throw new Error('The background service is not part of this test');
      });
  });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));

  function folder(...names: string[]): string {
    const made = path.join(outside, ...names);
    mkdirSync(made, { recursive: true });
    return made;
  }
  async function repo(...names: string[]): Promise<string> {
    const made = folder(...names);
    await git.initGitRepo(made);
    return made;
  }
  function link(name: string, target = path.join(outside, name)): string {
    const made = path.join(outside, name);
    symlinkSync(target, made);
    return made;
  }

  const catalogOf = (
    name: string,
  ): ReturnType<OrgProjectMaterializationDeps['catalog']['list']> => {
    const { organizationId, projectId } = owner;
    return Promise.resolve({
      context: organizationId,
      revision: 'r1',
      fetchedAt: createdAt,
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
    });
  };

  async function setUpTeamProject(
    destination: string,
    name = 'site',
    setups: 'fresh' | 'kept' = 'fresh',
  ): Promise<{ placed: unknown[]; code: unknown; message: unknown }> {
    if (setups === 'fresh')
      rmSync(getOrgProjectSetupsDir(), { recursive: true, force: true });
    const { organizationId, projectId, instanceId } = owner;
    const deps = createProductionDeps();
    const placed: unknown[] = [];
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
        list: () => catalogOf(name),
      },
      cloud: {
        ...deps.cloud,
        claim: () =>
          Promise.resolve({
            instanceId,
            operationId: '44444444-4444-4444-8444-444444444444',
            fencingGeneration: 1,
            state: 'CLAIMED',
          }),
        detach: () => Promise.resolve(),
      },
      git: {
        ...deps.git,
        clone: (_url, staging) => {
          const setups = getOrgProjectSetupsDir();
          for (const file of readdirSync(setups)) {
            const { stagingPath, finalPath } = parsed(path.join(setups, file));
            if (stagingPath === staging) placed.push(finalPath);
          }
          return Promise.reject(new Error('Not part of this test'));
        },
      },
    });
    const failed = Promise.withResolvers<{ code: unknown; message: unknown }>();
    materialization.subscribe(({ state, errorCode, message }) => {
      if (state === 'failed') failed.resolve({ code: errorCode, message });
    });
    await materialization.startSetup(projectId, destination);
    return { placed, ...(await failed.promise) };
  }

  it.each(['alpha', DEFAULT_COWORK_WORKSPACE_ID])(
    'a repository attached to the Cowork project %s counts as already added',
    async (id) => {
      await writeAllSidebarItems([
        ...projects,
        item(DEFAULT_COWORK_WORKSPACE_ID, 3),
      ]);
      const site = await repo('group', 'site');
      const listed = await repo('manifest');
      seed(path.join(listed, 'canopy.json'), { version: 1, repos: [] });
      folder('group', 'site', 'docs');
      attach(id, site, listed);
      const tracked = { reason: 'already-tracked' };
      for (const place of [site, link('link', site), listed])
        await expect(importWorkspaceFromRepoPath(place)).rejects.toMatchObject(
          tracked,
        );
      await expect(
        importWorkspaceFromRepoPath(path.join(outside, 'group')),
      ).rejects.toMatchObject({ reason: 'not-importable' });

      const gone = path.join(outside, 'cloned');
      const clone = jest
        .spyOn(repositoryCreation, 'cloneRepositoryThroughWorker')
        .mockImplementation(async ({ destination }) => {
          attach(id, gone);
          await git.initGitRepo(destination);
        });
      const url = 'https://example.invalid/acme/cloned.git';
      attach(id, gone);
      await expect(addWorkspaceFromRemote(url, outside)).rejects.toMatchObject(
        tracked,
      );
      expect(clone).not.toHaveBeenCalled();
      expect(existsSync(gone)).toBe(false);
      attach(id);
      await expect(addWorkspaceFromRemote(url, outside)).rejects.toMatchObject(
        tracked,
      );
      expect(clone).toHaveBeenCalledTimes(1);

      attach(id, path.relative(process.cwd(), listed));
      await expect(importWorkspaceFromRepoPath(listed)).resolves.toMatchObject({
        type: 'multi-repo',
      });
      attach(id, site.replace(/^[A-Za-z]:/, ''));
      const windows = jest
        .spyOn(hostPlatform, 'hostOperatingSystem')
        .mockReturnValue('win32');
      const onWindows = await readAttachedRepositories([item(id, 0)]);
      windows.mockRestore();
      expect(onWindows).toEqual([]);
      attach(id);
      await expect(importWorkspaceFromRepoPath(site)).resolves.toMatchObject({
        type: 'single-repo',
        repoPath: site,
      });
    },
  );

  it('an imported project reuses an attached repository', async () => {
    const url = 'https://example.invalid/acme/site.git';
    const site = await repo('site');
    const config = path.join(site, '.git/config');
    seed(config, `${bytes(config)}[remote "origin"]\n\turl = ${url}\n`);
    const source = await repo('source');
    seed(path.join(source, 'canopy.json'), {
      version: 1,
      repos: [{ id: 'site', name: 'site', url }],
    });
    attach('alpha', site);
    await expect(importWorkspaceFromRepoPath(source)).resolves.toMatchObject({
      type: 'multi-repo',
      repos: [{ id: 'site', repoPath: site }],
    });
    expect(ids()).toEqual(['alpha', 'beta', 'gamma', 'source']);
  });

  it.each(['personal', 'organization'])(
    'an attached repository of a %s project gets no chats of another app',
    async (ownership) => {
      const site = await repo('site');
      attach('alpha', site);
      if (ownership === 'organization')
        await updateWorkspaceOwnership('alpha', () => ({ owner }));
      const store = createExternalProjectLedgerStore({
        dataRoot: dataDir,
        platform: hostPlatformOperatingSystem(),
      });
      const step =
        createCoreExternalProjectLedgerModule(store).handlers.instructions[
          'core.workspace.externalProjectLedger.import'
        ];
      mockImportStep.mockImplementation((action) =>
        Promise.resolve(
          step?.(
            { action },
            {
              requestId: 'import',
              caller: {
                ...window,
                clientInstanceId: 'electron-main:external-project-ledger',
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
        scannedAt: createdAt,
        candidates: [
          {
            id: 'ext-1',
            providers: ['claude'],
            surfaces: ['claude-code'],
            displayName: 'site',
            rootPath: site,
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
      const stored = (): unknown => [
        readdirSync(getWorkspaceDir('alpha'), { recursive: true }).sort(),
        records(),
      ];
      const before = stored();
      const { scanId } = await discoverExternalProjects({});
      const { results } = await importExternalProjects({
        scanId,
        selections: [{ candidateId: 'ext-1', importChats: true }],
      });
      expect(results).toMatchObject([
        {
          status: 'skipped',
          chatsImported: 0,
          chatsSkipped: 2,
          message: `${statusReason}. Its chats can't be imported yet.`,
          retryable: false,
        },
      ]);
      expect(stored()).toEqual(before);
      expect((await store.read({})).ledger.imports).toEqual({});
    },
  );

  it('gives a repository project an ID that is not the older ID of a moved project', async () => {
    await writeCoworkMigrationMap({ shop: 'moved-shop' });
    try {
      const { workspace, created } =
        await findOrCreateSingleRepoWorkspaceForRepo(
          await repo('added'),
          'Shop',
        );
      expect(created).toBe(true);
      expect(workspace.id).toBe('shop-2');
      expect(ids()).toContain('shop-2');
    } finally {
      coworkMigrationMapTestExports.resetCache();
    }
  });

  it('gives a folder named "Standalone chat" an ID that no single chat uses', async () => {
    const added = await importWorkspaceFromRepoPath(folder('Standalone chat'));
    expect(added).toMatchObject({
      id: 'standalone-chat-2',
      type: 'cowork',
      name: 'Standalone chat',
    });
    expect(ids()).toContain('standalone-chat-2');
  });

  it('an attached repository stops neither its own Code project moving to a team nor, once gone, a team clone', async () => {
    const site = await repo('site');
    const nested = folder('site', 'nested');
    const other = await repo('other');
    expect((await setUpTeamProject(nested)).placed).toHaveLength(1);
    attach('alpha', site);
    expect(await setUpTeamProject(nested)).toMatchObject({
      placed: [],
      code: 'invalid-destination',
    });
    expect((await setUpTeamProject(outside)).placed).toHaveLength(1);

    attach('alpha');
    await importWorkspaceFromRepoPath(site);
    attach('alpha', site, nested, other);
    const canMove = (place: string): Promise<boolean> =>
      getOrgMemberFolderInspector().canPlace(place, {
        gitTopLevel: 'top-level',
      });
    expect(await canMove(site)).toBe(true);
    expect(await canMove(other)).toBe(false);
    changeSettings('beta', { externalPath: nested });
    expect(await canMove(site)).toBe(false);
  });

  const creationKey = 'a'.repeat(64);
  const unfinished = (kind: string, phase: string, made: string): string => {
    const journalId = '44444444-4444-4444-8444-444444444444';
    const attemptNonce = '66666666-6666-4666-8666-666666666666';
    const { organizationId, projectId, instanceId } = owner;
    const record = path.join(getOrgProjectSetupsDir(), `${journalId}.json`);
    seed(record, {
      version: kind === 'copy' ? 3 : 1,
      journalId,
      projectId,
      organizationId,
      instanceId,
      operationId: '55555555-5555-4555-8555-555555555555',
      idempotencyKey: createHash('sha256')
        .update(`account:device:${projectId}:${attemptNonce}`)
        .digest('hex'),
      attemptNonce,
      fencingGeneration: 1,
      localWorkspaceId: 'service',
      destinationRoot: outside,
      finalPath: made,
      stagingPath: path.join(outside, `.canopy-setup-${journalId}`),
      phase,
      updatedAt: createdAt,
      ...(kind === 'adoption' && { adoption: {} }),
      ...(kind === 'copy' && {
        copy: {
          creationKey,
          name: 'Service',
          repositories: [
            {
              relativePath: 'repos/r01-site',
              name: 'site',
              repository: null,
            },
          ],
        },
      }),
    });
    return record;
  };

  type Fault =
    | 'nothing fails'
    | 'a write fails'
    | 'the project list is empty'
    | 'the project index can not be read'
    | 'the settings can not be read'
    | 'nobody is signed in';
  it.each<[string, string, boolean, Fault, string | null]>([
    ['copy', 'claimed', false, 'nothing fails', null],
    ['copy', 'bound', false, 'nothing fails', null],
    ['copy', 'failed', false, 'nothing fails', null],
    ['copy', 'bound', true, 'nothing fails', null],
    ['adoption', 'bound', true, 'nothing fails', null],
    ['clone', 'promoted', false, 'a write fails', 'promoted'],
    ['adoption', 'bound', true, 'the project list is empty', 'bound'],
    ['copy', 'claimed', false, 'the project index can not be read', 'claimed'],
    ['copy', 'bound', true, 'the project index can not be read', 'bound'],
    ['copy', 'bound', true, 'the settings can not be read', 'bound'],
    ['copy', 'bound', true, 'nobody is signed in', 'completing'],
  ])(
    'the work of an unfinished team project setup is kept at the next start, and the setup waits for a later one when it must (%s, %s, in the list: %s, %s, waits in: %s)',
    async (kind, phase, isListed, fault, waitsIn) => {
      const made = folder('service');
      await git.initLocalRepo(made, 'service');
      const commit = await git.getHeadCommitSha(made);
      const change = path.join(made, 'open.txt');
      seed(change, 'in no commit');
      seed(path.join(made, '.git/canopy-fork-copy.json'), {
        version: 1,
        creationKey,
        containerId: 'container',
        revisionId: 'revision',
        repositories: [],
      });
      seed(getCanopyJsonPath(made), { version: 1, repos: [] });
      if (isListed) {
        const listed = {
          id: 'service',
          name: 'Service',
          color: '#123456',
          collapsed: false,
          order: projects.length,
          worktrees: [],
        };
        await writeAllSidebarItems([
          ...projects,
          kind === 'copy'
            ? { ...listed, type: 'multi-repo', repos: [], sourceRepoPath: made }
            : { ...listed, type: 'single-repo', repoPath: made },
        ]);
        await updateWorkspaceOwnership('service', () => ({ owner }));
      }
      const record = unfinished(kind, phase, made);
      const deps = createProductionDeps();
      const settings = getCanopyJsonPath(made);
      const readable = bytes(settings);
      const index = bytes('index.json') ?? '';
      const start = async (isBroken: boolean): Promise<unknown> => {
        const has = (name: Fault): boolean => isBroken && fault === name;
        seed(settings, has('the settings can not be read') ? '{' : readable);
        seed(
          'index.json',
          has('the project index can not be read')
            ? index.slice(0, index.lastIndexOf(']'))
            : index,
        );
        __resetSidebarItemsStateForTests();
        let setups = deps.paths.setupsDir();
        let isFinished = false;
        let isReleased = false;
        const list: OrgProjectMaterializationDeps['catalog']['list'] =
          async () => {
            const known = await catalogOf('service');
            return has('the project list is empty')
              ? { ...known, revision: '', projects: [] }
              : known;
          };
        const failure = await createOrgProjectMaterialization({
          ...deps,
          paths: { ...deps.paths, setupsDir: () => setups },
          access: () => {
            if (has('nobody is signed in'))
              return Promise.reject(
                new CanopyCloudConfigError('api-key-required', 'Signed out'),
              );
            if (has('a write fails')) setups = path.join(change, 'setups');
            return Promise.resolve({
              enabled: true,
              accountId: 'account',
              context: {
                kind: 'organization',
                organizationId: owner.organizationId,
              },
              capabilities: ['org-projects-v1'],
            });
          },
          resolveDeviceId: () => Promise.resolve('device'),
          activityRepair: {
            ...deps.activityRepair,
            sharingFor: () => Promise.resolve(null),
          },
          catalog: { list, refresh: list },
          cloud: {
            ...deps.cloud,
            complete: () => {
              isFinished = true;
              return Promise.resolve();
            },
            detach: () => {
              isReleased = true;
              return Promise.resolve();
            },
          },
          workspace: {
            ...deps.workspace,
            createBoundWorkspace: () => Promise.resolve(),
          },
        })
          .sweepInterruptedSetups()
          .then(() => null, String);
        return {
          commit: await git.getHeadCommitSha(made),
          change: bytes(change),
          isListed: bytes('index.json')?.includes('"service"'),
          isFinished,
          isReleased,
          recordedPhase: existsSync(record) ? parsed(record).phase : null,
          failure,
        };
      };
      const kept = { commit, change: 'in no commit', isListed, failure: null };
      const retired: unknown = expect.stringContaining('could not be retired');
      if (waitsIn !== null)
        expect(await start(true)).toEqual({
          ...kept,
          isFinished: false,
          isReleased: false,
          recordedPhase: waitsIn,
          failure:
            fault === 'the project index can not be read' ? retired : null,
        });
      const isFinished = isListed || kind === 'clone';
      expect(await start(false)).toEqual({
        ...kept,
        isFinished,
        isReleased: !isFinished && phase !== 'failed',
        recordedPhase: null,
      });
      expect(commit).not.toBeNull();
    },
  );

  it('an unfinished setup ends once, with a reason, when a person added its folder as their own project, and a new setup gets another folder', async () => {
    const made = folder('service');
    await git.initLocalRepo(made, 'service');
    const commit = await git.getHeadCommitSha(made);
    await writeAllSidebarItems([
      ...projects,
      {
        id: 'own',
        name: 'Own',
        type: 'single-repo',
        color: '#123456',
        collapsed: false,
        order: projects.length,
        worktrees: [],
        repoPath: made,
      },
    ]);
    const settings = bytes('own/workspace.json');
    unfinished('clone', 'bound', made);
    jest
      .spyOn(boundCreateRoute, 'createBoundWorkspaceOnDaemon')
      .mockRejectedValue(
        new CanopyOperationError({
          kind: 'already_exists',
          code: 'core.workspace.boundCreate.identityInUse',
          message: 'Existing workspace has a different organization binding',
          retry: { kind: 'never' },
        }),
      );
    expect(await setUpTeamProject(outside, 'service', 'kept')).toEqual({
      placed: [],
      code: 'project-already-bound',
      message: 'This folder is a project of its own now. Set up again.',
    });
    expect((await setUpTeamProject(outside, 'service', 'kept')).placed).toEqual(
      [path.join(outside, 'service-cccccc')],
    );
    expect(commit).not.toBeNull();
    expect(await git.getHeadCommitSha(made)).toBe(commit);
    expect(settings).not.toBeNull();
    expect(bytes('own/workspace.json')).toBe(settings);
    expect(ids()).toContain('own');
  });

  it.each<[string, string[], string]>([
    ['site', [], 'site'],
    ['.notes', [], '_notes'],
    ['.git', [], '_git'],
    ['.github', ['.github'], '_github'],
    ['.github', ['_github'], '_github-cccccc'],
  ])(
    'the team repository %s beside %j goes into the folder %s',
    async (name, present, expected) => {
      const kept = present.map((beside) => path.join(folder(beside), 'README'));
      for (const file of kept) seed(file, 'kept');
      const { placed } = await setUpTeamProject(outside, name);
      expect(placed).toEqual([path.join(outside, expected)]);
      expect(kept.map(bytes)).toEqual(kept.map(() => 'kept'));
    },
  );

  it('a team project goes into a folder of the home folder but never into the home folder itself', async () => {
    const home = folder('home');
    const homes = jest.spyOn(os, 'homedir').mockReturnValue(home);
    for (const place of [home, `${home}${path.sep}`, link('link', home)])
      expect(await setUpTeamProject(place)).toEqual({
        placed: [],
        code: 'invalid-destination',
        message:
          'Couldn\'t use your home folder for projects. Choose or create a folder in it, for example "code".',
      });
    expect(readdirSync(home)).toEqual([]);
    const work = folder('work');
    const accepted = async (place: string): Promise<void> =>
      expect((await setUpTeamProject(place)).placed).toEqual([
        path.join(place, 'site'),
      ]);
    await accepted(folder('home', 'code'));
    const { stat } = mockedFs;
    const inodes = jest
      .spyOn(mockedFs, 'stat')
      .mockImplementation((target, options) =>
        stat(target, options).then((stats) =>
          options?.bigint === true && (target === home || target === work)
            ? new Proxy(stats, {
                get: (from, key, receiver): unknown =>
                  key === 'ino' ? BigInt(0) : Reflect.get(from, key, receiver),
              })
            : stats,
        ),
      );
    await accepted(work);
    inodes.mockRestore();
    homes.mockReturnValue(path.join(outside, 'away'));
    await accepted(work);
  });

  it('adding a repository as another project keeps the settings of a Cowork project', async () => {
    const kept = {
      repos: [
        {
          id: 'site',
          name: 'site',
          repoPath: path.join(outside, 'site'),
          futureField: 'kept',
        },
      ],
      cowork: { createdAt, futureSetting: { kept: true } },
    };
    changeSettings('alpha', kept);
    await findOrCreateSingleRepoWorkspaceForRepo(await repo('added'), 'Added', {
      localWorkspaceId: 'added',
    });
    expect(ids()).toEqual(['alpha', 'beta', 'gamma', 'added']);
    expect(parsed('alpha/workspace.json')).toMatchObject({
      type: 'cowork',
      ...kept,
    });
  });
});

const DOWN = new Error('ECONNREFUSED');
const refreshFirst = {
  kind: 'after_refresh',
  resource: 'workspaces',
} as const;
const REFUSED = new Error('session refused');
const UNFORWARDED = new Error('refused before forwarding');
const LEASE = new CanopyClientError({
  kind: 'not_found',
  message: DAEMON_LEASE_REQUIRED_MESSAGE,
  retry: { kind: 'never' },
});
const BUSY = new CanopyClientError({
  kind: 'resource_exhausted',
  message: 'Too many requests in flight on this connection.',
  retry: { kind: 'same_request', delayMs: 100 },
});
const OFFERS: Readonly<Record<string, number>> = {
  'core.workspace.update': 2,
  'core.workspace.reorder': 2,
  'core.workspace.create': 3,
  'core.workspace.cowork.update': 1,
  'core.workspace.plugins.update': 1,
  'core.workspace.retention.update': 1,
  'core.workspace.planDetection.update': 1,
  'core.workspace.privateMemory.update': 1,
  'core.workspace.repository.add': 1,
  'core.workspace.repository.remove': 1,
  'core.worktree.update': 1,
};

interface Sent {
  readonly operation: string;
  readonly params: Record<string, unknown>;
  readonly key: unknown;
  readonly metadata: Record<string, unknown>;
}
interface Service {
  platform?: 'darwin' | 'win32';
  offers?: Readonly<Record<string, number>>;
  latched?: boolean;
  noSession?: Error;
  opening?: Promise<void>;
  unsent?: Error;
  lose?: boolean;
  proven?: boolean;
  attempts?: string[];
  sessionOpened?: () => void;
  refreshed?: string[];
  answer?: (sent: Sent) => unknown;
}

function service(options: Service = {}): Sent[] {
  const sent: Sent[] = [];
  const created = projectStore();
  const answers = ({ operation, params, key }: Sent): unknown =>
    operation === 'core.workspace.create'
      ? created(params, key)
      : operation === 'core.workspace.repository.add'
        ? { repository: { id: 'mobile', name: 'mobile' } }
        : operation === 'core.workspace.repository.remove'
          ? { removed: { id: 'mobile', name: 'mobile' } }
          : operation === 'core.workspace.retention.update'
            ? { workspaceId: 'alpha', activityBaselineRecorded: true }
            : operation === 'core.workspace.privateMemory.update'
              ? { workspaceId: 'alpha', privateMemory: true }
              : operation === 'core.workspace.plugins.update'
                ? { workspaceId: 'alpha', written: true }
                : { workspaceId: 'alpha' };
  const common = {
    platform: options.platform ?? 'linux',
    reachable: (): boolean => options.latched !== true,
    unreachableReason: (error: unknown): 'connect_timeout' | null =>
      error === DOWN ? 'connect_timeout' : null,
    session: async (): Promise<never> => {
      options.sessionOpened?.();
      await options.opening;
      if (options.noSession) throw options.noSession;
      const offers = options.offers ?? OFFERS;
      return standIn<never>({
        signal: new AbortController().signal,
        manifest: {
          has: (_kind: string, operation: string) => operation in offers,
          schemaRevisions: new Map(Object.entries(offers)),
        },
        instruction: async (
          operation: string,
          params: Record<string, unknown>,
          { metadata }: { metadata: Record<string, unknown> },
        ) => {
          options.attempts?.push(operation);
          if (options.unsent) throw options.unsent;
          const send = {
            operation,
            params,
            metadata,
            key: metadata.idempotencyKey,
          };
          sent.push(send);
          const answer =
            (await options.answer?.(send)) ?? (await answers(send));
          if (!options.lose) return answer;
          options.lose = false;
          throw new Error('socket closed');
        },
      });
    },
  } as const;
  for (const stop of unregister) stop();
  unregister = [
    registerDaemonWorkspaceMetadataRoute(
      createDaemonWorkspaceMetadataRoute({
        ...common,
        isRepositoryAddPeerProven: () => options.proven !== false,
      }),
    ),
    registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        ...common,
        refused: (error) => error === REFUSED,
        preForwardRefused: (error) => error === UNFORWARDED,
        readWorktreeRevision: () => Promise.resolve(null),
        afterSave: ({ workspaceId }) =>
          void options.refreshed?.push(workspaceId),
      }),
    ),
  ];
  return sent;
}

function projectStore(): (
  params: Record<string, unknown>,
  key: unknown,
) => Promise<unknown> {
  const receipts = new Map<unknown, { id: string; token: unknown }>();
  return async ({ name, creationToken }, key) => {
    let receipt = receipts.get(key);
    if (!receipt) {
      const base = String(name).toLowerCase().replaceAll(/\W/g, '');
      let id = base;
      for (let n = 2; ids().includes(id); n += 1) id = `${base}-${n}`;
      receipt = { id, token: creationToken };
      receipts.set(key, receipt);
      const { items } = await readAllSidebarItems();
      await writeAllSidebarItems([
        ...items,
        { ...item(id, items.length), name: String(name) },
      ]);
      seed(`${id}/workspace.json`, {
        version: 1,
        type: 'cowork',
        creationToken,
      });
    }
    return {
      workspace: {
        workspaceId: receipt.id,
        name,
        kind: 'cowork',
        temporary: false,
        repositories: [],
        creationToken: receipt.token,
      },
      operation: null,
    };
  };
}

function registered(
  register: () => void,
): (channel: string, ...request: unknown[]) => Promise<unknown> {
  const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
  const handle = jest
    .spyOn(ipcMain, 'handle')
    .mockImplementation((name, listener) => {
      handlers.set(name, listener);
    });
  register();
  handle.mockRestore();
  return async (channel, ...request): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`${channel} was not registered`);
    const answer: unknown = await Reflect.apply(handler, undefined, [
      { sender: { id: 1, isDestroyed: (): boolean => false } },
      ...request,
    ]);
    return answer;
  };
}
function ipc(
  channel: string,
  who: CanopyCallerDescriptor,
  ...request: unknown[]
): Promise<unknown> {
  const unexpected = (): Promise<never> =>
    Promise.reject(new Error('Decided in process.'));
  return registered(() =>
    registerChatProjectHandlers({
      dispatcher: { instruction: unexpected, query: unexpected },
      resolveCaller: () => who,
    }),
  )(channel, ...request);
}

interface Refusal {
  readonly status: unknown;
  readonly code: unknown;
  readonly retry: unknown;
  readonly shown: unknown;
  readonly copy: unknown;
  readonly legacy: unknown;
  readonly effects: unknown;
  readonly text: string;
}
async function refusal(attempt: Promise<unknown>): Promise<Refusal> {
  const error = await attempt.then(
    () => {
      throw new Error('Expected a refusal');
    },
    (reason: unknown) => reason,
  );
  const text = String(error);
  const decoded = decodeIpcAppError(formatIpcLegacyError('channel', text));
  const at = (value: unknown, key: string): unknown =>
    typeof value === 'object' && value !== null
      ? Reflect.get(value, key)
      : undefined;
  const payload =
    error instanceof CanopyOperationError
      ? error.payload
      : decoded?.operationFailure;
  return {
    status: at(payload, 'kind') ?? at(payload, 'status'),
    code: at(payload, 'code'),
    retry: at(payload, 'retry'),
    shown: at(decoded?.appError, 'code'),
    copy: at(decoded?.appError, 'copy'),
    legacy: decoded?.legacy,
    effects:
      at(decoded?.operationFailure, 'effects') ??
      at(at(payload, 'details'), 'effects'),
    text,
  };
}

const inProcess = {
  dispatcher: {
    instruction: (): never => {
      throw new Error('Decided in process.');
    },
  },
};
const metadata = (
  caller: CanopyCallerDescriptor,
): ReturnType<typeof projectedWorkspaceMetadataCommands> =>
  projectedWorkspaceMetadataCommands({ ...inProcess, caller });
const update = (
  who: CanopyCallerDescriptor,
  request: object,
): Promise<unknown> =>
  ipc(IPC_CHANNELS.chatProjectUpdate, who, { projectId: 'alpha', ...request });
const selections = (id: string): object => ({
  collectionIds: [id],
  skillRefs: [],
  pluginRefs: [],
});
const retention = {
  workspaceId: 'alpha',
  patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
};
const saveRetention = (
  caller: CanopyCallerDescriptor,
  workspaceId = 'alpha',
  idempotencyKey?: string,
): Promise<unknown> =>
  projectedWorkspaceGuardedCommands({ ...inProcess, caller }).updateRetention({
    ...retention,
    workspaceId,
    source: 'workspace_settings',
    ...(idempotencyKey !== undefined && { idempotencyKey }),
  });
const repository = {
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
const addRepository = (
  who: CanopyCallerDescriptor = window,
): ReturnType<ReturnType<typeof metadata>['saveRepositoryAdd']> =>
  metadata(who).saveRepositoryAdd(repository);
const removeRepository = (
  who: CanopyCallerDescriptor = window,
  workspaceId = 'alpha',
): Promise<void> =>
  metadata(who).saveRepositoryRemoval({ ...removal, workspaceId });

describe('project changes go through the background service', () => {
  const prepared: string[] = [];
  let commitLog: W5CommitLogHost;
  beforeEach(() => {
    prepared.length = 0;
    commitLog = useCommitLog();
    seed('alpha/workspace.json', { version: 1, type: 'cowork' });
    setBeforeProjectPluginDefaultsChangeHandler((workspaceId) => {
      prepared.push(workspaceId);
      return Promise.resolve();
    });
  });
  afterEach(() => setBeforeProjectPluginDefaultsChangeHandler(undefined));

  type Save = (
    who: CanopyCallerDescriptor,
    workspaceId?: string,
  ) => Promise<unknown>;
  const everywhere: [string, Save][] = [
    [
      'a rename',
      (who, workspaceId = 'alpha') =>
        metadata(who).saveMetadata({
          workspaceId,
          patch: { name: 'Renamed', alwaysShow: true },
          source: 'desktop_canopy_client',
        }),
    ],
    [
      'a move',
      (who, workspaceId = 'alpha') =>
        metadata(who).saveOrder({
          visibleWorkspaceIds: ['beta', 'Legacy_Project', workspaceId],
          activeWorkspaceId: workspaceId,
          overWorkspaceId: 'beta',
        }),
    ],
    ['an archive setting', saveRetention],
    [
      'a Cowork rename',
      (who, projectId = 'alpha') =>
        update(who, { name: ' Renamed ', projectId }),
    ],
    [
      'default plugins',
      (who, projectId = 'alpha') =>
        update(who, { defaultPluginSelections: selections('x'), projectId }),
    ],
  ];
  const windowOnly: [string, Save][] = [
    [
      'plan detection',
      (who) =>
        metadata(who).updatePlanDetection({
          workspaceId: 'alpha',
          planDetection: { disabledRuleIds: ['rule-a'] },
          source: 'desktop',
        }),
    ],
    [
      'private memory',
      (who) =>
        metadata(who).updatePrivateMemory({
          workspaceId: 'alpha',
          privateMemory: true,
          source: 'workspace_settings',
        }),
    ],
    ['a new repository', addRepository],
    ['a removed repository', removeRepository],
  ];
  it.each([...everywhere, ...windowOnly])(
    'refuses %s while the service cannot take it, sending and writing nothing',
    async (name, save) => {
      const before = records();
      const sessionOpened = jest.fn();
      const attempts: string[] = [];
      const operation = new Map([
        ['plan detection', 'core.workspace.planDetection.update'],
        ['private memory', 'core.workspace.privateMemory.update'],
        ['a new repository', 'core.workspace.repository.add'],
        ['a removed repository', 'core.workspace.repository.remove'],
      ]).get(name);
      const options: Service = { attempts, sessionOpened };
      const sent = service(options);
      const refused = (change: Service): Promise<Refusal> => {
        Object.assign(
          options,
          { latched: false, noSession: undefined, unsent: undefined },
          change,
        );
        return refusal(save(window));
      };
      const outages: Service[] = [{ latched: true }, { noSession: DOWN }];
      if (windowOnly.some(([only]) => only === name))
        outages.push({ unsent: LEASE });
      for (const outage of outages) {
        sessionOpened.mockClear();
        const { status, retry, shown, text } = await refused(outage);
        if (operation) {
          expect(sessionOpened).toHaveBeenCalledTimes(outage.latched ? 0 : 1);
          expect(attempts).toEqual(outage.unsent ? [operation] : []);
        }
        expect(status).toBe('unavailable');
        expect(retry).not.toEqual(refreshFirst);
        expect([
          undefined,
          'external.background_service_unavailable',
        ]).toContain(shown);
        expect(text).not.toContain('may have been saved');
      }
      expect(sent).toEqual([]);
      expect(records()).toEqual(before);
    },
  );

  it.each(['darwin', 'win32'] as const)(
    'refuses a repository change on %s once the lease lapsed',
    async (platform) => {
      const attempts: string[] = [];
      const sessionOpened = jest.fn();
      const sent = service({
        platform,
        unsent: LEASE,
        attempts,
        sessionOpened,
      });
      for (const save of [addRepository, removeRepository])
        expect(await refusal(save())).toMatchObject({
          status: 'unavailable',
          retry: { kind: 'same_request' },
        });
      expect(attempts).toEqual([
        'core.workspace.repository.add',
        'core.workspace.repository.remove',
      ]);
      expect(sessionOpened).toHaveBeenCalledTimes(2);
      expect(sent).toEqual([]);
    },
  );

  it.each(everywhere)(
    'takes %s from a window or a paired phone only',
    async (_name, save) => {
      const before = records();
      const options: Service = {};
      const sent = service(options);
      for (const who of [window, phone]) {
        const result = await save(who);
        if (save === saveRetention) {
          expect(result).toEqual({
            workspaceId: 'alpha',
            activityBaselineRecorded: true,
          });
          expect(sent.at(-1)?.params).toMatchObject(retention);
        }
      }
      expect(sent).toHaveLength(2);
      expect(sent[0].key).not.toBe(sent[1].key);
      expect(await refusal(save(agent))).toMatchObject({
        text: containing("This project change can't be made from here."),
      });
      expect(
        (await refusal(save(phone, SHARED_CONTAINER_VIEWER_PROJECT_ID))).text,
      ).toContain(READ_ONLY_SCOPE_ERROR);
      if (save === saveRetention) {
        await expect(
          save(window, CODE_REVIEW_CHAT_PROJECT_ID),
        ).rejects.toMatchObject({
          payload: { details: { reason: 'invalid-request' } },
        });
        options.offers = { 'core.workspace.retention.update': 1 };
        expect((await refusal(save(phone))).status).toBe(
          'capability_unavailable',
        );
        expect(sent).toHaveLength(2);
      }
      options.offers = {};
      for (const who of [window, phone])
        expect(await refusal(save(who))).toMatchObject({
          status: 'capability_unavailable',
          retry: { kind: 'never' },
        });
      for (const stop of unregister) stop();
      expect((await refusal(save(window))).text).toMatch(/service isn't ready/);
      expect(sent).toHaveLength(2);
      expect(records()).toEqual(before);
    },
  );

  it.each(windowOnly)(
    'sends %s for its own window and leaves other callers in process',
    async (_name, save) => {
      const options: Service = {};
      const sent = service(options);
      await save(window);
      expect(sent).toHaveLength(1);
      options.latched = true;
      for (const who of [phone, agent])
        await expect(save(who)).rejects.toThrow('Decided in process.');
      Object.assign(options, { latched: false, offers: {} });
      await expect(save(window)).rejects.toThrow('Decided in process.');
      expect(sent).toHaveLength(1);
    },
  );

  it.each([...everywhere, ...windowOnly])(
    'says %s may have been saved only when the answer was lost',
    async (name, save) => {
      const before = records();
      const options: Service = {
        answer: () => {
          throw new CanopyClientError({
            kind: 'conflict',
            code: 'core.workspace.revisionConflict',
            message: 'Project changed elsewhere.',
            retry: refreshFirst,
          });
        },
      };
      const sent = service(options);
      expect((await refusal(save(window))).status).toBe('conflict');
      Object.assign(options, { answer: undefined, lose: true });
      expect(await refusal(save(window))).toMatchObject({
        status: 'unavailable',
        retry:
          name === 'a new repository'
            ? { kind: 'same_idempotency_key' }
            : refreshFirst,
      });
      expect(sent).toHaveLength(2);
      expect(records()).toEqual(before);
    },
  );

  it('sends names, colors and orders as the person entered them', async () => {
    const sent = service();
    const commands = metadata(window);
    await update(window, { name: ' N ', color: 'purple', alwaysShow: true });
    await update(window, { color: '' });
    await everywhere[1][1](window);
    await commands.saveWorkspaceOrder(['gamma', 'Legacy_Project', 'alpha']);
    await commands.saveWorkspaceOrder(['Legacy_Project']);
    await commands.saveWorkspaceOrder([]);
    const change = (patch: object): Promise<void> =>
      commands.saveMetadata({
        workspaceId: 'alpha',
        patch,
        source: 'desktop_canopy_client',
      });
    await change({});
    await expect(change({ name: 'n'.repeat(257) })).rejects.toThrow(
      'at most 256 characters',
    );
    expect(sent.map(({ params }) => params)).toEqual([
      expect.objectContaining({
        workspaceId: 'alpha',
        requireKind: 'cowork',
        patch: { name: 'N', color: 'purple', alwaysShow: true },
      }),
      expect.objectContaining({ requireKind: 'cowork', patch: { color: '' } }),
      {
        visibleWorkspaceIds: ['beta', 'alpha'],
        activeWorkspaceId: 'alpha',
        overWorkspaceId: 'beta',
      },
      { workspaceOrder: ['gamma', 'alpha'] },
    ]);
  });

  it('sends a change only once an earlier one is written here', async () => {
    const sent = service();
    const release = Promise.withResolvers<void>();
    const writing = serializeWorkspaceMutation(() => release.promise);
    const saving = everywhere[0][1](window);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const early = [...sent];
    release.resolve();
    await Promise.all([writing, saving]);
    expect(early).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  it('never asks an older service for a change it would misread', async () => {
    const sent = service({
      offers: { 'core.workspace.update': 1, 'core.workspace.reorder': 1 },
    });
    expect(
      await refusal(metadata(window).saveWorkspaceOrder(['beta', 'alpha'])),
    ).toMatchObject({ status: 'capability_unavailable' });
    expect(await refusal(update(window, { name: 'N' }))).toMatchObject({
      status: 'capability_unavailable',
      shown: 'external.background_service_unavailable',
    });
    expect(sent).toEqual([]);
    await everywhere[0][1](window);
    expect(sent).toHaveLength(1);
  });

  it("keeps the caller's own key so its retry is not a second save", async () => {
    const options: Service = {};
    const sent = service(options);
    const key = forwardedIdempotencyKey(window, 'window-key');
    expect(key).not.toBe(forwardedIdempotencyKey(agent, 'window-key'));
    const keyed = (): Promise<unknown> =>
      saveRetention(window, 'alpha', 'window-key');
    const busy = (): never => {
      throw new CanopyOperationError({
        kind: 'conflict',
        code: 'core.workspace.requestInProgress',
        message: 'This change is still being saved.',
        retry: { kind: 'same_idempotency_key' },
      });
    };
    for (const trouble of [
      { noSession: DOWN },
      { lose: true },
      { answer: busy },
    ]) {
      Object.assign(options, { noSession: undefined, answer: undefined });
      Object.assign(options, trouble);
      expect((await refusal(keyed())).retry).toEqual({
        kind: 'same_idempotency_key',
      });
    }
    expect(
      await refusal(metadata(window).saveWorkspaceOrder(['beta', 'alpha'])),
    ).toMatchObject({ retry: { kind: 'same_idempotency_key' } });
    sent.pop();
    options.answer = undefined;
    expect(await keyed()).toEqual({
      workspaceId: 'alpha',
      activityBaselineRecorded: true,
    });
    expect(sent.at(-1)?.params).toMatchObject(retention);
    expect(sent.map((send) => send.key)).toEqual([key, key, key]);
  });

  it('saves settings, then the name, then plugins, and says so when only part was saved', async () => {
    const options: Service = {};
    const sent = service(options);
    const everything = {
      description: 'Notes',
      name: 'Renamed',
      defaultPluginSelections: selections('x'),
    };
    const order = [
      'core.workspace.cowork.update',
      'core.workspace.update',
      'core.workspace.plugins.update',
    ];
    await update(window, everything);
    expect(sent.map(({ operation }) => operation)).toEqual(order);
    for (const failing of order.slice(1)) {
      options.answer = ({ operation }): void => {
        if (operation === failing)
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'Invalid project color.',
            retry: { kind: 'never' },
          });
      };
      expect(await refusal(update(window, everything))).toMatchObject({
        status: 'unavailable',
        retry: refreshFirst,
        shown: 'external.project_change_maybe_saved',
      });
    }
    options.answer = undefined;
    sent.length = 0;
    const pluginSaves: unknown[] = [];
    await saveDefaultPluginsAndVisibility(
      {
        projectId: 'alpha',
        defaultPluginSelections: {
          collectionIds: [],
          skillRefs: [],
          pluginRefs: [],
        },
        alwaysShow: false,
      },
      'project_settings',
      (request): Promise<WorkspacePluginsUpdateOutcome> => {
        pluginSaves.push(request);
        expect(sent).toEqual([]);
        return Promise.resolve(standIn({}));
      },
      (change) => metadata(window).saveMetadata(change),
    );
    expect(pluginSaves).toEqual([
      {
        workspaceId: 'alpha',
        change: {
          kind: 'setDefaults',
          defaultPluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: [],
          },
        },
        source: 'project_settings',
      },
    ]);
    expect(sent[0].params).toMatchObject({ patch: { alwaysShow: false } });
  });

  it('saves default plugins over the version it read, understanding older selections', async () => {
    const refreshed: string[] = [];
    const options: Service = { refreshed };
    const sent = service(options);
    const digest = (): string =>
      createHash('sha256')
        .update(bytes('alpha/workspace.json') ?? '')
        .digest('hex');
    const save = (id: string): Promise<unknown> =>
      update(window, {
        defaultPluginSelections: {
          bundleIds: [id],
          skillRefs: [],
          pluginRefs: [],
          mcpServerRefs: [{ serverId: 'account:c', configId: 'default' }],
        },
      });
    options.lose = true;
    expect(await refusal(save('picked'))).toMatchObject({
      retry: refreshFirst,
      shown: 'external.state_changed',
    });
    expect(prepared).toEqual(['alpha']);
    expect(refreshed).toEqual(['alpha']);
    expect(sent[0].metadata.pluginDefaultsPreimage).toBe(digest());
    expect(sent[0].params.change).toMatchObject({
      kind: 'setDefaults',
      defaultPluginSelections: {
        collectionIds: ['picked'],
        mcpServerRefs: [{ serverId: 'account:c', configId: 'default' }],
      },
    });
    expect(JSON.stringify(sent[0].params)).not.toContain('bundleIds');
    seed('alpha/workspace.json', {
      version: 1,
      type: 'cowork',
      defaultPluginSelections: selections('changed-elsewhere'),
    });
    await save('picked');
    expect(refreshed).toEqual(['alpha', 'alpha']);
    expect(sent[1].key).not.toBe(sent[0].key);
    expect(sent[1].metadata.pluginDefaultsPreimage).toBe(digest());
    let race = true;
    const file = 'alpha/workspace.json';
    options.answer = ({ params, metadata }): void => {
      if (race) {
        race = false;
        seed(file, {
          ...parsed(file),
          defaultPluginSelections: selections('raced'),
        });
      }
      if (metadata.pluginDefaultsPreimage !== digest())
        throw new CanopyOperationError({
          kind: 'conflict',
          message:
            'The project changed while its chats were being updated. Refresh and try again.',
          details: { reason: 'plugin-defaults-preimage-changed' },
          retry: refreshFirst,
        });
      const { defaultPluginSelections } = z
        .object({ defaultPluginSelections: z.unknown() })
        .parse(params.change);
      seed(file, { ...parsed(file), defaultPluginSelections });
    };
    expect(await refusal(save('third'))).toMatchObject({
      status: 'conflict',
      retry: refreshFirst,
    });
    expect(parsed(file).defaultPluginSelections).toEqual(selections('raced'));
    const foreign = digest();
    await save('third');
    expect(sent).toHaveLength(4);
    expect(sent[3].key).not.toBe(sent[2].key);
    expect(sent[3].metadata.pluginDefaultsPreimage).toBe(foreign);
    expect(parsed(file).defaultPluginSelections).toMatchObject({
      collectionIds: ['third'],
    });
  });

  it('sends no default plugins for a project it cannot find or read', async () => {
    const sent = service();
    const list = indexed();
    const alpha = (change: object): void =>
      seed('index.json', {
        version: 1,
        workspaces: list.map((entry) =>
          entry.id === 'alpha' ? { ...entry, ...change } : entry,
        ),
      });
    const save = (): Promise<unknown> => everywhere[4][1](window);
    for (const [change, reason] of [
      [{ id: 'gone' }, 'Project alpha not found.'],
      [{ type: 'multi-repo', repos: [] }, 'Project alpha not found.'],
      [{ type: 'notebook' }, 'The workspace index is unavailable'],
    ] as const) {
      alpha(change);
      expect((await refusal(save())).text).toContain(reason);
    }
    alpha({});
    seed('alpha/workspace.json', { version: 1, type: 'single' });
    expect((await refusal(save())).text).toContain('Project alpha not found.');
    seed('alpha/workspace.json', { version: 1, type: 'cowork' });
    const store = createW5CommitLogFileStore(() => commitLog);
    __setDesktopW5FileStoreForTests({
      ...store,
      read: () => Promise.resolve({ state: 'unreadable', error: DOWN }),
    });
    await expect(save()).rejects.toThrow();
    expect(sent).toEqual([]);
    const before = records();
    for (const read of ['index', 'manifest'])
      for (const [error, shown] of [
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
        const refusing: typeof store = {
          ...store,
          capture: () => Promise.reject(error),
        };
        __setDesktopW5FileStoreForTests(
          read === 'index'
            ? {
                read: (file): Promise<W5FileRead> =>
                  file === getWorkspaceIndexFilePath()
                    ? Promise.resolve({ state: 'unreadable', error })
                    : store.read(file),
                remove: (...args): ReturnType<typeof store.remove> =>
                  store.remove(...args),
                replace: (...args): ReturnType<typeof store.replace> =>
                  store.replace(...args),
              }
            : refusing,
        );
        try {
          for (const caller of [window, phone])
            expect(await refusal(everywhere[4][1](caller))).toMatchObject({
              status: 'unavailable',
              shown,
              retry: { kind: 'same_request' },
              effects: 'none',
            });
        } finally {
          __setDesktopW5FileStoreForTests(store);
        }
      }
    expect(sent).toEqual([]);
    expect(records()).toEqual(before);
  });

  it('finishes a repository add whose answer was lost with the same request', async () => {
    const options: Service = { lose: true };
    const sent = service(options);
    for (const trouble of [
      {},
      { latched: true },
      { noSession: DOWN },
      { unsent: LEASE },
    ]) {
      Object.assign(options, trouble);
      expect((await refusal(addRepository())).retry).toEqual({
        kind: 'same_idempotency_key',
      });
      Object.assign(options, {
        latched: false,
        noSession: undefined,
        unsent: undefined,
      });
    }
    await expect(addRepository()).resolves.toMatchObject({ id: 'mobile' });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it.each([
    ['done', 'a new'],
    ['lost', 'a new'],
    ['refused', 'the same'],
  ])(
    'after a removal from another window is %s, a waiting add retry is %s request',
    async (outcome, retried) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const options: Service = {
        lose: true,
        answer: async ({ operation, params }) => {
          if (
            operation !== 'core.workspace.repository.remove' ||
            params.workspaceId !== 'alpha'
          )
            return;
          entered.resolve();
          await release.promise;
          if (outcome === 'refused') throw LEASE;
          options.lose = outcome === 'lost';
        },
      };
      const sent = service(options);
      const added: unknown[] = [];
      const stop = onScriptActionsRepositoryAdd((event) => added.push(event));
      try {
        await expect(addRepository()).rejects.toThrow();
        await removeRepository(window, 'beta');
        const other = {
          ...window,
          clientInstanceId: 'electron-web-contents:2',
        };
        const removing = removeRepository(other);
        await entered.promise;
        const retry = addRepository();
        await new Promise((resolve) => setImmediate(resolve));
        const early = [...added];
        release.resolve();
        if (outcome === 'done') await expect(removing).resolves.toBeUndefined();
        else
          expect(await refusal(removing)).toMatchObject({
            status: 'unavailable',
            retry: outcome === 'lost' ? refreshFirst : { kind: 'same_request' },
          });
        await retry;
        expect(early).toEqual([]);
      } finally {
        release.resolve();
        stop();
      }
      expect(added).toMatchObject([
        { projectId: 'alpha', repoIds: ['mobile'] },
      ]);
      const adds = sent.filter(
        ({ operation }) => operation === 'core.workspace.repository.add',
      );
      expect(adds).toHaveLength(2);
      expect(adds[1].key === adds[0].key).toBe(retried === 'the same');
      expect(sent.at(-1)).toBe(adds[1]);
    },
  );

  it('keeps the first add at capacity after a refused removal', async (): Promise<void> => {
    const sent = service({
      answer: ({ operation }): never => {
        if (operation === 'core.workspace.repository.remove') throw LEASE;
        throw new Error('lost add reply');
      },
    });
    const lost = { retry: { kind: 'same_idempotency_key' } };
    expect(await refusal(addRepository())).toMatchObject(lost);
    for (let index = 1; index < 128; index += 1)
      expect(
        await refusal(
          metadata(window).saveRepositoryAdd({
            ...repository,
            repository: { repoPath: `/repos/other-${index}` },
          }),
        ),
      ).toMatchObject(lost);
    expect(await refusal(removeRepository())).toMatchObject({
      retry: { kind: 'same_request' },
    });
    expect(await refusal(addRepository())).toMatchObject(lost);
    expect(sent).toHaveLength(130);
    expect(sent.at(-1)).toEqual(sent[0]);
  });

  it('notifies the retry of an add before dispatching a waiting removal', async (): Promise<void> => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    const options: Service = { lose: true };
    const sent = service(options);
    expect(await refusal(addRepository())).toMatchObject({
      retry: { kind: 'same_idempotency_key' },
    });
    options.answer = async ({ operation }): Promise<void> => {
      if (operation === 'core.workspace.repository.remove') {
        events.push('remove');
        return;
      }
      entered.resolve();
      await release.promise;
    };
    const stop = onScriptActionsRepositoryAdd(({ repoIds }): void => {
      events.push(...repoIds);
    });
    try {
      const retry = addRepository();
      await entered.promise;
      const removing = removeRepository();
      await new Promise<void>((resolve): void => {
        setImmediate(resolve);
      });
      release.resolve();
      const [added] = await Promise.all([retry, removing]);
      expect(added).toMatchObject({ id: 'mobile' });
      expect(sent[1]).toEqual(sent[0]);
      expect(events).toEqual(['mobile', 'remove']);
    } finally {
      release.resolve();
      stop();
    }
  });

  it('refuses a repository change still waiting when the app closes', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sent = service({
      answer: ({ params }): Promise<void> => {
        if (params.workspaceId === 'beta') return Promise.resolve();
        entered.resolve();
        return release.promise;
      },
    });
    const removing = removeRepository();
    await entered.promise;
    const waiting = refusal(addRepository());
    try {
      await removeRepository(window, 'beta');
      expect(sent.map(({ params }): unknown => params.workspaceId)).toEqual([
        'alpha',
        'beta',
      ]);
      for (const stop of unregister) stop();
    } finally {
      release.resolve();
    }
    await removing;
    expect(await waiting).toMatchObject({
      status: 'unavailable',
      retry: { kind: 'same_request' },
    });
    expect(sent).toHaveLength(2);
  });

  it('says a change may have been saved when it cannot read the answer', async () => {
    const sent = service({ answer: () => ({ unexpected: true }) });
    expect(await refusal(windowOnly[1][1](window))).toMatchObject({
      status: 'unavailable',
      retry: refreshFirst,
      text: containing('may have been saved'),
    });
    expect(sent).toHaveLength(1);
  });

  it('keeps organization changes and unproven adds in process', async () => {
    const sent = service({ proven: false });
    const synced = { organizationSynced: true };
    for (const attempt of [
      (): Promise<unknown> => addRepository(),
      (): Promise<unknown> =>
        metadata(window).saveRepositoryAdd({ ...repository, ...synced }),
      (): Promise<unknown> =>
        metadata(window).saveRepositoryRemoval({ ...removal, ...synced }),
    ])
      await expect(attempt()).rejects.toThrow('Decided in process.');
    expect(sent).toEqual([]);
  });
});

describe('creating a Cowork project', () => {
  const { workEntryRepository } = workEntryRepositoryModule;
  const create = async (
    who: CanopyCallerDescriptor,
    name: unknown,
    submissionId?: unknown,
  ): Promise<string> => {
    const answer = await ipc(IPC_CHANNELS.chatProjectCreate, who, {
      name,
      ...(submissionId !== undefined && { submissionId }),
    });
    return z.object({ project: z.object({ id: z.string() }) }).parse(answer)
      .project.id;
  };
  const marker = (id: string): string =>
    workEntryRegistryRetiredPath(getWorkspaceWorkEntriesFilePath(id));
  async function deleteEarlier(id: string): Promise<void> {
    mkdirSync(getWorkspaceDir(id), { recursive: true });
    await workEntryRepository.retire(id);
    await workEntryRepositoryModule.retireWorkEntryRegistryDurably(id);
    expect(existsSync(marker(id))).toBe(true);
  }
  const inHome = (id: string, file = ''): boolean =>
    existsSync(path.join(getWorkspaceHomeDir(id), file));
  const queued = (): Promise<unknown> =>
    serializeChatProjectOperation(() => Promise.resolve());
  const MAYBE = 'external.project_change_maybe_saved';
  const UNAVAILABLE = 'external.background_service_unavailable';
  const CLOSING = "Couldn't create the project while the app is closing.";
  const listed = (...more: string[]): string[] => [
    'alpha',
    'beta',
    'gamma',
    ...more,
  ];

  it('makes it through the service and sets up its folder, even over a deleted one', async () => {
    const sent = service();
    await deleteEarlier('notes');
    expect(await create(window, '  Notes  ', randomUUID())).toBe('notes');
    expect(sent).toMatchObject([
      {
        operation: 'core.workspace.create',
        params: {
          name: 'Notes',
          source: { kind: 'empty', workspaceKind: 'cowork' },
          temporary: false,
          creationToken: anyOf(String),
          revision: 3,
          _meta: { idempotencyKey: sent[0].key },
        },
      },
    ]);
    expect(typeof sent[0].key).toBe('string');
    expect(sent[0].params.creationToken).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(sent[0].params.creationToken).not.toBe(sent[0].key);
    expect(ids()).toEqual(listed('notes'));
    expect(['AGENTS.md', 'CLAUDE.md'].map((f) => inHome('notes', f))).toEqual([
      true,
      true,
    ]);
    expect(existsSync(marker('notes'))).toBe(false);
    expect(await create(window, 'Constructor')).toBe('constructor');
  });

  it('makes it in process for a phone or an older service', async () => {
    const options: Service = {};
    const sent = service(options);
    await create(phone, 'Bridged');
    options.offers = {};
    await create(window, 'Older');
    options.offers = { ...OFFERS, 'core.workspace.create': 2 };
    await create(window, 'Tokenless');
    expect(sent).toEqual([]);
    expect(ids()).toEqual(listed('bridged', 'older', 'tokenless'));
  });

  it('makes it in process under an ID that is not the older ID of a moved project', async () => {
    const sent = service();
    await writeCoworkMigrationMap({
      default: 'cowork-default',
      shop: 'shop-2',
    });
    try {
      expect(await create(phone, 'Default')).toBe('default-2');
      expect(await create(phone, 'Shop')).toBe('shop-2');
      expect(sent).toEqual([]);
      expect(ids()).toEqual(listed('default-2', 'shop-2'));
    } finally {
      coworkMigrationMapTestExports.resetCache();
    }
  });

  it('refuses a request that makes no sense from any caller', async () => {
    const sent = service();
    const refused = async (who: CanopyCallerDescriptor): Promise<void> => {
      for (const [name, submission] of [
        ['Notes', 'not-a-uuid'],
        ['a'.repeat(513), randomUUID()],
        [123, randomUUID()],
      ])
        expect(await refusal(create(who, name, submission))).toMatchObject({
          shown: 'input.not_accepted',
        });
      await expect(create(who, '   ')).rejects.toThrow();
    };
    await refused(window);
    await refused(phone);
    for (const stop of unregister) stop();
    await refused(window);
    expect(sent).toEqual([]);
    expect(ids()).toEqual(listed());
  });

  it.each<[string, Service]>([
    ['is down', { noSession: DOWN }],
    ['refuses the session', { noSession: REFUSED }],
    ['closes while connecting', { noSession: UNFORWARDED }],
    ['has a lapsed lease', { unsent: LEASE }],
    ['is overloaded', { unsent: BUSY }],
    ['refuses before forwarding', { unsent: UNFORWARDED }],
  ])('makes one project even when the service %s', async (_name, trouble) => {
    const options: Service = { ...trouble };
    const sent = service(options);
    const submission = randomUUID();
    const attempt = (): Promise<string> => create(window, 'Notes', submission);
    expect((await refusal(attempt())).shown).toBe(UNAVAILABLE);
    expect(ids()).toEqual(listed());
    const healthy = { noSession: undefined, unsent: undefined };
    Object.assign(options, healthy, { lose: true });
    expect((await refusal(attempt())).shown).toBe(MAYBE);
    Object.assign(options, trouble);
    expect((await refusal(attempt())).shown).toBe(MAYBE);
    Object.assign(options, healthy);
    expect(await attempt()).toBe('notes');
    expect(sent).toHaveLength(2);
    expect(sent[1].key).toBe(sent[0].key);
    expect(ids()).toEqual(listed('notes'));
  });

  it.each<[string, (options: Service) => () => void]>([
    [
      'the service no longer offers it',
      (options) => {
        options.offers = {};
        return (): undefined => (options.offers = undefined);
      },
    ],
    [
      'the service refuses it',
      (options) => {
        options.answer = (): never => {
          throw new CanopyOperationError({
            kind: 'permission_denied',
            message: 'Refused before deciding.',
            retry: { kind: 'never' },
          });
        };
        return (): undefined => (options.answer = undefined);
      },
    ],
    ...[randomUUID(), undefined].map(
      (creationToken): [string, (options: Service) => () => void] => [
        `the answer carries ${creationToken ? 'another' : 'no'} token`,
        (options) => {
          options.answer = ({ params }): unknown => ({
            workspace: {
              workspaceId: 'notes',
              name: params.name,
              kind: 'cowork',
              temporary: false,
              repositories: [],
              creationToken,
            },
            operation: null,
          });
          return () => (options.answer = undefined);
        },
      ],
    ),
    [
      'its settings cannot be read',
      () => {
        const stored = bytes('notes/workspace.json');
        seed('notes/workspace.json', '{');
        return (): void => seed('notes/workspace.json', stored);
      },
    ],
    [
      'its deletion mark cannot be lifted',
      () => {
        const spy = jest
          .spyOn(workEntryRepositoryModule, 'activateWorkEntryRegistryDurably')
          .mockRejectedValue(new Error('EACCES'));
        return (): void => spy.mockRestore();
      },
    ],
    [
      'its deletion mark is not one of ours',
      () => {
        const ours = bytes(marker('notes'));
        seed(marker('notes'), 'corrupt');
        return (): void => seed(marker('notes'), ours);
      },
    ],
  ])('finishes the same project after %s', async (_name, spoil) => {
    const options: Service = { lose: true };
    const sent = service(options);
    await deleteEarlier('notes');
    const submission = randomUUID();
    const attempt = (): Promise<string> => create(window, 'Notes', submission);
    await expect(attempt()).rejects.toThrow('may have been saved');
    const repair = spoil(options);
    expect((await refusal(attempt())).shown).toBe(MAYBE);
    expect(existsSync(marker('notes'))).toBe(true);
    repair();
    expect(await attempt()).toBe('notes');
    expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
    expect(new Set(sent.map((send) => send.params.creationToken)).size).toBe(1);
    expect(ids()).toEqual(listed('notes'));
    expect(existsSync(marker('notes'))).toBe(false);
  });

  it('treats each submission as its own project', async () => {
    const options: Service = { lose: true };
    const sent = service(options);
    const first = randomUUID();
    await expect(create(window, 'Notes', first)).rejects.toThrow();
    expect(await create(window, 'Notes', randomUUID())).toBe('notes-2');
    expect(await create(window, 'Notes', first)).toBe('notes');
    expect(await create(window, 'Notes', first)).toBe('notes-3');
    options.lose = true;
    await expect(create(window, 'Plain')).rejects.toThrow();
    expect(await create(window, 'Plain')).toBe('plain-2');
    expect(new Set(sent.map(({ key }) => key)).size).toBe(sent.length - 1);
  });

  it('never adopts another project that took the same id', async () => {
    const options: Service = { lose: true };
    service(options);
    const first = randomUUID();
    await expect(create(window, 'Notes', first)).rejects.toThrow();
    await writeAllSidebarItems(projects);
    expect(await create(window, 'Notes!', randomUUID())).toBe('notes');
    rmSync(getWorkspaceHomeDir('notes'), { recursive: true });
    await deleteEarlier('notes');
    expect((await refusal(create(window, 'Notes', first))).shown).toBe(MAYBE);
    expect(inHome('notes')).toBe(false);
    expect(existsSync(marker('notes'))).toBe(true);
    expect(await create(window, 'Notes', first)).toBe('notes-2');
  });

  it('asks the person to check once the outcome can no longer be known', async () => {
    const options: Service = { lose: true };
    const sent = service(options);
    const submission = randomUUID();
    const attempt = (): Promise<string> => create(window, 'Notes', submission);
    await expect(attempt()).rejects.toThrow();
    options.answer = (): never => {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.outcomeExpired',
        message: 'This project creation receipt expired.',
        retry: refreshFirst,
      });
    };
    expect((await refusal(attempt())).shown).toBe(MAYBE);
    Object.assign(options, { answer: undefined, lose: true });
    await expect(attempt()).rejects.toThrow();
    expect(sent[2].key).not.toBe(sent[0].key);
    const later = Date.now() + 60 * 60 * 1_000 + 1;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    expect(await refusal(attempt())).toMatchObject({
      shown: MAYBE,
      code: 'core.workspace.outcomeExpired',
      retry: refreshFirst,
    });
    clock.mockRestore();
    expect(sent).toHaveLength(3);
    expect(ids()).toEqual(listed('notes', 'notes-2'));
  });

  it('finishes what was started before the app closes and starts nothing after', async () => {
    const release = Promise.withResolvers<void>();
    const sent = service({ answer: () => release.promise });
    const first = create(window, 'First', randomUUID());
    const second = create(window, 'Second', randomUUID());
    const drained = drainDaemonCoworkCreates(60_000);
    for (const stop of unregister) stop();
    for (const who of [window, phone])
      expect(await refusal(create(who, 'Late'))).toMatchObject({
        shown: UNAVAILABLE,
        text: containing(CLOSING),
      });
    release.resolve();
    expect(await Promise.all([first, second])).toEqual(['first', 'second']);
    expect(await drained).toBe(0);
    expect(sent).toHaveLength(2);
    expect(ids()).toEqual(listed('first', 'second'));
  });

  it('does not fall back to making it in process while the app closes', async () => {
    const opening = Promise.withResolvers<void>();
    service({ offers: {}, opening: opening.promise });
    const pending = refusal(create(window, 'Late'));
    const drained = drainDaemonCoworkCreates(60_000);
    opening.resolve();
    expect((await pending).text).toContain(CLOSING);
    await drained;
    expect(ids()).toEqual(listed());
  });

  it.each<[string, CanopyCallerDescriptor, boolean]>([
    ['the answer', window, true],
    ['the folder', window, false],
    ['the folder', phone, false],
  ])(
    'sets nothing up once the app stopped waiting for %s',
    async (_name, who, late) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const hold = (): Promise<undefined> => {
        entered.resolve();
        return release.promise.then(() => undefined);
      };
      service(late ? { answer: hold } : {});
      if (who === window) await deleteEarlier('notes');
      if (!late)
        mockRead = (target): Promise<undefined> =>
          target === path.join(getWorkspaceHomeDir('notes'), 'CLAUDE.md')
            ? hold()
            : Promise.resolve(undefined);
      const pending = refusal(create(who, 'Notes', randomUUID()));
      await entered.promise;
      expect(await drainDaemonCoworkCreates(10)).toBe(1);
      expect((await pending).shown).toBe(MAYBE);
      release.resolve();
      await queued();
      expect(['AGENTS.md', 'CLAUDE.md'].map((f) => inHome('notes', f))).toEqual(
        [false, false],
      );
      expect(existsSync(marker('notes'))).toBe(who === window);
      if (who === phone) expect(ids()).toEqual(listed());
    },
  );

  it.each(['checking', 'saving'])(
    'a create cut off while %s is there whole or not at all',
    async (stage) => {
      const repoPath = path.join(dataDir, 'repo-cleanup');
      mkdirSync(repoPath);
      const stale = deriveWorktreeUuid('alpha', 'wt-stale', createdAt);
      const worktrees = JSON.stringify({
        version: 1,
        worktrees: [
          {
            id: 'wt-stale',
            uuid: stale,
            branchName: 'stale',
            createdAt,
            worktreePath: path.join(repoPath, 'wt-stale'),
          },
        ],
      });
      seed('index.json', {
        ...parsed('index.json'),
        workspaces: indexed().map((entry): object =>
          entry.id === 'alpha' ? { ...entry, type: 'single-repo' } : entry,
        ),
      });
      seed('alpha/workspace.json', {
        version: 1,
        type: 'single-repo',
        repoPath,
        repos: [],
      });
      seed('alpha/worktrees.json', worktrees);
      markWorkspaceWorktreeRecentlyRemoved('alpha', stale, createdAt);
      const sidebar = jest.spyOn(sidebarItemsModule, 'readAllSidebarItems');
      const commitLog = useCommitLog();
      service();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const hold = (): Promise<void> => {
        entered.resolve();
        return release.promise;
      };
      const read = nodeW5FileStore.read.bind(nodeW5FileStore);
      const commit = commitLog.commit.bind(commitLog);
      let checked = false;
      if (stage === 'checking')
        jest.spyOn(nodeW5FileStore, 'read').mockImplementation(async (file) => {
          if (checked && file === getWorkspaceIndexFilePath()) await hold();
          checked ||= file === getWorkspaceConfigPath('notes');
          return read(file);
        });
      else
        jest.spyOn(commitLog, 'commit').mockImplementation(async (request) => {
          await hold();
          return commit(request);
        });
      const pending = refusal(create(phone, 'Notes', randomUUID()));
      await entered.promise;
      try {
        expect(await drainDaemonCoworkCreates(10)).toBe(1);
        expect((await pending).shown).toBe(MAYBE);
      } finally {
        release.resolve();
        await queued();
      }
      const whole = stage === 'saving';
      expect(ids()).toEqual(listed(...(whole ? ['notes'] : [])));
      expect(bytes('notes/workspace.json') !== null).toBe(whole);
      expect(sidebar).not.toHaveBeenCalled();
      expect(bytes('alpha/worktrees.json')).toBe(worktrees);
    },
  );

  it.each(['file', 'dangling link', 'link', 'folder'])(
    'keeps instructions another writer just made, but follows no %s out of the project',
    async (kind) => {
      const claudeMd = path.join(getWorkspaceHomeDir('raced'), 'CLAUDE.md');
      const outside = path.join(dataDir, 'outside.md');
      mkdirSync(path.dirname(claudeMd), { recursive: true });
      if (kind === 'file') writeFileSync(claudeMd, 'theirs');
      else if (kind === 'folder') mkdirSync(claudeMd);
      else symlinkSync(outside, claudeMd);
      if (kind === 'link') writeFileSync(outside, 'secret');
      mockRead = (target): Promise<string | undefined> => {
        if (target !== claudeMd) return Promise.resolve(undefined);
        mockRead = undefined;
        return Promise.reject(
          Object.assign(new Error('missing'), { code: 'ENOENT' }),
        );
      };
      const made = ensureCoworkHomeScaffold('raced');
      if (kind === 'file') {
        await made;
        expect(bytes(claudeMd)).toBe('theirs');
        expect(inHome('raced', 'AGENTS.md')).toBe(true);
      } else await expect(made).rejects.toMatchObject({ code: 'EEXIST' });
      expect(bytes(outside)).toBe(kind === 'link' ? 'secret' : null);
    },
  );

  const createOverConnection = async (serveDerived: boolean): Promise<void> => {
    resetDaemonCoworkDerivedRouteForTests();
    const setOwned: unknown = Reflect.get(coreStorage, 'setDaemonOwnedForTest');
    const owned = (namespaces: readonly string[]): void => {
      if (typeof setOwned !== 'function')
        throw new Error('The storage double cannot change its owner.');
      Reflect.apply(setOwned, undefined, [namespaces]);
    };
    const commitLog = useCommitLog();
    const runtime = createRuntimeProfileGraph({
      profile: 'core+worker',
      identity: {
        runtimeId: 'runtime',
        hostId: 'host',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      },
      modules: [
        createW5HostedWorktreeSettingsModule({
          host: commitLog,
          pathFlavor: process.platform === 'win32' ? 'win32' : 'posix',
        }),
        ...(serveDerived
          ? [createDaemonCoworkDerivedDirModule({ dataRoot: dataDir })]
          : []),
        createDaemonCoworkChatProjectModule({
          dataRoot: dataDir,
          w5Host: commitLog,
          cloud: null,
          organizationProjectsAvailable: () => false,
        }),
      ],
      principalFor: () => 'interface',
      phaseDeadlineMs: 2_000,
      shutdownTimeoutMs: 2_000,
    });
    await runtime.start();
    const auth = { secret: 'secret', dataRootHash: '0'.repeat(64) };
    const streams: { close(): Promise<void> }[] = [];
    const connections =
      createElectronDaemonConnectionService<ElectronDaemonClient>({
        enabled: true,
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        attach: async (signal, connected) => {
          const [clientWire, serverWire] = duplexPair();
          streams.push(
            serveCanopyControlStream({
              stream: byteStream(serverWire),
              auth,
              caller: {
                ...window,
                clientInstanceId: 'electron-main:worktree-settings',
                grants: [
                  'core.client.manage',
                  'core.worktree.write',
                  'core.sidebar.write',
                  'core.workspace.write',
                  'core.workspace.retention.write',
                  'core.workspace.cowork.write',
                  CORE_COWORK_CHAT_PROJECT_GRANTS.provisionWrite,
                ],
                dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
              },
              dispatcher: runtime.dispatcher,
              operations: runtime.operations,
              obligations: { hold: () => (): void => undefined },
              buildVersion: 'test',
            }),
          );
          const client = standIn<ElectronDaemonClient>(
            await createCanopyClient({
              connection: await createCanopyFramedConnection(clientWire, {
                role: 'client',
                auth,
              }),
              clientName: 'desktop-test',
              clientVersion: 'test',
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
            }),
          );
          connected(client);
          return client;
        },
        cleanupTimeoutMs: 1_000,
      });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        canonicalDataRoot: dataDir,
      });
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
      .mockReturnValue(connections);
    const connect = jest.spyOn(connections, 'get');
    const quit: (() => void)[] = [];
    jest
      .spyOn(electronDaemonOwner, 'onDaemonOwnerQuit')
      .mockImplementation((hook) => {
        quit.push(hook);
      });
    unregister.push(registerDesktopDaemonWorktreeSettingsRoute(() => {}));
    try {
      owned(['workspace_index', 'workspace_manifest', 'worktree_list']);
      expect(await create(window, 'Remote', randomUUID())).toBe('remote');
      owned([]);
      expect(await create(phone, 'Local')).toBe('local');
      const grants = new Map(
        connect.mock.calls.map(([caller]) => [
          caller.clientInstanceId,
          caller.grants,
        ]),
      );
      expect(grants.get('electron-main:cowork-derived-dir')).toEqual([
        'core.workspace.write',
      ]);
      expect(grants.get('electron-main:worktree-settings')).toEqual(
        expect.arrayContaining([
          'core.workspace.cowork.write',
          'core.worktree.write',
        ]),
      );
      expect(JSON.parse(bytes('remote/workspace.json') ?? '')).toMatchObject({
        type: 'cowork',
        creationToken: anyOf(String),
      });
      expect(existsSync(path.join(root, 'remote/derived'))).toBe(serveDerived);
      if (serveDerived)
        await expect(ensureCoworkDerivedDirInDaemon('remote')).resolves.toBe(
          'already_created',
        );
      const instructions = (id: string): string | null =>
        bytes(path.join(getWorkspaceHomeDir(id), 'CLAUDE.md'));
      expect(instructions('remote')).toMatch(/\S/);
      expect(instructions('remote')).toBe(instructions('local'));
      if (serveDerived) {
        await expect(
          runtime.dispatcher.instruction(
            'core.workspace.cowork.derived.ensure',
            { workspaceId: 'refused-derived' },
            { caller: { ...window, grants: ['core.workspace.read'] } },
          ),
        ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
        expect(existsSync(path.join(root, 'refused-derived/derived'))).toBe(
          false,
        );
      }
      const routePath = '../lib/daemon-cowork-chat-project-route';
      const provision = jest
        .spyOn(
          jest.requireMock<typeof CoworkChatProjectRoute>(routePath),
          'provisionCoworkWorkspaceInDaemon',
        )
        .mockImplementation(
          jest.requireActual<typeof CoworkChatProjectRoute>(routePath)
            .provisionCoworkWorkspaceInDaemon,
        );
      owned(['workspace_index', 'workspace_manifest']);
      const before = ids();
      for (let round = 0; round < 2; round += 1) {
        await listCoworkWorkspacesAsChatProjects();
        expect(ids()).toEqual([...before, DEFAULT_COWORK_WORKSPACE_ID]);
      }
      expect(provision).toHaveBeenCalledTimes(1);
      expect(
        parsed(`${DEFAULT_COWORK_WORKSPACE_ID}/workspace.json`),
      ).toMatchObject({
        type: 'cowork',
        cowork: { archiveRetentionDays: 7 },
      });
      expect(
        readdirSync(getWorkspaceHomeDir(DEFAULT_COWORK_WORKSPACE_ID)),
      ).toEqual(expect.arrayContaining(['AGENTS.md', 'CLAUDE.md']));
      owned([]);
      for (const hook of quit) hook();
      await expect(create(window, 'After')).rejects.toThrow(CLOSING);
    } finally {
      owned([]);
      resetDaemonCoworkDerivedRouteForTests();
      await connections.dispose();
      await Promise.all(streams.map((stream) => stream.close()));
      await runtime.shutdown('test');
    }
  };
  it.each([true, false])(
    'works over a real connection to the real service (derived folders: %s)',
    createOverConnection,
  );
});

describe('notes, prompts and files that changed since the window showed them', () => {
  type Kind = 'Note' | 'Prompt';
  const channel = (
    kind: Kind,
    action: 'List' | 'Read' | 'Save' | 'Delete',
  ): string => IPC_CHANNELS[`workspace${kind}s${action}` as const];
  const itemStore = (
    handlers: ReturnType<typeof createCoreWorkspaceItemHandlers>,
  ): WorkspaceItemsDispatcher =>
    createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: CORE_WORKSPACE_ITEM_QUERIES,
        instructions: CORE_WORKSPACE_ITEM_INSTRUCTIONS,
        streams: {},
      },
      handlers: { ...handlers, streams: {} },
    });

  function windowOf(
    projectId: string,
    files = false,
  ): (channel: string, request?: object) => Promise<unknown> {
    const app = itemStore(
      createCoreWorkspaceItemsAdapter({
        scopes: desktopWorkspaceItemScopeHost,
        providers: createDesktopWorkspaceTextItemProviders(),
      }),
    );
    const background = itemStore(
      createCoreWorkspaceItemHandlers({
        ...createDaemonWorkspaceItemsHost({
          dataRoot: dataDir,
          platform: hostPlatformOperatingSystem(),
          coworkManagedDirName: path.basename(getCoworkManagedDir(dataDir)),
          coworkCommitVerified: (operation, anchor, { components }) => {
            expect(operation).toBe('unlink');
            rmSync(path.join(anchor, ...components));
            return Promise.resolve();
          },
        }),
        providers: createWorkspaceTextItemProviders(
          createDaemonWorkspaceTextItemsHost({
            dataRoot: dataDir,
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
    );
    const ask = (method: 'query' | 'instruction'): jest.Mock =>
      jest.fn((...args: unknown[]): unknown => {
        const inBackground =
          (files && !isBotProjectId(projectId)) ||
          desktopWorkspaceItemScopeHost.classify({
            workspaceId: projectId,
            worktreeId: null,
          }) === 'code';
        const store = inBackground ? background : app;
        return Reflect.apply(store[method], store, args);
      });
    const send = registered(() =>
      registerWorkspaceItemHandlers({
        dispatcher: { query: ask('query'), instruction: ask('instruction') },
        resolveCaller: () => window,
      }),
    );
    return (name, request) =>
      send(name, {
        projectId,
        worktreeId: 'task',
        noteId: 'plan',
        promptId: 'plan',
        filename: 'plan.txt',
        ...request,
      });
  }

  const shownItem = z.object({
    revision: z.number().optional(),
    absolutePath: z.string(),
  });
  const shown = (answer: unknown): z.infer<typeof shownItem> =>
    z
      .union([
        z.tuple([shownItem]).transform(([first]) => first),
        z.object({ meta: shownItem }).transform(({ meta }) => meta),
      ])
      .parse(answer);
  const chatFile = (kind: Kind): string =>
    path.join(
      getCoworkManagedSubdir(
        getWorkspaceHomeDir('shop-2'),
        kind === 'Note' ? 'notes' : 'prompts',
      ),
      'plan.md',
    );
  const attachment = (id: string): string => {
    const home = new Map([
      ['shop-2', getWorkspaceHomeDir('shop-2')],
      ['elsewhere', path.join(dataDir, 'elsewhere')],
      [APP_ADVISOR_PROJECT_ID, getAppAdvisorHomeDir()],
    ]).get(id);
    const folder = home
      ? getCoworkManagedSubdir(home, 'attachments')
      : getWorktreeAttachmentsDir(id, 'task');
    return path.join(folder, 'plan.txt');
  };
  const typed = { title: 'plan', content: 'What I typed' };
  const opened = async (
    ask: ReturnType<typeof windowOf>,
    kind: Kind,
    from: 'List' | 'Read' = 'Read',
  ): Promise<typeof typed & { expectedRevision?: number }> => ({
    ...typed,
    expectedRevision: shown(await ask(channel(kind, from))).revision,
  });
  const items = (): SidebarItem[] => {
    const shared = {
      color: '#123456',
      collapsed: false,
      order: 0,
      worktrees: [],
    };
    const repoPath = path.join(dataDir, 'shop');
    const externalPath = path.join(dataDir, 'elsewhere');
    return [
      { ...shared, id: 'shop', name: 'Shop', type: 'single-repo', repoPath },
      { ...shared, id: 'shops', name: 'Shops', type: 'multi-repo', repos: [] },
      item('shop-2', 2),
      { ...item('elsewhere', 3), externalPath },
    ];
  };
  async function list(listed: SidebarItem[]): Promise<void> {
    await writeAllSidebarItems(listed);
    registerWorkspaceTypes(new Map(listed.map(({ id, type }) => [id, type])));
  }
  async function deleteOtherProject(): Promise<void> {
    rmSync(getWorkspaceDir('shop-2'), { recursive: true, force: true });
    await list(items().filter(({ id }) => id !== 'shop-2'));
  }

  beforeEach(() => list(items()));
  afterEach(() => {
    registerWorkspaceTypes(new Map());
    coworkMigrationMapTestExports.resetCache();
  });

  it.each<[Kind, 'Save' | 'Delete']>([
    ['Note', 'Save'],
    ['Note', 'Delete'],
    ['Prompt', 'Save'],
    ['Prompt', 'Delete'],
  ])(
    "keeps a project's own %s on a %s meant for the one of a project deleted since",
    async (kind, action) => {
      const noun = kind.toLowerCase();
      const own = path.join(getWorkspaceDir('shop'), `${noun}s`, 'plan.md');
      seed(own, 'Mine');
      seed(chatFile(kind), 'Theirs');
      await writeCoworkMigrationMap({ shop: 'shop-2' });
      const ask = windowOf('shop');
      const late = await opened(ask, kind, action === 'Save' ? 'Read' : 'List');
      expect(late.expectedRevision).toEqual(anyOf(Number));
      await deleteOtherProject();
      expect((await refusal(ask(channel(kind, action), late))).text).toContain(
        `Couldn't ${action.toLowerCase()} the ${noun} because it changed after`,
      );
      expect(bytes(own)).toBe('Mine');
      const now = await opened(ask, kind, 'List');
      expect(now.expectedRevision).toEqual(anyOf(Number));
      await ask(channel(kind, action), now);
      expect(bytes(own) ?? 'gone').toContain(
        action === 'Save' ? 'What I typed' : 'gone',
      );
    },
  );

  it.each<Kind>(['Note', 'Prompt'])(
    'keeps a %s that changed on disk while it was open, but saves what loses nothing',
    async (kind) => {
      const file = chatFile(kind);
      const ask = windowOf('shop-2');
      const saves = async (request: typeof typed): Promise<void> => {
        await ask(channel(kind, 'Save'), request);
        expect(bytes(file)).toContain(request.content);
      };
      seed(file, 'As it was');
      const late = await opened(ask, kind);
      expect(late.expectedRevision).toEqual(anyOf(Number));
      seed(file, 'From the agent');
      for (const action of ['Save', 'Delete'] as const) {
        const { text } = await refusal(ask(channel(kind, action), late));
        expect(text).toContain('because it changed after');
        expect(bytes(file)).toBe('From the agent');
      }
      seed(file, 'What I typed');
      await saves(late);
      await saves({ ...typed, content: 'From an older window' });
      seed(file, 'x'.repeat(2_000_001));
      await saves(await opened(ask, kind));
      await ask(channel(kind, 'Delete'), await opened(ask, kind, 'List'));
      expect(bytes(file)).toBeNull();
    },
  );

  it.each<[string, Kind | 'File', string, object]>([
    ['a note', 'Note', 'shop', { expectedRevision: 0 }],
    ['a prompt', 'Prompt', 'shop', { expectedRevision: 0 }],
    ['a file', 'File', 'shop', { shownPath: '/another/plan.txt' }],
    ['a note of another project', 'Note', 'shop-2', {}],
  ])(
    'tells the window why %s was not deleted',
    async (_what, kind, owner, request) => {
      for (const folder of ['notes', 'prompts'])
        seed(path.join(getWorkspaceDir('shop'), folder, 'plan.md'), 'Mine');
      seed(attachment('shop'), 'Mine');
      await writeCoworkMigrationMap({ shop: owner });
      const { text } = await refusal(
        windowOf('shop', kind === 'File')(
          kind === 'File'
            ? IPC_CHANNELS.workspaceAttachmentsDelete
            : channel(kind, 'Delete'),
          request,
        ),
      );
      const error = AppErrorSchema.parse(
        decodeIpcAppError(formatIpcLegacyError('delete', text))?.appError,
      );
      expect(refusalText(error)).toBe(
        [error.copy.title, error.copy.description].join(' '),
      );
    },
  );

  it('keeps the new title of a prompt whose text is what was typed', async () => {
    const file = chatFile('Prompt');
    seed(file, 'As it was');
    const ask = windowOf('shop-2');
    const late = await opened(ask, 'Prompt');
    seed(file, '---\ntitle: New title\n---\nWhat I typed');
    await refusal(ask(IPC_CHANNELS.workspacePromptsSave, late));
    expect(bytes(file)).toContain('New title');
  });

  it("keeps a worktree's own file on a delete from the list of a project deleted since", async () => {
    seed(attachment('shop'), 'Mine');
    seed(attachment('shop-2'), 'Theirs');
    await writeCoworkMigrationMap({ shop: 'shop-2' });
    const ask = windowOf('shop', true);
    const listed = shown(await ask(IPC_CHANNELS.workspaceAttachmentsList));
    expect(listed.absolutePath).toBe(attachment('shop-2'));
    await deleteOtherProject();
    const { text } = await refusal(
      ask(IPC_CHANNELS.workspaceAttachmentsDelete, {
        shownPath: listed.absolutePath,
      }),
    );
    expect(text).toContain(
      "Couldn't delete the file because the list has changed.",
    );
    expect(bytes(attachment('shop'))).toBe('Mine');
  });

  it.each([
    ['a worktree with one repository', 'shop'],
    ['a worktree with several repositories', 'shops'],
    ['a chat project', 'shop-2'],
    ['a chat project with a folder of its own', 'elsewhere'],
    ['the Orchestrator', APP_ADVISOR_PROJECT_ID],
  ])(
    'deletes a file of %s from its list, and for a window that sends no path',
    async (_owner, projectId) => {
      const file = attachment(projectId);
      const ask = windowOf(projectId, true);
      seed(file, 'Mine');
      const listed = shown(await ask(IPC_CHANNELS.workspaceAttachmentsList));
      expect(listed.absolutePath).toBe(file);
      for (const request of [{ shownPath: file }, {}]) {
        seed(file, 'Mine');
        await ask(IPC_CHANNELS.workspaceAttachmentsDelete, request);
        expect(bytes(file)).toBeNull();
      }
    },
  );
});

describe('changing what belongs to another project', () => {
  type Projects = [string, 'cowork' | 'single-repo'][];
  const all: Projects = [
    ['alpha', 'cowork'],
    ['beta', 'cowork'],
    ['shop', 'single-repo'],
    ['shop-2', 'cowork'],
    ['constructor', 'cowork'],
  ];
  beforeEach(() =>
    writeCoworkMigrationMap({ alpha: 'beta', gone: 'beta', shop: 'shop-2' }),
  );
  afterEach(() => {
    registerWorkspaceTypes(new Map());
    coworkMigrationMapTestExports.resetCache();
  });

  it.each<[string, string, object]>([
    ['settings', IPC_CHANNELS.chatProjectUpdate, { name: 'Renamed' }],
    [
      'instructions',
      IPC_CHANNELS.chatProjectSaveClaudeMd,
      { content: '# New', revision: 'loaded' },
    ],
    ['shared template', IPC_CHANNELS.chatProjectTemplateShareRevoke, {}],
  ])(
    'says to change its %s there and changes nothing',
    async (_what, channel, request) => {
      registerWorkspaceTypes(new Map(all));
      jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      const sent = service();
      const before = records();
      const title =
        "Couldn't change this because it belongs to another project.";
      const description = 'Change it there.';
      expect(
        await refusal(ipc(channel, window, { projectId: 'alpha', ...request })),
      ).toMatchObject({
        shown: 'input.not_accepted',
        copy: { title, description },
        legacy: `Error: ${title} ${description}`,
      });
      expect(sent).toEqual([]);
      expect(records()).toEqual(before);
    },
  );

  const changes: readonly string[] = [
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
    'work-entries:a-request-of-tomorrow',
  ];
  const harmless: readonly string[] = [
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
  const additions = [
    IPC_CHANNELS.workspaceNotesSave,
    IPC_CHANNELS.workspacePromptsSave,
  ];
  const added = { noteId: undefined, promptId: undefined };
  const inSidebar = { scope: { workspaceLocalId: 'gone' } };
  it.each<[string, object, readonly string[], Projects?]>([
    ['refuses a moved project', { projectId: 'alpha' }, []],
    ['refuses an old ID', { projectId: 'gone' }, []],
    ['refuses an old ID in the sidebar', inSidebar, []],
    [
      'refuses a repository project beside its chats',
      { projectId: 'shop' },
      [],
    ],
    ['refuses while projects still load', { projectId: 'shop' }, [], []],
    ['adds under an old ID', { projectId: 'gone', ...added }, additions],
    ['changes the owner itself', { projectId: 'beta' }, changes],
    ['changes an unmoved project', { projectId: 'constructor' }, changes],
    [
      'changes a repository project whose chats are gone',
      { projectId: 'shop' },
      changes,
      [['shop', 'single-repo']],
    ],
  ])(
    '%s, and always lets reads and other additions pass',
    async (_rule, request, taken, known = all) => {
      registerWorkspaceTypes(new Map(known));
      const passed: string[] = [];
      const send = registered(() => {
        for (const channel of [...changes, ...harmless])
          registerIpcHandler<unknown[], void>(channel, () => {
            passed.push(channel);
          });
      });
      for (const channel of [...changes, ...harmless])
        await Promise.allSettled([
          send(channel, { noteId: 'plan', promptId: 'plan', ...request }),
        ]);
      expect(passed).toEqual([...taken, ...harmless]);
    },
  );
});
