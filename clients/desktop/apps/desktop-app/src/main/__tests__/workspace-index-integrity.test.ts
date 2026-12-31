import { createHash, randomUUID } from 'node:crypto';
import type * as LegacyStorage from '../lib/__tests__/fixtures/w5-legacy-storage';
jest.mock('@canopy/core-runtime/storage', () =>
  jest
    .requireActual<
      typeof LegacyStorage
    >('../lib/__tests__/fixtures/w5-legacy-storage')
    .createLegacyW5StorageMock(),
);
// CAN-3329: a degraded read of the workspace index must never turn into a
// destructive rewrite. The index cases run real sidebar/Cowork CRUD against
// temporary storage; the cleanup cases also run the real commit-log worker.
// Fault injection models truncated reads and failed or unanswered writes.
import type * as FsPromises from 'node:fs/promises';
import type * as TsxWorkerThreads from '../ledger/__tests__/fixtures/tsx-worker-threads';
import type * as RecordClient from '../terminal/record-client';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';

const ENTRY_WORKTREE_ID = deriveWorktreeUuid(
  'a',
  'entry',
  '2026-11-01T00:00:00Z',
);

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof TsxWorkerThreads
    >('../ledger/__tests__/fixtures/tsx-worker-threads')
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
// The cleanup cases retire terminal records. Draining a retirement is
// detached work that reaches for the daemon, whose startup claims and spawn
// attempts write under the temporary data root after the test's shutdown and
// race its removal (ENOTEMPTY). No daemon runs here, so give the store an
// authority that is unavailable at once: retirements stay in the outbox, as
// they do when the daemon cannot start.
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
jest.mock('../ledger/lifecycle', () => ({}));

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { CanopyClientError, createCanopyClient } from '@canopy/core-client';
import {
  CanopyOperationError,
  createRuntimeProfileGraph,
  type PlatformByteStream,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { serveCanopyControlStream } from '@canopy/core-runtime/node/daemon/control-plane';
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
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { remoteBridgeCaller } from '../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  projectedWorkspaceMetadataCommands,
  runWorkspaceMetadataProjection,
  takeWorkspaceMetadataProjection,
  WorkspaceMetadataProjectionAnswered,
} from '../canopy-runtime/workspace-metadata-dispatch';
import { saveDefaultPluginsAndVisibility } from '../lib/workspace-default-plugins-save';
import { createCoreWorkspaceGuardedAdapter } from '../canopy-runtime/core-workspace-guarded-adapter';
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
  sendWorkspaceReorder,
  sendWorkspaceUpdate,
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
import { findOrCreateSingleRepoWorkspaceForRepo } from '../lib/workspace-service';
import {
  assertCoworkChatRootPresent,
  checkCoworkExternalFolder,
  withWorkspaceDirectoryWrite,
} from '../lib/cowork-folder-guard';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  getArchivedContainerManifestPath,
  getWorktreeDiscoveryFilePath,
  getWorkspaceConfigPath,
  getWorkspaceDir,
  getWorkspaceHomeDir,
  getWorkspaceWorkEntriesFilePath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreesFilePath,
} from '../lib/paths';
import { withW5RepositoryLock } from '../lib/w5-repository-locks';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  markWorkspaceWorktreeRecentlyRemoved,
  readWorkspaceWorktreesUnlocked,
  removeWorkspaceWorktrees,
  setBeforeProjectPluginDefaultsChangeHandler,
  updateWorkspaceOwnership,
} from '../lib/workspace-persistence';
import { readPersonalProjectPreviewRows } from '../services/personal-project-preview-rows';
import { getPrimaryProjectConfigFilePath } from '../lib/canopy-json';
import { withPersonalProjectPreviewDeadline } from '../services/personal-project-preview';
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
import * as worktreeDataCleanup from '@canopy/desktop-shared/node/lib/worktree-data-cleanup';
import * as git from '../lib/git';
import * as instructions from '../lib/instruction-files';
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
  const parsed: unknown = JSON.parse(await readFile(filePath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('workspaces' in parsed) ||
    !Array.isArray(parsed.workspaces)
  ) {
    throw new Error(`Expected a workspace index at ${filePath}`);
  }
  return parsed.workspaces.map((entry: { id: string }) => entry.id);
}

async function readIndexIds(): Promise<string[]> {
  return readIndexIdsAt(getWorkspaceIndexFilePath());
}

interface IndexDocument {
  [key: string]: unknown;
  workspaces: Array<Record<string, unknown>>;
}

async function readIndexDocument(): Promise<IndexDocument> {
  const parsed: unknown = JSON.parse(
    await readFile(getWorkspaceIndexFilePath(), 'utf8'),
  );
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('workspaces' in parsed) ||
    !Array.isArray(parsed.workspaces)
  ) {
    throw new Error('Expected a workspace index');
  }
  const workspaces: Array<Record<string, unknown>> = parsed.workspaces.filter(
    (entry: unknown): entry is Record<string, unknown> =>
      typeof entry === 'object' && entry !== null,
  );
  return { ...parsed, workspaces };
}

/** An entry this version cannot read, as a newer app could write. */
const FUTURE_ENTRY = {
  id: 'future',
  name: 'Future',
  type: 'notebook',
  color: '#000000',
  collapsed: false,
  order: 3,
};

/** Adds fields and an entry this version does not know (CAN-3800). */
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

// These tests do real filesystem and git work. Under a loaded multi-worker
// Jest run they have exceeded Jest's default 5 s, so leave headroom here.
jest.setTimeout(15_000);

describe('workspace index integrity (real fs)', () => {
  let dataDir: string;
  let originalDataDir: string | undefined;
  const projects: SidebarItem[] = ['alpha', 'beta', 'gamma'].map((id, order) =>
    coworkItem(id, order),
  );

  beforeEach(async () => {
    jest.clearAllMocks();
    __resetSidebarItemsStateForTests();
    mockTruncateNextIndexRead = false;
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'canopy-index-integrity-'));
    process.env.CANOPY_DATA_DIR = dataDir;
    await writeAllSidebarItems(projects);
  });

  afterEach(async () => {
    if (originalDataDir === undefined) {
      delete process.env.CANOPY_DATA_DIR;
    } else {
      process.env.CANOPY_DATA_DIR = originalDataDir;
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  it('lists a temporary project while its worktree discovery read is still pending', async () => {
    const id = 'temporary-with-discovery';
    const sourceRepoPath = path.join(dataDir, 'broken-source');
    const worktree = {
      id: 'worktree',
      branchName: 'feature',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    await writeAllSidebarItems([
      {
        id,
        name: 'Temporary project',
        type: 'multi-repo',
        color: '#123456',
        collapsed: false,
        order: 0,
        worktrees: [],
        repos: [],
        temporary: true,
        sourceRepoPath,
      },
    ]);
    await writeFile(
      getWorkspaceWorktreesFilePath(id),
      JSON.stringify({ version: 1, worktrees: [worktree] }),
    );
    mkdirSync(sourceRepoPath, { recursive: true });
    await writeFile(
      getPrimaryProjectConfigFilePath(sourceRepoPath),
      'malformed',
    );
    const discoveryPath = getWorktreeDiscoveryFilePath(id, worktree.id);
    const discovery = {
      discoveredAt: '2026-01-01T00:00:00.000Z',
      slashCommands: [],
      mcpServers: [],
    };
    mkdirSync(path.dirname(discoveryPath), { recursive: true });
    await writeFile(discoveryPath, JSON.stringify({ version: 1, discovery }));
    let release = (): void => {};
    let started = (): void => {};
    const hydrationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    mockStalledDiscovery = {
      path: discoveryPath,
      started,
      wait: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    const hydrated = readWorkspaceWorktreesUnlocked(id);
    try {
      await hydrationStarted;
      const rows = await withPersonalProjectPreviewDeadline(
        readPersonalProjectPreviewRows,
        undefined,
        1_000,
      );
      expect(rows).toEqual([
        { workspaceId: id, name: 'Temporary project', kind: 'multi-repo' },
      ]);
    } finally {
      release();
      mockStalledDiscovery = undefined;
      // The v1 row reads back with its old ID as the display name and storage key.
      await expect(hydrated).resolves.toMatchObject({
        worktrees: [
          {
            displayName: worktree.id,
            storageKey: worktree.id,
            branchName: worktree.branchName,
            createdAt: worktree.createdAt,
            discovery,
          },
        ],
      });
      await flushPreferencesWrites();
    }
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
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired = (): void => {};
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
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

  // CAN-7316: a failed W5 startup handoff refuses every write for the
  // process's life. Provisioning there left a Cowork scaffold, failed every
  // listing, and trapped later launches' pre-flip backup.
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
      }),
    ]);
    await expect(checkCoworkExternalFolder(workspaceId)).rejects.toMatchObject(
      refusal,
    );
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
    await expect(checkCoworkExternalFolder(workspaceId)).rejects.toMatchObject(
      refusal,
    );
    expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma']);
    expect(await readFile(workEntries, 'utf8')).toBe(chatRegistry);
    expect(await readFile(manifest)).toEqual(damaged);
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
      // The save carried no pin: a deliberate clear of a known field.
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

    // Reordering is decided only by the daemon since CAN-9912 C1: its
    // unreadable-entry case is daemon-w5.test.ts "whole-order reorder".
  });
});

// CAN-5599: cleanup is part of the persisted index/manifest/list contract.
// A second store shares the real worker, not the deleting store's read cache.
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
    host = new W5CommitLogHost({
      root,
      dbPath: path.join(dir, 'w5/commit-log.sqlite'),
      workerEntry: path.join(
        __dirname,
        '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
      ),
    });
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
    let release = (): void => {};
    let started = (): void => {};
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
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
      // A definite refusal is abandonment: surviving metadata saves are admitted.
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

  it('failed temporary creation fences its old records through both selection routes at every failure stage', async () => {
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
      for (const stage of [
        'records-before',
        'records-after',
        'instructions',
        'agents',
        'index-before',
        'index-after',
      ] as const) {
        const revisionBefore = await host.revision({
          kind: 'workspace',
          workspaceId: 'a-b',
        });
        const restoreStageMocks: Array<() => void> = [];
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
              !failed &&
              (stage.startsWith('records')
                ? creating
                : stage.startsWith('index')
                  ? publishing
                  : false);
            if (shouldFail && stage.endsWith('before')) {
              failed = true;
              throw new Error('create unavailable');
            }
            const result = await commit(request);
            if (creating) captured.value = await peer.read(target);
            if (shouldFail && stage.endsWith('after')) {
              failed = true;
              throw new Error('create answer lost');
            }
            return result;
          });
          if (stage === 'instructions') {
            const fs = jest.requireMock<typeof FsPromises>('node:fs/promises');
            const write = fs.writeFile;
            const writeSpy = jest
              .spyOn(fs, 'writeFile')
              .mockImplementation((...args) =>
                typeof args[0] === 'string' && args[0].endsWith('CLAUDE.md')
                  ? Promise.reject(new Error('instructions unavailable'))
                  : write(...args),
              );
            restoreStageMocks.push(() => writeSpy.mockRestore());
          }
          if (stage === 'agents') {
            const agentsSpy = jest
              .spyOn(instructions, 'ensureAgentsMdSymlink')
              .mockRejectedValueOnce(new Error('instructions unavailable'));
            restoreStageMocks.push(() => agentsSpy.mockRestore());
          }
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
          expect({
            route,
            stage,
            revisionDelta:
              (await host.revision({ kind: 'workspace', workspaceId: 'a-b' })) -
              revisionBefore,
          }).toEqual({
            route,
            stage,
            revisionDelta:
              stage === 'records-before' ? 0 : stage === 'index-after' ? 4 : 2,
          });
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
          } else expect(stage).toBe('records-before');
          expect((await host.recoveryReport()).recoveryRequired).toEqual([]);
        } catch (error) {
          throw new Error(`Temporary create ${route}/${stage}`, {
            cause: error,
          });
        } finally {
          for (const restore of restoreStageMocks.reverse()) restore();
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
  const originalDataDir = process.env.CANOPY_DATA_DIR;
  let dataDir = '';

  function deferred<T = void>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  } {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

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

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'canopy-op-queue-'));
    process.env.CANOPY_DATA_DIR = dataDir;
    __resetSidebarItemsStateForTests();
    await writeAllSidebarItems([
      coworkItem(DEFAULT_COWORK_WORKSPACE_ID, 0),
      coworkItem('alpha', 1),
    ]);
  });

  afterEach(async () => {
    await settleDetachedWork();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    __resetSidebarItemsStateForTests();
    await rm(dataDir, { recursive: true, force: true });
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

    const registeredHandlers = new Map<
      string,
      Parameters<typeof ipcMain.handle>[1]
    >();
    const handleSpy = jest
      .spyOn(ipcMain, 'handle')
      .mockImplementation((channel, listener) => {
        registeredHandlers.set(channel, listener);
      });
    registerChatProjectHandlers({
      dispatcher: {
        instruction: () => Promise.reject(new Error('unexpected instruction')),
        query: () => Promise.reject(new Error('unexpected query')),
      },
      resolveCaller: () => {
        throw new Error('unexpected resolveCaller');
      },
    });
    const chatProjectListHandler = registeredHandlers.get(
      IPC_CHANNELS.chatProjectList,
    );
    expect(chatProjectListHandler).toBeDefined();
    const advisorReadHost = mainAdvisorChatReadHost({
      chatId: 'advisor-test',
      readUiState: () => Promise.resolve(null),
    });

    const writeEntered = deferred();
    const releaseWrite = deferred();
    const blockedWrite = serializeChatProjectOperation(async () => {
      writeEntered.resolve(undefined);
      await releaseWrite.promise;
    });
    await writeEntered.promise;

    try {
      const invokeListIds = async (): Promise<string[]> => {
        if (!chatProjectListHandler) {
          throw new Error('chat-project:list handler was not registered');
        }
        const raw: unknown = await Reflect.apply(
          chatProjectListHandler,
          undefined,
          [{ sender: { id: 1 } }],
        );
        if (
          typeof raw !== 'object' ||
          raw === null ||
          !('projects' in raw) ||
          !Array.isArray(raw.projects)
        ) {
          throw new Error('Unexpected chat-project:list response');
        }
        return raw.projects.map((project: unknown) => {
          if (
            typeof project !== 'object' ||
            project === null ||
            !('id' in project) ||
            typeof project.id !== 'string'
          ) {
            throw new Error('Unexpected chat project entry');
          }
          return project.id;
        });
      };
      const listedIds = await raceTimeout(invokeListIds(), 2000);
      expect(listedIds).toEqual([DEFAULT_COWORK_WORKSPACE_ID, 'alpha']);

      const advisorProjects = await raceTimeout(
        advisorReadHost.listChatProjects(),
        2000,
      );
      expect(advisorProjects).not.toBe('timed_out');
      if (advisorProjects !== 'timed_out') {
        expect(advisorProjects.map((project) => project.id)).toEqual([
          DEFAULT_COWORK_WORKSPACE_ID,
          'alpha',
        ]);
      }

      const groups = await raceTimeout(
        sidebarItemGroupsService.list({ workspaceLocalId: 'alpha' }),
        2000,
      );
      expect(groups).not.toBe('timed_out');
      if (groups !== 'timed_out') {
        expect(groups).toHaveLength(1);
        expect(groups[0]?.memberIds).toEqual(['entry-1']);
      }

      const described = await raceTimeout(
        sidebarItemGroupsService.describe({ workspaceLocalId: 'alpha' }),
        2000,
      );
      expect(described).not.toBe('timed_out');
      if (described !== 'timed_out') {
        expect(described).toHaveLength(1);
        expect(described[0]?.memberIds).toEqual(['entry-1']);
      }

      const listedItems = await raceTimeout(
        sidebarItemGroupsService.listItems({
          scope: { workspaceLocalId: 'alpha' },
          groupId: 'grp-00000000-0000-4000-8000-000000000001',
        }),
        2000,
      );
      expect(listedItems).not.toBe('timed_out');
      if (listedItems !== 'timed_out') {
        expect(listedItems.items.map((item) => item.id)).toEqual(['entry-1']);
      }

      // Pure reads normalize in memory without reconciling or rewriting disk.
      expect(await readFile(groupsPath, 'utf8')).toBe(staleSidecar);
    } finally {
      handleSpy.mockRestore();
      releaseWrite.resolve(undefined);
      await blockedWrite;
    }
  });
});

// CAN-9912 C1: `core.workspace.update` and `core.workspace.reorder` are
// decided only by the daemon. A window's or Remote Control bridge's save
// (Ruling 19:32 R1), the projects save's whole order (schema revision 2) and
// a wire caller's keyed call are sent on main's session; nothing runs in
// process, so an unreachable daemon, one that doesn't offer the operation or
// revision, or a lost answer leaves the index as it was.
describe('workspace metadata decided only by the daemon (CAN-9912 C1)', () => {
  let dataDir: string;
  let originalDataDir: string | undefined;
  let unregister: (() => void) | undefined;
  const window: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };
  const bridge = remoteBridgeCaller(
    { controllerDeviceId: 'phone', bridgeId: 7 },
    [],
  );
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

  /** The IPC projection; its dispatcher must never be reached. */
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

  function payload(error: unknown): unknown {
    return error instanceof CanopyOperationError ? error.payload : error;
  }

  beforeEach(async () => {
    __resetSidebarItemsStateForTests();
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'canopy-c1-'));
    process.env.CANOPY_DATA_DIR = dataDir;
    await writeAllSidebarItems(
      ['alpha', 'beta', 'gamma'].map((id, order) => coworkItem(id, order)),
    );
  });

  afterEach(async () => {
    unregister?.();
    unregister = undefined;
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    __resetSidebarItemsStateForTests();
    await rm(dataDir, { recursive: true, force: true });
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
    // A fresh key per save.
    expect(new Set(sent.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(
      sent.length,
    );
    // Only a Cowork save names a required kind (CAN-10226).
    for (const { params } of sent)
      expect(params).not.toHaveProperty('requireKind');
    // An empty whole order has no slot to fill: nothing is sent.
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
    // Only legacy ids named: nothing to move, nothing sent.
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
    // Coded on the IPC path, so it presents Restart app (CAN-10226).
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

    // A daemon that predates revision 2 is never sent the whole order.
    sent = daemon({ reorderRevision: 1 });
    await expect(
      commands(window).saveWorkspaceOrder(['beta', 'alpha']),
    ).rejects.toMatchObject({ payload: unserved });
    expect(sent).toEqual([]);

    // Nor a forwarded wire call's `requireKind` (CAN-10226), never resent
    // without it; the wire's own payload carries no main code.
    sent = daemon({ updateRevision: 1 });
    const wire = await sendWorkspaceUpdate({
      workspaceId: 'alpha',
      requireKind: 'cowork',
      patch: { name: 'Renamed' },
      idempotencyKey: forwardedIdempotencyKey(
        { principalId: 'local-desktop-renderer:main' },
        'relay-key',
      ),
    }).catch((error: unknown) => error);
    expect(payload(wire)).toMatchObject({
      kind: 'capability_unavailable',
      message:
        "Couldn't save this project change with this background service. Update the app and try again.",
      retry: { kind: 'never' },
    });
    expect(payload(wire)).not.toHaveProperty('code');
    expect(sent).toEqual([]);

    // Main's own admission still runs first: a caller that is neither a
    // window nor a bridge, and a read-only scope, are refused before a send.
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

  // project:save-default-plugins and workspace:save-default-plugins pass the
  // window's saveMetadata to saveDefaultPluginsAndVisibility: the plugins
  // change (core.workspace.plugins.update) lands first, then Always show is
  // core.workspace.update, decided only by the daemon.
  it('project:save-default-plugins and workspace:save-default-plugins send Always show to the daemon after the plugins change', async () => {
    const sent = daemon();
    const order: string[] = [];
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
      () => {
        order.push('core.workspace.plugins.update');
        return Promise.resolve({} as never);
      },
      async (update) => {
        await commands(window).saveMetadata(update);
        order.push(sent.at(-1)?.operation ?? 'none');
      },
    );
    expect(order).toEqual([
      'core.workspace.plugins.update',
      'core.workspace.update',
    ]);
    expect(sent.map(({ params }) => params)).toEqual([
      expect.objectContaining({
        workspaceId: 'alpha',
        patch: { alwaysShow: false },
      }),
    ]);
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

  it('sends nothing for a metadata save with no field, as the in-process command answered it', async () => {
    const sent = daemon();
    await commands(bridge).saveMetadata({
      workspaceId: 'alpha',
      patch: {},
      source: 'desktop_canopy_client',
    });
    expect(sent).toEqual([]);
    // A name the wire can't carry is refused, untyped, with nothing sent.
    await expect(
      commands(window).saveMetadata({
        workspaceId: 'alpha',
        patch: { name: 'n'.repeat(257) },
        source: 'desktop_canopy_client',
      }),
    ).rejects.toThrow('Project names can be at most 256 characters.');
    expect(sent).toEqual([]);
  });

  it("keeps the daemon's requestInProgress answer for a forwarded keyed retry", async () => {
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
    const forwarded = forwardedIdempotencyKey(
      { principalId: 'local-desktop-renderer:main' },
      'relay-key',
    );
    const busy = await sendWorkspaceReorder({
      workspaceOrder: ['beta', 'alpha'],
      idempotencyKey: forwarded,
    }).catch((error: unknown) => error);
    expect(payload(busy)).toMatchObject({
      code: 'core.workspace.requestInProgress',
      retry: { kind: 'same_idempotency_key' },
    });
    // The outcome is unknown, so main still refreshes as after a lost answer.
    expect(mayHaveBeenSaved(busy)).toBe(true);
  });

  it('refuses a lost answer as "may have been saved", keyed by the caller', async () => {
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
    // Main's own code, so the IPC boundary presents the refresh-first copy.
    expect(payload(lost)).toMatchObject({
      kind: 'unavailable',
      code: WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE,
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });

    // A wire caller's own key, scoped to its principal, is resent as is, so
    // its same-key retry replays the daemon's decision.
    const forwarded = forwardedIdempotencyKey(
      { principalId: 'local-desktop-renderer:main' },
      'relay-key',
    );
    expect(forwarded).not.toBe(
      forwardedIdempotencyKey({ principalId: 'agent:1' }, 'relay-key'),
    );
    const keyed = await sendWorkspaceReorder({
      workspaceOrder: ['beta', 'alpha'],
      idempotencyKey: forwarded,
    }).catch((error: unknown) => error);
    expect(payload(keyed)).toMatchObject({
      kind: 'unavailable',
      details: { idempotencyKey: forwarded },
      retry: { kind: 'same_idempotency_key' },
    });
    // The wire's own payload: its declared codes don't list main's.
    expect(payload(keyed)).not.toHaveProperty('code');
    const sent = daemon();
    await sendWorkspaceUpdate({
      workspaceId: 'alpha',
      patch: { name: 'Renamed' },
      idempotencyKey: forwarded,
    });
    expect(sent.map(({ idempotencyKey }) => idempotencyKey)).toEqual([
      forwarded,
    ]);
  });
  // CAN-10226: chat-project:update's name, color and Always show are
  // core.workspace.update, decided only by the daemon for a window and a
  // Remote Control bridge alike. Its Cowork settings land first, and its
  // explicit default plugins are core.workspace.plugins.update, last, also
  // decided only by the daemon (CAN-10263).
  describe('chat-project:update presentation (CAN-10226)', () => {
    const windowSender = { id: 1, isDestroyed: (): boolean => false };
    const bridgeSender = { id: 7, isDestroyed: (): boolean => false };
    const agentSender = { id: 9, isDestroyed: (): boolean => false };
    const plugins = { collectionIds: [], skillRefs: [], pluginRefs: [] };
    let unregisterSettings: (() => void) | undefined;

    type Update = (
      sender: typeof windowSender,
      request: Record<string, unknown>,
    ) => Promise<unknown>;

    /** The registered handler; its dispatcher is never reached. */
    function chatProjectUpdate(): Update {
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
              ? bridge
              : event.sender.id === agentSender.id
                ? {
                    ...window,
                    principalId: 'agent:1',
                    clientInstanceId: 'agent:1',
                  }
                : window,
        });
      } finally {
        handle.mockRestore();
      }
      const handler = handlers.get(IPC_CHANNELS.chatProjectUpdate);
      if (!handler) throw new Error('chat-project:update was not registered');
      return async (sender, request): Promise<unknown> => {
        const answer: unknown = await Reflect.apply(handler, undefined, [
          { sender },
          request,
        ]);
        return answer;
      };
    }

    /**
     * A fake daemon for the Cowork settings and default plugins parts; it
     * writes nothing. `plugins` records each plugins send's params.
     */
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

    /**
     * The IPC rejection of a save that may have committed a part: coded, so
     * it presents the refresh-first copy, never `app.unexpected`.
     */
    function expectMaybeSaved(error: unknown): void {
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toContain(
        'This project change may have been saved. Check the project before trying again.',
      );
      expect(decoded(error)?.operationFailure).toEqual({
        status: 'unavailable',
        code: WORKSPACE_METADATA_OUTCOME_UNKNOWN_CODE,
        retry: { kind: 'after_refresh', resource: 'workspaces' },
      });
      expect(decoded(error)?.appError).toMatchObject({
        code: 'external.project_change_maybe_saved',
        copy: {
          title: 'This project change may have been saved.',
          description: 'Check the project before trying again.',
        },
      });
    }

    // The plugins part reads its preimage through a captured W5 view.
    let host: W5CommitLogHost | undefined;

    beforeEach(() => {
      mkdirSync(path.dirname(getWorkspaceConfigPath('alpha')), {
        recursive: true,
      });
      writeFileSync(
        getWorkspaceConfigPath('alpha'),
        JSON.stringify({ version: 1, type: 'cowork' }),
      );
      const started = new W5CommitLogHost({
        root: path.join(dataDir, 'workspaces'),
        dbPath: path.join(dataDir, 'w5/commit-log.sqlite'),
        workerEntry: path.join(
          __dirname,
          '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
        ),
      });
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

    it('sends a rename, recolor and Always show from a window or a bridge, with nothing in process', async () => {
      const sent = daemon();
      const update = chatProjectUpdate();
      const before = records();
      const longName = 'n'.repeat(300);
      // Every color and name the Cowork settings save always stored.
      const saves = [
        { name: '  Renamed  ', color: '#7C3AED', alwaysShow: true },
        { color: '#7c3aed' },
        { color: 'purple' },
        { color: '' },
        { name: longName, alwaysShow: false },
      ];
      for (const sender of [windowSender, bridgeSender])
        for (const save of saves)
          await update(sender, { projectId: 'alpha', ...save });
      expect(sent.map(({ operation }) => operation)).toEqual(
        Array.from({ length: 10 }, () => 'core.workspace.update'),
      );
      const patches = [
        { name: 'Renamed', color: '#7C3AED', alwaysShow: true },
        { color: '#7c3aed' },
        { color: 'purple' },
        { color: '' },
        { name: longName, alwaysShow: false },
      ];
      expect(
        sent.map(({ params }) =>
          params !== null &&
          typeof params === 'object' &&
          'workspaceId' in params &&
          'patch' in params
            ? { workspaceId: params.workspaceId, patch: params.patch }
            : params,
        ),
      ).toEqual(
        [...patches, ...patches].map((patch) => ({
          workspaceId: 'alpha',
          patch,
        })),
      );
      // The daemon refuses a project that isn't Cowork, as the Cowork writer did.
      for (const { params } of sent)
        expect(params).toMatchObject({ requireKind: 'cowork' });
      expect(records()).toEqual(before);
    });

    it('refuses a save aimed at a project that is not Cowork, with nothing written', async () => {
      const update = chatProjectUpdate();
      const settingsSent: string[] = [];
      settingsDaemon(settingsSent);
      // The hosted module's answer to a code project under `requireKind`.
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
      // The first part refused: no settings, and no plugins written after it.
      expect(settingsSent).toEqual([]);
      expect(records()).toEqual(before);
    });

    it('saves settings, then the presentation, then the explicit default plugins', async () => {
      const update = chatProjectUpdate();
      const before = records();
      // A bridge's settings part still runs in process (CAN-9913 S1b), so
      // the mixed save is a window's; the bridge's plugins are below.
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
        // CAN-10263: decided only by the daemon, never written in process.
        expect(pluginsSent).toEqual([
          expect.objectContaining({
            workspaceId: 'alpha',
            change: { kind: 'setDefaults', defaultPluginSelections: plugins },
          }),
        ]);
      }
      expect(records()).toEqual(before);
    });

    // CAN-10263: the MCP defaults editor and the agent action send only
    // explicit defaults; the daemon decides them for a window and a bridge.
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
              // The legacy collection alias and an account ref main can't
              // resolve are stored as the in-process writer stored them.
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
        // Chats are normalized once per save, against the replaced defaults.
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

      // A daemon without the operation, or a host that isn't selected: the
      // same coded refusal as an unserved presentation, never in process.
      for (const options of [
        { pluginsOffered: false },
        { platform: null },
      ] as const) {
        const order: string[] = [];
        settingsDaemon(order, options);
        for (const sender of [windowSender, bridgeSender]) {
          const unserved = await update(sender, pluginsOnly).catch(
            (error: unknown) => error,
          );
          expect(String(unserved)).toContain(
            "Couldn't save this project change with this background service. Restart the app and try again.",
          );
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
        expect(order).toEqual([]);
      }

      // No route registered: refused before the send, presented as the
      // outage; a mixed save refuses before its settings part writes.
      unregisterSettings?.();
      unregisterSettings = undefined;
      for (const sender of [windowSender, bridgeSender]) {
        const unrouted = await update(sender, pluginsOnly).catch(
          (error: unknown) => error,
        );
        expect(String(unrouted)).toContain(
          "Couldn't save this project change because the background service isn't ready. Try again.",
        );
        expect(decoded(unrouted)?.appError).toMatchObject({
          code: 'external.background_service_unavailable',
        });
      }

      // A latched daemon: the outage, with nothing sent. Main holds no key,
      // so the refusal asks for the same request again.
      const latched: string[] = [];
      settingsDaemon(latched, { reachable: false });
      const outage = await update(windowSender, pluginsOnly).catch(
        (error: unknown) => error,
      );
      expect(decoded(outage)?.appError).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(decoded(outage)?.operationFailure).toEqual({
        status: 'unavailable',
        retry: { kind: 'same_request' },
        effects: 'none',
      });
      expect(latched).toEqual([]);

      // Neither a window nor a bridge, as the presentation part refuses one.
      const order: string[] = [];
      settingsDaemon(order);
      await expect(update(agentSender, pluginsOnly)).rejects.toThrow(
        "This project change can't be made from here.",
      );
      // A read-only scope, from either client.
      for (const sender of [windowSender, bridgeSender])
        await expect(
          update(sender, {
            projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            defaultPluginSelections: plugins,
          }),
        ).rejects.toThrow(READ_ONLY_SCOPE_ERROR);
      expect(order).toEqual([]);

      // A manifest that isn't Cowork: refused not-found before the send.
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

      // No Cowork index row (missing, or a code project's), as the
      // in-process Cowork writer refused: not found before chats normalize.
      // A row this version can't read leaves the index unavailable, the
      // in-process writer's refusal.
      const normalizedFor: string[] = [];
      setBeforeProjectPluginDefaultsChangeHandler((workspaceId) => {
        normalizedFor.push(workspaceId);
        return Promise.resolve();
      });
      try {
        const index = await readIndexDocument();
        const notFound = 'Project alpha not found.';
        for (const [workspaces, refusal] of [
          [index.workspaces.filter((entry) => entry.id !== 'alpha'), notFound],
          [
            index.workspaces.map((entry) =>
              entry.id === 'alpha'
                ? { ...entry, type: 'multi-repo', repos: [] }
                : entry,
            ),
            notFound,
          ],
          [
            index.workspaces.map((entry) =>
              entry.id === 'alpha' ? { ...entry, type: 'notebook' } : entry,
            ),
            'The workspace index is unavailable',
          ],
        ] as const) {
          writeFileSync(
            getWorkspaceIndexFilePath(),
            JSON.stringify({ ...index, workspaces }),
          );
          const unindexed = records();
          for (const sender of [windowSender, bridgeSender]) {
            const refused = await update(sender, pluginsOnly).catch(
              (error: unknown) => error,
            );
            expect(String(refused)).toContain(refusal);
            expect(mayHaveBeenSaved(refused)).toBe(false);
          }
          expect(order).toEqual([]);
          expect(normalizedFor).toEqual([]);
          expect(records()).toEqual(unindexed);
        }
      } finally {
        setBeforeProjectPluginDefaultsChangeHandler(undefined);
        writeFileSync(getWorkspaceIndexFilePath(), before.index);
      }
      expect(records()).toEqual(before);

      // Main's own reads (the project list, then the project's file for the
      // preimage) can't reach the daemon (the record port's health latch),
      // or find it busy: the save's own outage and busy refusals, with
      // nothing sent and nothing reconciled, never `app.unexpected`.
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
            let manifestCaptures = 0;
            const captureRefused: typeof store = {
              ...store,
              capture: (request) => {
                if (!request.files.some((file) => file.kind === 'manifest'))
                  throw new Error('Expected a manifest capture');
                manifestCaptures += 1;
                return Promise.reject(unserved);
              },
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
              for (const sender of [windowSender, bridgeSender]) {
                const refused = await update(sender, pluginsOnly).catch(
                  (error: unknown) => error,
                );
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
            expect(manifestCaptures).toBe(read === 'index' ? 0 : 2);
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
      // As the daemon does: a known key replays its receipt before any
      // check; a new key is refused if the manifest changed since its
      // preimage, else writes its defaults. `lose` drops the reply after;
      // `meanwhile` is another writer's edit just before the decision.
      const receipts = new Set<string>();
      let lose = false;
      let meanwhile: (() => void) | undefined;
      // Stands in for production's afterSave plus the commit-event
      // reconcile (CAN-10387): one plugin-layer mark and reconcile per sent
      // save, never another in the Cowork wrapper.
      const afterSaves: string[] = [];
      const commitEventReconcile =
        pluginDefaultsLayer.reconcileManifestPluginDefaults;
      const wrapperReconciles = jest.spyOn(
        pluginDefaultsLayer,
        'reconcileManifestPluginDefaults',
      );
      settingsDaemon(order, {
        afterSave: async ({ workspaceId }) => {
          afterSaves.push(workspaceId);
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
        collectionIds: [id],
        skillRefs: [],
        pluginRefs: [],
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
        // (a) The lost reply landed. The resend is a new save under a fresh
        // key, against the defaults it already left: still stored, and its
        // chats aren't normalized again.
        lose = true;
        const lost = await update(windowSender, save('picked')).catch(
          (error: unknown) => error,
        );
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
        expect(afterSaves).toEqual(['alpha', 'alpha']);
        expect(wrapperReconciles).not.toHaveBeenCalled();

        // (b) Lost again, then another writer (a Cowork preset change, or a
        // recommended connector's add) replaced the defaults before the
        // resend. No receipt of the first key can be replayed: the resend's
        // fresh key and preimage of the new bytes store the selection.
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
        expect(afterSaves).toHaveLength(4);
        expect(wrapperReconciles).not.toHaveBeenCalled();

        // (c) Another writer edits the manifest between the preimage and the
        // daemon's decision: refused refresh-first, nothing of it stored;
        // the same request made again then saves.
        meanwhile = (): void => storeDefaults(selections('raced'));
        const conflict = await update(windowSender, save('third')).catch(
          (error: unknown) => error,
        );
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
        wrapperReconciles.mockRestore();
        setBeforeProjectPluginDefaultsChangeHandler(undefined);
      }
    });

    it('refuses an outage at the first part with nothing written', async () => {
      const update = chatProjectUpdate();
      const before = records();

      // A settings-first save fails at the Cowork settings route, whose
      // outage payload is CAN-9913 S1a's: no presentation is sent after it.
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

      // A presentation-only save, from either client.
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

      // The presentation's answer is lost after the settings committed.
      daemon({
        answer: () => {
          throw new Error('socket closed');
        },
      });
      const lost = await update(windowSender, {
        projectId: 'alpha',
        description: 'Notes',
        color: '#7C3AED',
      }).catch((error: unknown) => error);
      expectMaybeSaved(lost);

      // A refusal of the presentation after the settings committed.
      daemon({
        answer: () => {
          throw new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'Invalid project color.',
            details: { reason: 'invalid-patch' },
            retry: { kind: 'never' },
          });
        },
      });
      const refused = await update(windowSender, {
        projectId: 'alpha',
        description: 'Notes',
        color: '#7C3AED',
      }).catch((error: unknown) => error);
      expectMaybeSaved(refused);
      expect(settingsSent).toEqual([
        'core.workspace.cowork.update',
        'core.workspace.cowork.update',
      ]);

      // The plugins part's answer is lost after the presentation landed.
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

      // A daemon that doesn't serve the save, and an older daemon (before
      // revision 2), which is never sent it without its Cowork kind check:
      // coded, so it presents Restart app, never as a defect.
      for (const options of [{ offered: [] }, { updateRevision: 1 }]) {
        const sent = daemon(options);
        for (const sender of [windowSender, bridgeSender]) {
          const unserved = await update(sender, {
            projectId: 'alpha',
            name: 'Renamed',
            alwaysShow: true,
          }).catch((error: unknown) => error);
          expect(String(unserved)).toContain(
            "Couldn't save this project change with this background service. Restart the app and try again.",
          );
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
      // A code project's save still reaches the older daemon.
      let sent = daemon({ updateRevision: 1 });
      await commands(window).saveMetadata({
        workspaceId: 'alpha',
        patch: { pinned: true },
        source: 'desktop_canopy_client',
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.params).not.toHaveProperty('requireKind');

      // No route installed: admitted before the settings part writes.
      unregister?.();
      unregister = undefined;
      await expect(update(windowSender, mixed)).rejects.toThrow(
        "Couldn't save this project change because the background service isn't ready. Try again.",
      );
      expect(settingsSent).toEqual([]);

      // Neither a window nor a bridge: refused before the settings part.
      sent = daemon();
      await expect(update(agentSender, mixed)).rejects.toThrow(
        "This project change can't be made from here.",
      );
      expect(sent).toEqual([]);
      expect(settingsSent).toEqual([]);

      // A read-only scope, from either client.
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

  // CAN-9912 L6 S2: a window's chat-project:create is decided by the daemon's
  // core.workspace.create, which writes the index entry and manifest; main
  // scaffolds the managed home after. Anything the route keeps in process is
  // created as before, and an outage or lost reply writes nothing in main.
  describe('chat-project:create (CAN-9912 L6 S2)', () => {
    const windowSender = { id: 1, isDestroyed: (): boolean => false };
    const bridgeSender = { id: 7, isDestroyed: (): boolean => false };
    let unregisterSettings: (() => void) | undefined;
    /** What the route's afterSave was handed, per send. */
    const saves: unknown[] = [];

    type Create = (
      sender: typeof windowSender,
      name: string,
      submissionId?: string,
    ) => Promise<{ project: { id: string; name: string } }>;

    function chatProjectCreate(): Create {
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
            event.sender.id === bridgeSender.id ? bridge : window,
        });
      } finally {
        handle.mockRestore();
      }
      const handler = handlers.get(IPC_CHANNELS.chatProjectCreate);
      if (!handler) throw new Error('chat-project:create was not registered');
      return async (sender, name, submissionId) =>
        (await Reflect.apply(handler, undefined, [
          { sender },
          { name, ...(submissionId !== undefined && { submissionId }) },
        ])) as {
          project: { id: string; name: string };
        };
    }

    /** A fake daemon whose create writes the records as the W5 host does. */
    function createDaemon(
      options: {
        readonly offered?: boolean;
        /** The create revision the daemon advertises (default 3). */
        readonly revision?: number;
        readonly unreachable?: boolean;
        /** The connection refuses the session (no room, a recovery hold). */
        readonly refusedSession?: boolean;
        /** The daemon refuses the call before deciding. */
        readonly refuse?: boolean;
        /** The daemon answers with a lapsed-lease refusal before dispatch. */
        readonly lapsedLease?: boolean;
        /** The daemon control plane refuses with in-flight cap before dispatch. */
        readonly controlPlaneBusy?: boolean;
        /** The daemon answers that the receipt has expired. */
        readonly outcomeExpired?: boolean;
        /** Override the creationToken echoed in the daemon reply (`null` omits it). */
        readonly replyToken?: string | null;
        /** Each call waits for this before the daemon decides. */
        readonly gate?: Promise<void>;
        /** Each session waits for this before it opens. */
        readonly sessionGate?: Promise<void>;
        /** The session proxy refuses the call before forwarding it. */
        readonly preForward?: boolean;
        /** Opening the session is cancelled before anything is forwarded. */
        readonly preForwardSession?: boolean;
        /** The reply is lost after the records were committed. */
        readonly lost?: boolean;
        /** Only the first reply is lost; a resend replays the receipt. */
        readonly lostOnce?: boolean;
        /** The id the daemon allocates; `writes: false` commits nothing. */
        readonly workspaceId?: string;
        readonly writes?: boolean;
      } = {},
    ): { operation: string; params: unknown; key: unknown }[] & {
      /** The projects the daemon committed, by id and name. */
      readonly rows: { id: string; name: string }[];
      /** One entry per session the route asked for. */
      readonly opened: number[];
    } {
      const opened: number[] = [];
      const sent: { operation: string; params: unknown; key: unknown }[] = [];
      const rows: { id: string; name: string }[] = [];
      /** Each key's receipt: a resent key replays it, writing nothing. */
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
                        // The lowest free id, as the W5 host allocates it.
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

    /** The renderer's decoded rejection envelope for a create failure. */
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

    /** The renderer's decoded presentation of a create's rejection. */
    function presented(error: unknown): unknown {
      const appError = decodedCreate(error)?.appError;
      return typeof appError === 'object' &&
        appError !== null &&
        'code' in appError
        ? appError.code
        : undefined;
    }

    /** Yields to pending work until `ready` holds. */
    async function waitFor(ready: () => boolean): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (!ready()) {
        if (Date.now() > deadline) throw new Error('Timed out waiting');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }

    /** The token a create sent, from its recorded params. */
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

    it("sends a window's create, scaffolds the home main owns and lifts the Work Entry fence, writing no record in process", async () => {
      const sent = createDaemon();
      // Pre-retire `notes` (as a prior deletion does): create must lift the fence.
      mkdirSync(path.dirname(getWorkspaceWorkEntriesFilePath('notes')), {
        recursive: true,
      });
      await workEntryRepository.retire('notes');
      await retireWorkEntryRegistryDurably('notes');
      expect(
        existsSync(
          workEntryRegistryRetiredPath(
            getWorkspaceWorkEntriesFilePath('notes'),
          ),
        ),
      ).toBe(true);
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
      // The route's afterSave (the index's cache invalidation) ran once.
      expect(saves).toEqual([
        { operation: 'core.workspace.create', workspaceId: '' },
      ]);
      // Only the daemon's entry: main allocated and wrote none of its own.
      expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'notes']);
      const home = getWorkspaceHomeDir('notes');
      expect(await readFile(path.join(home, 'CLAUDE.md'), 'utf8')).not.toBe('');
      expect(await readdir(home)).toEqual(
        expect.arrayContaining(['AGENTS.md', 'CLAUDE.md']),
      );
      // Durable Work Entry retirement fence is lifted.
      expect(
        existsSync(
          workEntryRegistryRetiredPath(
            getWorkspaceWorkEntriesFilePath('notes'),
          ),
        ),
      ).toBe(false);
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

      // A daemon without revision 3 can't keep the creation token.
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
      expect(String(outage)).not.toContain('may have been saved');
      expect(presented(outage)).toBe('external.background_service_unavailable');
      expect(sent).toHaveLength(0);
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);

      // Committed, then the reply was lost: main writes nothing of its own.
      sent = createDaemon({ lost: true });
      const lost = await create(windowSender, 'Notes').catch(
        (error: unknown) => error,
      );
      expect(String(lost)).toContain(
        'This project change may have been saved. Check the project before trying again.',
      );
      expect(presented(lost)).toBe('external.project_change_maybe_saved');
      expect(sent).toHaveLength(1);
      expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'notes']);

      // A reply naming a project main can't read back: may have been saved.
      sent = createDaemon({ workspaceId: 'ghost', writes: false });
      const unread = await create(windowSender, 'Ghost').catch(
        (error: unknown) => error,
      );
      expect(presented(unread)).toBe('external.project_change_maybe_saved');
      expect(sent).toHaveLength(1);
      // Nothing is written under an id main couldn't read back.
      expect(
        await readdir(getWorkspaceHomeDir('ghost')).catch(() => null),
      ).toBeNull();
    });

    it('replays a failed submission under its submissionId, while a new submission or unkeyed call creates a fresh project', async () => {
      const sent = createDaemon({ lostOnce: true });
      const create = chatProjectCreate();
      const firstSubmission = randomUUID();
      await expect(
        create(windowSender, 'Notes', firstSubmission),
      ).rejects.toThrow('This project change may have been saved.');
      // A deliberate second create with the same name carries a new submissionId:
      // it mints a fresh key and token and creates a second project, never
      // replaying the first submission's receipt.
      const deliberateSecond = await create(
        windowSender,
        'Notes',
        randomUUID(),
      );
      expect(deliberateSecond.project.id).toBe('notes-2');
      expect(sent).toHaveLength(2);
      expect(sent[1]?.key).not.toBe(sent[0]?.key);
      expect(tokenOf(sent[1])).not.toBe(tokenOf(sent[0]));
      // Retrying the original failed submission replays its receipt and
      // completes main's effects on `notes`.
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
      // Settled: even reusing the same submissionId now starts a new create.
      const third = await create(windowSender, 'Notes', firstSubmission);
      expect(sent).toHaveLength(4);
      expect(sent[3]?.key).not.toBe(sent[0]?.key);
      expect(tokenOf(sent[3])).not.toBe(tokenOf(sent[0]));
      expect(third.project.id).toBe('notes-3');

      // Omitting submissionId retains no key across calls: a lost reply is
      // followed by a fresh create rather than replaying by (window, name).
      const unkeyed = createDaemon({ lostOnce: true, workspaceId: 'plain' });
      await expect(create(windowSender, 'Plain')).rejects.toThrow(
        'This project change may have been saved.',
      );
      const plainSecond = await create(windowSender, 'Plain');
      expect(unkeyed).toHaveLength(2);
      expect(unkeyed[1]?.key).not.toBe(unkeyed[0]?.key);
      expect(plainSecond.project.id).toBe('plain-2');
    });

    it('rejects an invalid submissionId, non-string name, or name over 512 characters as input.not_accepted without sending or falling back in process', async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      const before = await readFile(getWorkspaceIndexFilePath());
      const badSub = await create(windowSender, 'Notes', 'not-a-uuid').catch(
        (error: unknown) => error,
      );
      expect(String(badSub)).toContain('Invalid project creation request.');
      expect(presented(badSub)).toBe('input.not_accepted');
      const tooLong = await create(
        windowSender,
        'a'.repeat(513),
        randomUUID(),
      ).catch((error: unknown) => error);
      expect(String(tooLong)).toContain(
        'Project name must be 512 characters or fewer.',
      );
      expect(presented(tooLong)).toBe('input.not_accepted');
      const nonString = await create(
        windowSender,
        123 as unknown as string,
      ).catch((error: unknown) => error);
      expect(String(nonString)).toContain('Project name is required.');
      expect(presented(nonString)).toBe('input.not_accepted');
      expect(sent).toHaveLength(0);
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);
    });

    it('propagates a failed durable Work Entry activation as may have been saved and keeps the key for replay', async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      mkdirSync(path.dirname(getWorkspaceWorkEntriesFilePath('notes')), {
        recursive: true,
      });
      await workEntryRepository.retire('notes');
      await retireWorkEntryRegistryDurably('notes');
      const failOnce = jest
        .spyOn(workEntryRepositoryModule, 'activateWorkEntryRegistryDurably')
        .mockRejectedValueOnce(new Error('EACCES: busy'));
      try {
        const failed = await create(windowSender, 'Notes', submissionId).catch(
          (error: unknown) => error,
        );
        expect(presented(failed)).toBe('external.project_change_maybe_saved');
        expect(
          existsSync(
            workEntryRegistryRetiredPath(
              getWorkspaceWorkEntriesFilePath('notes'),
            ),
          ),
        ).toBe(true);
      } finally {
        failOnce.mockRestore();
      }
      // Retry with the same submissionId replays the daemon receipt and finishes activation.
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
      expect(
        existsSync(
          workEntryRegistryRetiredPath(
            getWorkspaceWorkEntriesFilePath('notes'),
          ),
        ),
      ).toBe(false);
    });

    it('releases the key of a create whose project was deleted before the resend, and never falls back in process while one is held', async () => {
      let sent = createDaemon({ lostOnce: true });
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      await expect(create(windowSender, 'Notes', submissionId)).rejects.toThrow(
        'This project change may have been saved.',
      );
      // The person found the project and deleted it before resending.
      sent.rows.length = 0;
      await writeAllSidebarItems(
        ['alpha', 'beta', 'gamma'].map((id, order) => coworkItem(id, order)),
      );
      const gone = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(gone)).toBe('external.project_change_maybe_saved');
      expect(sent[1]?.key).toBe(sent[0]?.key);
      const again = await create(windowSender, 'Notes', submissionId);
      expect(sent[2]?.key).not.toBe(sent[0]?.key);
      expect(again.project.id).toBe('notes');

      // Lost again, then the daemon stops offering the create: the held key
      // is refused, never created a second time in process.
      const offer: { offered?: boolean; lostOnce: boolean } = {
        lostOnce: true,
      };
      sent = createDaemon(offer);
      const heldSubmission = randomUUID();
      await expect(
        create(windowSender, 'Held', heldSubmission),
      ).rejects.toThrow('This project change may have been saved.');
      const before = await readIndexIds();
      offer.offered = false;
      const unoffered = await create(
        windowSender,
        'Held',
        heldSubmission,
      ).catch((error: unknown) => error);
      expect(presented(unoffered)).toBe('external.project_change_maybe_saved');
      expect(sent).toHaveLength(1);
      expect(await readIndexIds()).toEqual(before);
    });

    it("never adopts a project deleted and re-created under the held create's id", async () => {
      const sent = createDaemon({ lostOnce: true });
      const create = chatProjectCreate();
      const firstSubmission = randomUUID();
      await expect(
        create(windowSender, 'Notes', firstSubmission),
      ).rejects.toThrow('This project change may have been saved.');
      // Deleted, then another create takes the same id (`Notes!` has the
      // same slug).
      sent.rows.length = 0;
      await writeAllSidebarItems(
        ['alpha', 'beta', 'gamma'].map((id, order) => coworkItem(id, order)),
      );
      const other = await create(windowSender, 'Notes!', randomUUID());
      expect(other.project.id).toBe('notes');
      const home = getWorkspaceHomeDir('notes');
      await rm(home, { recursive: true, force: true });
      mkdirSync(path.dirname(getWorkspaceWorkEntriesFilePath('notes')), {
        recursive: true,
      });
      await workEntryRepository.retire('notes');
      await retireWorkEntryRegistryDurably('notes');
      // The first submission's resend replays its own receipt for `notes`,
      // whose manifest now keeps the other creation's token: not this project.
      const replay = await create(windowSender, 'Notes', firstSubmission).catch(
        (error: unknown) => error,
      );
      expect(presented(replay)).toBe('external.project_change_maybe_saved');
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(tokenOf(sent[2])).toBe(tokenOf(sent[0]));
      expect(tokenOf(sent[1])).not.toBe(tokenOf(sent[0]));
      // No post-commit effect ran on the other creation's project.
      expect(await readdir(home).catch(() => null)).toBeNull();
      expect(
        existsSync(
          workEntryRegistryRetiredPath(
            getWorkspaceWorkEntriesFilePath('notes'),
          ),
        ),
      ).toBe(true);
      // Released: retrying that submission is a new request now.
      const fresh = await create(windowSender, 'Notes', firstSubmission);
      expect(sent[3]?.key).not.toBe(sent[0]?.key);
      expect(fresh.project.id).toBe('notes-2');
    });

    it('rejects a reply whose creationToken is missing or mismatched without running post-commit effects or dropping the held key', async () => {
      const options: { replyToken?: string | null } = {
        replyToken: randomUUID(),
      };
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      mkdirSync(path.dirname(getWorkspaceWorkEntriesFilePath('notes')), {
        recursive: true,
      });
      await workEntryRepository.retire('notes');
      await retireWorkEntryRegistryDurably('notes');
      const mismatched = await create(
        windowSender,
        'Notes',
        submissionId,
      ).catch((error: unknown) => error);
      expect(presented(mismatched)).toBe('external.project_change_maybe_saved');
      expect(
        await readdir(getWorkspaceHomeDir('notes')).catch(() => null),
      ).toBeNull();
      expect(
        existsSync(
          workEntryRegistryRetiredPath(
            getWorkspaceWorkEntriesFilePath('notes'),
          ),
        ),
      ).toBe(true);
      // Missing token on retry still keeps the key and runs no effects.
      options.replyToken = null;
      const missing = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(missing)).toBe('external.project_change_maybe_saved');
      expect(sent[1]?.key).toBe(sent[0]?.key);
      expect(
        await readdir(getWorkspaceHomeDir('notes')).catch(() => null),
      ).toBeNull();
      // Once the reply echoes the attempt's token, replay succeeds cleanly.
      options.replyToken = undefined;
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
      expect(
        existsSync(
          workEntryRegistryRetiredPath(
            getWorkspaceWorkEntriesFilePath('notes'),
          ),
        ),
      ).toBe(false);
    });

    it("keeps the held key while an indexed project's manifest can't be read, and a held resend's outage presents as may have been saved", async () => {
      const options: { lostOnce: boolean; unreachable?: boolean } = {
        lostOnce: true,
      };
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      await expect(create(windowSender, 'Notes', submissionId)).rejects.toThrow(
        'This project change may have been saved.',
      );
      const config = getWorkspaceConfigPath('notes');
      const stored = await readFile(config, 'utf8');
      writeFileSync(config, '{');
      // Indexed, but its manifest is unreadable: not authoritatively gone.
      const unread = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(unread)).toBe('external.project_change_maybe_saved');
      expect(sent[1]?.key).toBe(sent[0]?.key);
      writeFileSync(config, stored);

      // A held resend that can't reach the daemon: refresh first, key kept.
      options.unreachable = true;
      const outage = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(outage)).toBe('external.project_change_maybe_saved');
      expect(sent).toHaveLength(2);
      options.unreachable = false;
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
      expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'notes']);
    });

    it('releases a fresh key the connection refused before sending, and keeps a held one whose resend is refused', async () => {
      const options: { refusedSession?: boolean; refuse?: boolean } = {
        refusedSession: true,
      };
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      const refused = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(refused)).toBe(
        'external.background_service_unavailable',
      );
      expect(sent).toHaveLength(0);
      // Released: a daemon that no longer offers the create keeps the same
      // name in process, which a held key would refuse as may have been saved.
      Object.assign(options, { refusedSession: false, offered: false });
      const inProcess = await create(windowSender, 'Notes', submissionId);
      expect(inProcess.project.id).toBe('notes');
      expect(sent).toHaveLength(0);
      Object.assign(options, { offered: true });

      // Nothing was held: the next attempt is a new request, lost here.
      options.refusedSession = false;
      sent.length = 0;
      Object.assign(options, { lostOnce: true });
      const lost = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(lost)).toBe('external.project_change_maybe_saved');
      // A held resend's own refusals say nothing about the first attempt.
      options.refusedSession = true;
      const held = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(held)).toBe('external.project_change_maybe_saved');
      options.refusedSession = false;
      options.refuse = true;
      const denied = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(denied)).toBe('external.project_change_maybe_saved');
      expect(sent[1]?.key).toBe(sent[0]?.key);
      options.refuse = false;
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(sent[2]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
    });

    it('treats lapsed-lease and control-plane overload refusals as unsent on fresh attempts, keeps held keys on resend, and releases on outcomeExpired', async () => {
      const options: {
        lapsedLease?: boolean;
        controlPlaneBusy?: boolean;
        outcomeExpired?: boolean;
        lostOnce?: boolean;
        offered?: boolean;
      } = { lapsedLease: true };
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();

      // Fresh lapsed-lease refusal -> unsent outage, key released.
      const leaseFresh = await create(
        windowSender,
        'Notes',
        submissionId,
      ).catch((error: unknown) => error);
      expect(presented(leaseFresh)).toBe(
        'external.background_service_unavailable',
      );
      // Fresh control-plane in-flight cap -> unsent outage, key released.
      options.lapsedLease = false;
      options.controlPlaneBusy = true;
      const busyFresh = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(busyFresh)).toBe(
        'external.background_service_unavailable',
      );
      // Prove key was released: an unoffered daemon can still handle it in
      // process (a held key would refuse as may have been saved).
      options.controlPlaneBusy = false;
      options.offered = false;
      const fallback = await create(windowSender, 'Notes', submissionId);
      expect(fallback.project.id).toBe('notes');
      options.offered = true;

      // Hold a key via a lost reply.
      const heldSub = randomUUID();
      sent.length = 0;
      options.lostOnce = true;
      await expect(create(windowSender, 'Held', heldSub)).rejects.toThrow(
        'This project change may have been saved.',
      );
      // Lapsed lease on a held resend keeps the key as may have been saved.
      options.lapsedLease = true;
      const leaseHeld = await create(windowSender, 'Held', heldSub).catch(
        (error: unknown) => error,
      );
      expect(presented(leaseHeld)).toBe('external.project_change_maybe_saved');
      // Control-plane overload on a held resend keeps the key as may have been saved.
      options.lapsedLease = false;
      options.controlPlaneBusy = true;
      const busyHeld = await create(windowSender, 'Held', heldSub).catch(
        (error: unknown) => error,
      );
      expect(presented(busyHeld)).toBe('external.project_change_maybe_saved');
      // Receipt expiry releases the held key and presents may have been saved.
      options.controlPlaneBusy = false;
      options.outcomeExpired = true;
      const expired = await create(windowSender, 'Held', heldSub).catch(
        (error: unknown) => error,
      );
      expect(presented(expired)).toBe('external.project_change_maybe_saved');
      expect(sent[1]?.key).toBe(sent[0]?.key);
      // Key was released by outcomeExpired: next call mints a fresh key.
      options.outcomeExpired = false;
      options.lostOnce = false;
      const freshAfterExpiry = await create(windowSender, 'Held', heldSub);
      expect(sent[2]?.key).not.toBe(sent[0]?.key);
      expect(freshAfterExpiry.project.id).toBe('notes-2');
    });

    it('treats a call the session refused before forwarding as never sent', async () => {
      const options: {
        preForward?: boolean;
        lostOnce?: boolean;
      } = { preForward: true };
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      const refused = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(refused)).toBe(
        'external.background_service_unavailable',
      );
      // Released: the next attempt is a fresh request, lost here.
      Object.assign(options, { preForward: false, lostOnce: true });
      await expect(create(windowSender, 'Notes', submissionId)).rejects.toThrow(
        'This project change may have been saved.',
      );
      // Held now: the same refusal keeps the key, refresh-first.
      options.preForward = true;
      const held = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(held)).toBe('external.project_change_maybe_saved');
      options.preForward = false;
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.key).toBe(sent[0]?.key);
      expect(project.id).toBe('notes');
    });

    it('treats a session open cancelled before forwarding as never sent', async () => {
      const options: { preForwardSession?: boolean; offered?: boolean } = {
        preForwardSession: true,
      };
      const sent = createDaemon(options);
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      const refused = await create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      expect(presented(refused)).toBe(
        'external.background_service_unavailable',
      );
      // Released: the same name stays in process once the create isn't offered.
      Object.assign(options, { preForwardSession: false, offered: false });
      const { project } = await create(windowSender, 'Notes', submissionId);
      expect(project.id).toBe('notes');
      expect(sent).toHaveLength(0);
    });

    it("drains an admitted create at shutdown within the create's own bound", async () => {
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const sent = createDaemon({ gate });
      const create = chatProjectCreate();
      const first = create(windowSender, 'Notes', randomUUID());
      await waitFor(() => sent.length === 1);
      const drained = drainDaemonCoworkCreates(60_000);
      // Closed as the drain begins: a create queued behind it is refused.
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

    it('checks admission before entering the chat-project mutation queue', async () => {
      createDaemon();
      const create = chatProjectCreate();
      let releaseQueue = (): void => undefined;
      const queueHeld = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });
      let entered = false;
      const blocker = serializeChatProjectOperation(async () => {
        entered = true;
        await queueHeld;
      });
      await waitFor(() => entered);
      closeDaemonCoworkCreates();
      // Must reject immediately without waiting for `blocker` to release the queue.
      const refused = await create(windowSender, 'Late', randomUUID()).catch(
        (error: unknown) => error,
      );
      expect(presented(refused)).toBe(
        'external.background_service_unavailable',
      );
      expect(String(refused)).toContain(
        "Couldn't create the project while the app is closing.",
      );
      releaseQueue();
      await blocker;
    });

    it('drains a create already admitted into the mutation queue before quit even after admission closes and the route withdraws', async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      let releaseQueue = (): void => undefined;
      const queueHeld = new Promise<void>((resolve) => {
        releaseQueue = resolve;
      });
      let entered = false;
      const blocker = serializeChatProjectOperation(async () => {
        entered = true;
        await queueHeld;
      });
      await waitFor(() => entered);
      // Admitted BEFORE quit begins, queued behind `blocker`.
      const queued = create(windowSender, 'Notes', randomUUID());
      // Quit begins and runtime withdraws the settings route while `queued` waits.
      const drained = drainDaemonCoworkCreates(60_000);
      unregisterSettings?.();
      unregisterSettings = undefined;
      // New creates arriving now are refused immediately without queuing.
      const refusedAfter = create(windowSender, 'After', randomUUID()).catch(
        (error: unknown) => error,
      );
      expect(presented(await refusedAfter)).toBe(
        'external.background_service_unavailable',
      );
      // Release the queue: the pre-quit admitted create drains whole to success.
      releaseQueue();
      await blocker;
      const { project } = await queued;
      expect(project.id).toBe('notes');
      expect(sent).toHaveLength(1);
      expect(await drained).toBe(0);
    });

    it('settles an unsettled create at the shutdown bound immediately as may have been saved and fences late reply effects and afterSave', async () => {
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      // Daemon will answer SUCCESS after the shutdown drain bound expires!
      const sent = createDaemon({ gate });
      const create = chatProjectCreate();
      const submissionId = randomUUID();
      mkdirSync(path.dirname(getWorkspaceWorkEntriesFilePath('notes')), {
        recursive: true,
      });
      await workEntryRepository.retire('notes');
      await retireWorkEntryRegistryDurably('notes');
      const first = create(windowSender, 'Notes', submissionId).catch(
        (error: unknown) => error,
      );
      await waitFor(() => sent.length === 1);
      // One create was still unsettled when the bound expired.
      expect(await drainDaemonCoworkCreates(10)).toBe(1);
      // Caller settles IMMEDIATELY at the bound (before `open()`), never returning success.
      expect(presented(await first)).toBe(
        'external.project_change_maybe_saved',
      );
      // Now the daemon's late success reply lands during teardown: fenced!
      open();
      await new Promise((resolve) => setTimeout(resolve, 25));
      // Late afterSave and post-commit effects MUST NOT have run during teardown.
      expect(saves).toEqual([]);
      expect(
        await readdir(getWorkspaceHomeDir('notes')).catch(() => null),
      ).toBeNull();
      expect(
        existsSync(
          workEntryRegistryRetiredPath(
            getWorkspaceWorkEntriesFilePath('notes'),
          ),
        ),
      ).toBe(true);
      // Shutdown withdraws the route; new creates stay refused and classified.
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
      // 1. Expire while ensureCoworkHomeScaffold is paused at readFile(CLAUDE.md).
      createDaemon();
      const create = chatProjectCreate();
      const claudeMd = path.join(getWorkspaceHomeDir('notes'), 'CLAUDE.md');
      mkdirSync(path.dirname(getWorkspaceWorkEntriesFilePath('notes')), {
        recursive: true,
      });
      await workEntryRepository.retire('notes');
      await retireWorkEntryRegistryDurably('notes');
      let releaseRead = (): void => undefined;
      let readStarted = false;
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
        wait: new Promise<void>((resolve) => {
          releaseRead = resolve;
        }),
        started: (): void => {
          readStarted = true;
        },
      };
      try {
        const pending = create(windowSender, 'Notes', randomUUID()).catch(
          (error: unknown) => error,
        );
        await waitFor(() => readStarted);
        expect(await drainDaemonCoworkCreates(10)).toBe(1);
        expect(presented(await pending)).toBe(
          'external.project_change_maybe_saved',
        );
        releaseRead();
        await waitFor(() => scaffoldExit !== undefined);
        await scaffoldExit;
        expect(existsSync(claudeMd)).toBe(false);
        expect(
          existsSync(path.join(getWorkspaceHomeDir('notes'), 'AGENTS.md')),
        ).toBe(false);
        expect(
          existsSync(
            workEntryRegistryRetiredPath(
              getWorkspaceWorkEntriesFilePath('notes'),
            ),
          ),
        ).toBe(true);
        expect(workEntryRepository.isRetired('notes')).toBe(true);
      } finally {
        mockStalledDiscovery = undefined;
        scaffoldSpy.mockRestore();
      }

      // 2. Expire while activateWorkEntryRegistryDurably is waiting inside the registry lock loop.
      createDaemon({ workspaceId: 'locked-notes' });
      const lockedRegistry = getWorkspaceWorkEntriesFilePath('locked-notes');
      const lockedDir = path.dirname(lockedRegistry);
      mkdirSync(lockedDir, { recursive: true });
      await workEntryRepository.retire('locked-notes');
      await retireWorkEntryRegistryDurably('locked-notes');
      let releaseLock = (): void => undefined;
      let lockHeld = false;
      const lockHolder = withWorkEntryRegistryLock(lockedRegistry, async () => {
        lockHeld = true;
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
      });
      await waitFor(() => lockHeld);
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
        // Wait until the waiter has actually entered `acquire` and staged its lock temp file.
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
        // Signal aborts the lock-wait loop immediately without waiting for releaseLock.
        await activationExit;
        releaseLock();
        await lockHolder;
        expect(existsSync(workEntryRegistryRetiredPath(lockedRegistry))).toBe(
          true,
        );
        expect(workEntryRepository.isRetired('locked-notes')).toBe(true);
      } finally {
        activateSpy.mockRestore();
      }

      // 3. Expire while an in-process Remote Control bridge create is paused mid-scaffold:
      // neither CLAUDE.md/AGENTS.md nor the workspace index entry is written.
      createDaemon();
      const bridgeClaudeMd = path.join(
        getWorkspaceHomeDir('bridge-notes'),
        'CLAUDE.md',
      );
      let releaseBridgeRead = (): void => undefined;
      let bridgeReadStarted = false;
      let bridgeScaffoldExit: Promise<unknown> | undefined;
      const bridgeScaffoldSpy = jest
        .spyOn(chatProjectUtilsModule, 'ensureCoworkHomeScaffold')
        .mockImplementation((workspaceId, signal) => {
          const run = realScaffold(workspaceId, signal);
          bridgeScaffoldExit = run.catch((error: unknown) => error);
          return run;
        });
      mockStalledDiscovery = {
        path: bridgeClaudeMd,
        wait: new Promise<void>((resolve) => {
          releaseBridgeRead = resolve;
        }),
        started: (): void => {
          bridgeReadStarted = true;
        },
      };
      try {
        const pendingBridge = create(
          bridgeSender,
          'Bridge Notes',
          randomUUID(),
        ).catch((error: unknown) => error);
        await waitFor(() => bridgeReadStarted);
        expect(await drainDaemonCoworkCreates(10)).toBe(1);
        expect(presented(await pendingBridge)).toBe(
          'external.project_change_maybe_saved',
        );
        releaseBridgeRead();
        await waitFor(() => bridgeScaffoldExit !== undefined);
        await bridgeScaffoldExit;
        expect(existsSync(bridgeClaudeMd)).toBe(false);
        expect(
          existsSync(
            path.join(getWorkspaceHomeDir('bridge-notes'), 'AGENTS.md'),
          ),
        ).toBe(false);
        expect(await readIndexIds()).not.toContain('bridge-notes');
      } finally {
        mockStalledDiscovery = undefined;
        bridgeScaffoldSpy.mockRestore();
      }
    });

    it('validates name length and submissionId at IPC ingress for Remote Control bridge and no-route callers', async () => {
      const sent = createDaemon();
      const create = chatProjectCreate();
      const beforeIds = await readIndexIds();

      // Paired Remote Control caller: oversized name & malformed submissionId refused as input.not_accepted.
      const bridgeLong = await create(
        bridgeSender,
        'a'.repeat(513),
        randomUUID(),
      ).catch((error: unknown) => error);
      expect(presented(bridgeLong)).toBe('input.not_accepted');
      const bridgeBadSubmission = await create(
        bridgeSender,
        'Bridge Valid Name',
        'not-a-uuid',
      ).catch((error: unknown) => error);
      expect(presented(bridgeBadSubmission)).toBe('input.not_accepted');
      expect(sent).toHaveLength(0);
      expect(await readIndexIds()).toEqual(beforeIds);

      // Unregistered route (no-route / in-process): oversized name & malformed submissionId still refused at ingress.
      unregisterSettings?.();
      unregisterSettings = undefined;
      const noRouteLong = await create(
        windowSender,
        'b'.repeat(513),
        randomUUID(),
      ).catch((error: unknown) => error);
      expect(presented(noRouteLong)).toBe('input.not_accepted');
      const noRouteBadSubmission = await create(
        windowSender,
        'No Route Valid Name',
        'not-a-uuid',
      ).catch((error: unknown) => error);
      expect(presented(noRouteBadSubmission)).toBe('input.not_accepted');
      expect(await readIndexIds()).toEqual(beforeIds);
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

        // First attempt commits on daemon, then loses its reply -> unresolved key held.
        const first = await create(
          windowSender,
          'Sleep Notes',
          submissionId,
        ).catch((error: unknown) => error);
        expect(presented(first)).toBe('external.project_change_maybe_saved');
        expect(sent).toHaveLength(1);
        expect(await readIndexIds()).toEqual([
          'alpha',
          'beta',
          'gamma',
          'sleep-notes',
        ]);

        // Advance past the 1h attempt TTL (e.g. laptop sleep while modal stayed open).
        now += 60 * 60 * 1_000 + 1;

        // Retrying the SAME submissionId refuses as maybe-saved without sending a fresh create,
        // preserving `core.workspace.outcomeExpired` and `after_refresh` on the IPC carrier.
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

        // A brand-new submissionId still succeeds cleanly on the same route
        // (the expired entry aged out of the 128-slot cap).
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
      // Malformed marker causes `isWorkEntryRegistryRetired` to fail closed (true).
      writeFileSync(retiredMarker, 'corrupt-foreign-fence', 'utf8');

      const failed = await create(
        windowSender,
        'Foreign Fenced',
        submissionId,
      ).catch((error: unknown) => error);
      expect(presented(failed)).toBe('external.project_change_maybe_saved');
      expect(workEntryRepository.isRetired('foreign-fenced')).toBe(true);
      expect(existsSync(retiredMarker)).toBe(true);
      expect(sent).toHaveLength(1);

      // Once the foreign fence clears, retrying under the same submissionId replays and activates.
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
      'routes end-to-end through the production worktree-settings session and real W5 daemon module with in-process parity (derived.ensure served: %s)',
      verifyFramedCoworkCreate,
      30_000,
    );

    async function verifyFramedCoworkCreate(
      serveDerived: boolean,
    ): Promise<void> {
      resetDaemonCoworkDerivedRouteForTests();
      const w5Host = new W5CommitLogHost({
        root: path.join(dataDir, 'workspaces'),
        dbPath: path.join(dataDir, 'w5/commit-log.sqlite'),
        workerEntry: path.join(
          __dirname,
          '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
        ),
      });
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
        // Every session main asks for, by client id: the create's
        // worktree-settings session and, after its scaffold (CAN-9912 L6), the
        // Cowork derived folder's own session.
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
                caller: peerCaller,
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
        // Pre-retire `parity-daemon` in memory without creating its directory
        // on disk, so the real W5 allocator assigns exact `parity-daemon` and
        // completeDaemonCoworkCreate lifts the in-memory fence on that id.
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
        const inProcessCreated = await create(bridgeSender, 'Parity Local');

        // Production session opened with the real worktree-settings caller & grants.
        const settingsGrants = sessionGrants.get(
          'electron-main:worktree-settings',
        );
        expect(settingsGrants).toContain('core.workspace.cowork.write');
        expect(settingsGrants).toContain('core.worktree.write');
        // Exercise the real scaffold over its own framed session. An older
        // daemon omits the operation, and main never creates a folder for it.
        expect(sessionGrants.get('electron-main:cowork-derived-dir')).toEqual([
          'core.workspace.write',
        ]);
        const derived = path.join(
          getWorkspaceDir(daemonCreated.project.id),
          'derived',
        );
        expect(existsSync(derived)).toBe(serveDerived);
        if (serveDerived) {
          // The framed reply must survive JSON encoding and reach the cache.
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

        // Real W5 daemon wrote the manifest with a UUID creationToken.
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

        // Field-by-field semantic parity with in-process create (ignoring per-project id/name/createdAt/color).
        const normalize = (project: object): Record<string, unknown> =>
          Object.fromEntries(
            Object.entries(project).filter(
              ([key]) =>
                key !== 'id' &&
                key !== 'name' &&
                key !== 'createdAt' &&
                key !== 'color',
            ),
          );
        expect(normalize(daemonCreated.project)).toEqual(
          normalize(inProcessCreated.project),
        );
        expect(
          await readdir(getWorkspaceHomeDir(daemonCreated.project.id)),
        ).toEqual(expect.arrayContaining(['AGENTS.md', 'CLAUDE.md']));
        expect(
          await readFile(
            path.join(
              getWorkspaceHomeDir(daemonCreated.project.id),
              'CLAUDE.md',
            ),
            'utf8',
          ),
        ).toBe(
          await readFile(
            path.join(
              getWorkspaceHomeDir(inProcessCreated.project.id),
              'CLAUDE.md',
            ),
            'utf8',
          ),
        );
        // In-memory Work Entry fence on exact `parity-daemon` was lifted.
        expect(workEntryRepository.isRetired('parity-daemon')).toBe(false);

        // Real framed control-plane overload (`maxActiveRequests: 1`):
        // hold one in-flight call on the shared client so the real control
        // plane emits `resource_exhausted` + `same_request` over the wire,
        // proving `createCanopyClient` preserves it and `routeCoworkCreate`
        // classifies a fresh create as unavailable (not `may_have_been_saved`).
        let releaseHold = (): void => undefined;
        let holdEntered = false;
        const holdSpy = jest
          .spyOn(activeRuntime.dispatcher, 'instruction')
          .mockImplementationOnce(async () => {
            holdEntered = true;
            await new Promise<void>((resolve) => {
              releaseHold = resolve;
            });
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
          // Fresh key was released on overload: retrying succeeds cleanly.
          const recovered = await create(
            windowSender,
            'Overloaded',
            overloadSubmission,
          );
          expect(recovered.project.id).toBe('overloaded');
        } finally {
          holdSpy.mockRestore();
          setDaemonOwned([]);
        }

        // Production quit hook wired by registerDesktopDaemonWorktreeSettingsRoute
        // synchronously closes admission when app quit begins.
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

    it('fences W5 host.commit after shutdown drain expires during preflight, while letting an already-dispatched commit finish atomically', async () => {
      const w5Host = new W5CommitLogHost({
        root: path.join(dataDir, 'workspaces'),
        dbPath: path.join(dataDir, 'w5/commit-log.sqlite'),
        workerEntry: path.join(
          __dirname,
          '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
        ),
      });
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
      const realNodeRead = nodeW5FileStore.read.bind(nodeW5FileStore);
      const realCommit = w5Host.commit.bind(w5Host);
      let readSpy: jest.SpyInstance | undefined;
      let commitSpy: jest.SpyInstance | undefined;
      try {
        __setDesktopW5FileStoreForTests(
          createW5CommitLogFileStore(() => w5Host),
        );
        createDaemon();
        const create = chatProjectCreate();

        // 1. Stall W5 preflight (after staging returned), expire the shutdown drain,
        // and assert zero host.commit() calls and no index/manifest commit.
        const stalledManifestPath = getWorkspaceConfigPath('preflight-stalled');
        const indexPath = getWorkspaceIndexFilePath();
        let manifestReadSeen = false;
        let preflightStalled = false;
        let releasePreflight = (): void => undefined;
        const preflightGate = new Promise<void>((resolve) => {
          releasePreflight = resolve;
        });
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
        expect(commitSpy).toHaveBeenCalledTimes(0);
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

        // 2. Once host.commit() has already been dispatched, expiring the drain
        // lets that commit finish atomically.
        readSpy.mockRestore();
        readSpy = undefined;
        commitSpy.mockRestore();
        recordExitState.current = undefined;
        createDaemon();
        let commitDispatched = false;
        let releaseCommit = (): void => undefined;
        const commitGate = new Promise<void>((resolve) => {
          releaseCommit = resolve;
        });
        commitSpy = jest
          .spyOn(w5Host, 'commit')
          .mockImplementation(async (request) => {
            commitDispatched = true;
            await commitGate;
            return realCommit(request);
          });

        const pendingInFlight = create(
          bridgeSender,
          'In Flight Commit',
          randomUUID(),
        ).catch((error: unknown) => error);
        await waitFor(() => commitDispatched);
        expect(await drainDaemonCoworkCreates(10)).toBe(1);
        expect(presented(await pendingInFlight)).toBe(
          'external.project_change_maybe_saved',
        );
        releaseCommit();
        await waitFor(() => recordExitState.current !== undefined);
        await Promise.resolve(recordExitState.current);
        expect(commitSpy).toHaveBeenCalledTimes(1);
        expect(await readIndexIds()).toContain('in-flight-commit');
        expect(existsSync(getWorkspaceConfigPath('in-flight-commit'))).toBe(
          true,
        );
      } finally {
        readSpy?.mockRestore();
        commitSpy?.mockRestore();
        recordSpy.mockRestore();
        __setDesktopW5FileStoreForTests(nodeW5FileStore);
        await w5Host.shutdown().catch(() => undefined);
      }
    }, 30_000);

    it('skips post-commit sidebar refresh and worktree-removal cleanup when an already-dispatched in-process create lands after shutdown expiry', async () => {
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
      const indexDoc = JSON.parse(readFileSync(indexPath, 'utf8')) as {
        version: number;
        workspaces: Record<string, unknown>[];
      };
      indexDoc.workspaces.push({
        id: repoWorkspaceId,
        name: 'Repo Cleanup',
        type: 'single-repo',
        color: '#123456',
        collapsed: false,
        order: indexDoc.workspaces.length,
      });
      writeFileSync(indexPath, JSON.stringify(indexDoc, null, 2), 'utf8');
      mkdirSync(path.dirname(getWorkspaceConfigPath(repoWorkspaceId)), {
        recursive: true,
      });
      writeFileSync(
        getWorkspaceConfigPath(repoWorkspaceId),
        JSON.stringify(
          { version: 1, type: 'single-repo', repoPath, repos: [] },
          null,
          2,
        ),
        'utf8',
      );
      writeFileSync(
        getWorkspaceWorktreesFilePath(repoWorkspaceId),
        JSON.stringify(
          {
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
          },
          null,
          2,
        ),
        'utf8',
      );
      markWorkspaceWorktreeRecentlyRemoved(
        repoWorkspaceId,
        staleUuid,
        staleCreatedAt,
      );

      const w5Host = new W5CommitLogHost({
        root: path.join(dataDir, 'workspaces'),
        dbPath: path.join(dataDir, 'w5/commit-log.sqlite'),
        workerEntry: path.join(
          __dirname,
          '../lib/__tests__/fixtures/w5-commit-log-source-worker.ts',
        ),
      });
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
      const realCommit = w5Host.commit.bind(w5Host);
      let releaseCommit = (): void => undefined;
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

        // 1. Stall the already-dispatched create commit, expire shutdown drain,
        // then let that commit land: afterCommit() must skip the sidebar refresh
        // and must NOT trigger a second W5 worktree-removal cleanup commit.
        let commitDispatched = false;
        const commitGate = new Promise<void>((resolve) => {
          releaseCommit = resolve;
        });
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
        const persistedWorktreesAfterExpired = JSON.parse(
          readFileSync(getWorkspaceWorktreesFilePath(repoWorkspaceId), 'utf8'),
        ) as { worktrees: unknown[] };
        expect(persistedWorktreesAfterExpired.worktrees).toHaveLength(1);

        // 2. Even when an in-process create completes before shutdown expiry,
        // its post-commit sidebar refresh must disable persisted removal cleanup
        // so it never triggers an extra W5 commit on another workspace's list.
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
        const persistedWorktreesAfterNormal = JSON.parse(
          readFileSync(getWorkspaceWorktreesFilePath(repoWorkspaceId), 'utf8'),
        ) as { worktrees: unknown[] };
        expect(persistedWorktreesAfterNormal.worktrees).toHaveLength(1);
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
        // 1. Regular file created concurrently between readFile(ENOENT) and writeFile('wx').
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

        // 2. Dangling symlink at CLAUDE.md is still rejected without creating its target.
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

        // 3. Live symlink swapped in during the wx race is still rejected without touching its target.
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

        // 4. Directory at CLAUDE.md during the wx race is still rejected.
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

    it('refuses new creates once quit begins while an admitted create drains', async () => {
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const sent = createDaemon({ gate });
      const create = chatProjectCreate();
      const first = create(windowSender, 'Notes');
      await waitFor(() => sent.length === 1);
      closeDaemonCoworkCreates();
      // Queued behind the first in main's chat project queue, then refused.
      const second = create(windowSender, 'Later').catch(
        (error: unknown) => error,
      );
      open();
      const { project } = await first;
      expect(project.id).toBe('notes');
      expect(String(await second)).toContain(
        "Couldn't create the project while the app is closing.",
      );
      expect(sent).toHaveLength(1);
      expect(await readIndexIds()).toEqual(['alpha', 'beta', 'gamma', 'notes']);
    });

    it('refuses a create whose session answers without the create as quit begins, never creating it in process', async () => {
      let open = (): void => undefined;
      const sessionGate = new Promise<void>((resolve) => {
        open = resolve;
      });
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
      // A bridge's create, never routed, is refused as well.
      await expect(create(bridgeSender, 'Bridged')).rejects.toThrow(
        "Couldn't create the project while the app is closing.",
      );
      expect(await readFile(getWorkspaceIndexFilePath())).toEqual(before);
    });
  });
});

// CAN-4414: `core.workspace.retention.update` is decided only by the daemon.
// A code project's manifest is present, so an in-process decision would
// succeed and write it; every save here leaves its bytes as they were.
describe('archive retention decided only by the daemon (CAN-4414)', () => {
  let dataDir: string;
  let originalDataDir: string | undefined;
  let unregister: (() => void) | undefined;
  const window: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [],
  };
  const bridge = remoteBridgeCaller(
    { controllerDeviceId: 'phone', bridgeId: 7 },
    [],
  );
  const relay: CanopyCallerDescriptor = {
    ...window,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'electron-main:renderer-relay',
    grants: ['core.workspace.write'],
  };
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

  /** The IPC projection; main's own dispatcher must never be reached. */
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

  /** A wire call main's kernel admitted, through the registered handler. */
  const wire = async (idempotencyKey: string): Promise<unknown> =>
    createCoreWorkspaceGuardedAdapter().instructions[
      'core.workspace.retention.update'
    ](
      {
        workspaceId: 'alpha',
        patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
        _meta: { idempotencyKey },
      },
      {
        caller: relay,
        metadata: { idempotencyKey },
        signal: new AbortController().signal,
      } as never,
    );

  function payload(error: unknown): unknown {
    return error instanceof CanopyOperationError ? error.payload : error;
  }

  async function records(): Promise<readonly (string | null)[]> {
    return Promise.all(
      [
        getWorkspaceConfigPath('alpha'),
        getWorkspaceWorktreesFilePath('alpha'),
      ].map((file) => readFile(file, 'utf8').catch(() => null)),
    );
  }

  beforeEach(async () => {
    __resetSidebarItemsStateForTests();
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'canopy-retention-'));
    process.env.CANOPY_DATA_DIR = dataDir;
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

  afterEach(async () => {
    unregister?.();
    unregister = undefined;
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    __resetSidebarItemsStateForTests();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('sends window, bridge, keyed and relay saves and writes nothing in process', async () => {
    const before = await records();
    expect(before[0]).not.toBeNull();
    const sent = daemon();
    await expect(ipc(window)).resolves.toEqual(decided);
    await expect(ipc(bridge)).resolves.toEqual(decided);
    await expect(
      ipc(window, { idempotencyKey: 'window-key' }),
    ).resolves.toEqual(decided);
    await expect(wire('relay-key')).resolves.toEqual(decided);
    expect(sent).toHaveLength(4);
    for (const { params } of sent)
      expect(params).toMatchObject({
        workspaceId: 'alpha',
        patch: { archiveRetentionDays: 14, autoArchiveDays: 30 },
      });
    const keys = sent.map(({ idempotencyKey }) => idempotencyKey);
    expect(new Set(keys).size).toBe(4);
    expect(keys[2]).toBe(forwardedIdempotencyKey(window, 'window-key'));
    expect(keys[3]).toBe(forwardedIdempotencyKey(relay, 'relay-key'));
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
    await expect(wire('relay-key')).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: {
          idempotencyKey: forwardedIdempotencyKey(relay, 'relay-key'),
        },
        retry: { kind: 'same_idempotency_key' },
      },
    });
    for (const offered of [
      [],
      // An attached desktop that isn't the daemon's proven peer.
      ['core.workspace.retention.update'],
    ]) {
      const sent = daemon({ offered });
      await expect(ipc(bridge)).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      await expect(wire('relay-key')).rejects.toMatchObject({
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
      message:
        'This change may have been saved. Check the project before trying again.',
      retry: { kind: 'after_refresh', resource: 'workspaces' },
    });
    await expect(wire('relay-key')).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: {
          idempotencyKey: forwardedIdempotencyKey(relay, 'relay-key'),
        },
        retry: { kind: 'same_idempotency_key' },
      },
    });
    expect(sent).toHaveLength(2);
    expect(await records()).toEqual(before);
  });
});

// CAN-9913 PRs 7.11ab and 7.11ag: fresh repository adds and removals,
// `workspace:save-plan-detection`
// (`core.workspace.planDetection.update`) and `workspace:set-private-memory`
// (`core.workspace.privateMemory.update`) fail closed for this computer's own
// windows during daemon outages (latched, host setup failure, dial failure,
// disconnect during acquisition, or a pre-dispatch lapsed lease), refusing
// with `unavailable` and `retry: { kind: 'same_request' }` without running
// local commands. Remote Control bridges, non-window callers, unselected
// hosts and unadvertised daemons keep their path.
describe('workspace settings and repository changes fail closed on daemon outage (CAN-9913)', () => {
  let dataDir: string;
  let originalDataDir: string | undefined;
  let unregister: (() => void) | undefined;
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

  function payload(error: unknown): unknown {
    return error instanceof CanopyOperationError ? error.payload : error;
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

  beforeEach(async () => {
    __resetSidebarItemsStateForTests();
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'canopy-711ab-'));
    process.env.CANOPY_DATA_DIR = dataDir;
    await writeAllSidebarItems([coworkItem('alpha', 0)]);
    mkdirSync(path.dirname(getWorkspaceConfigPath('alpha')), {
      recursive: true,
    });
    await writeFile(
      getWorkspaceConfigPath('alpha'),
      JSON.stringify({ version: 1, type: 'cowork' }),
    );
  });

  afterEach(async () => {
    unregister?.();
    unregister = undefined;
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    __resetSidebarItemsStateForTests();
    await rm(dataDir, { recursive: true, force: true });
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

  describe.each(['darwin', 'linux', 'win32'] as const)(
    'repository membership on %s',
    (platform) => {
      it.each([
        'latched',
        'host_unavailable',
        'connect_timeout',
        'connection_lost',
        'lease_lapsed',
      ] as const)(
        'refuses fresh add and remove on %s before dispatch',
        async (reason) => {
          const before = await snapshotRecords();
          const failure = new Error(reason);
          const { sent, sessionCalls } = setupRoute({
            platform,
            offered: repositoryOps,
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
              await api.saveRepositoryAdd(add).catch((error: unknown) => error),
              await api
                .saveRepositoryRemoval(removal)
                .catch((error: unknown) => error),
            ];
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
              reason === 'latched' ? 0 : 2,
            );
            expect(sent.map(({ operation }) => operation)).toEqual(
              reason === 'lease_lapsed' ? repositoryOps : [],
            );
            expect(await snapshotRecords()).toEqual(before);
          } finally {
            unsubscribe();
          }
        },
      );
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

    await expectUncertainAdd(); // Lost reply.
    reachable = false;
    await expect(api.saveRepositoryRemoval(removal)).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { reason: 'latched' },
        retry: { kind: 'same_request' },
      },
    });
    await expectUncertainAdd(); // A refused removal must not forget the add.
    reachable = true;
    sessionCalls.mockRejectedValueOnce(disconnected);
    await expectUncertainAdd(); // Disconnected before sending.
    await expectUncertainAdd(); // Lease lapsed before dispatch.
    reachable = false;
    await expectUncertainAdd(); // The lease refusal did not clear the key.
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
          // Reusing a committed key replays the original receipt.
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

  it('refuses latched outages with zero session dial, zero local fallback, and unchanged records for both settings', async () => {
    const before = await snapshotRecords();
    const { sent, sessionCalls, onFallback } = setupRoute({
      reachable: () => false,
    });
    const { api, localInstruction } = commands(windowCaller);

    const planError = await api
      .updatePlanDetection({
        workspaceId: 'alpha',
        planDetection: { disabledRuleIds: ['rule-a'] },
        source: 'desktop',
      })
      .catch((error: unknown) => error);
    const memoryError = await api
      .updatePrivateMemory({
        workspaceId: 'alpha',
        privateMemory: true,
        source: 'workspace_settings',
      })
      .catch((error: unknown) => error);

    for (const error of [planError, memoryError]) {
      expect(mayHaveBeenSaved(error)).toBe(false);
      expect(payload(error)).toMatchObject({
        kind: 'unavailable',
        details: { reason: 'latched' },
        retry: { kind: 'same_request' },
      });
    }
    expect(sessionCalls).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(localInstruction).not.toHaveBeenCalled();
    expect(await snapshotRecords()).toEqual(before);
  });

  it.each<BackgroundServiceUnreachableReason>([
    'host_unavailable',
    'connect_timeout',
    'connection_lost',
  ])(
    'refuses %s during acquisition for both settings with zero instructions and unchanged records',
    async (reason) => {
      const before = await snapshotRecords();
      const failure = new Error(`daemon-${reason}`);
      const { sent, sessionCalls, onFallback } = setupRoute({
        sessionError: failure,
        unreachableReasons: new Map([[failure, reason]]),
      });
      const { api, localInstruction } = commands(windowCaller);

      const planError = await api
        .updatePlanDetection({
          workspaceId: 'alpha',
          planDetection: { disabledRuleIds: ['rule-a'] },
          source: 'desktop',
        })
        .catch((error: unknown) => error);
      const memoryError = await api
        .updatePrivateMemory({
          workspaceId: 'alpha',
          privateMemory: true,
          source: 'workspace_settings',
        })
        .catch((error: unknown) => error);

      for (const error of [planError, memoryError]) {
        expect(mayHaveBeenSaved(error)).toBe(false);
        expect(payload(error)).toMatchObject({
          kind: 'unavailable',
          details: { reason },
          retry: { kind: 'same_request' },
        });
      }
      expect(sessionCalls).toHaveBeenCalledTimes(2);
      expect(onFallback.mock.calls).toEqual([[reason], [reason]]);
      expect(sent).toEqual([]);
      expect(localInstruction).not.toHaveBeenCalled();
      expect(await snapshotRecords()).toEqual(before);
    },
  );

  it('refuses a pre-dispatch lapsed lease as unavailable (same_request) without equating domain not_found or unclassified errors', async () => {
    const before = await snapshotRecords();
    const { api, localInstruction } = commands(windowCaller);

    setupRoute({
      answer: () => {
        throw new CanopyClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        });
      },
    });
    const planLeaseError = await api
      .updatePlanDetection({
        workspaceId: 'alpha',
        planDetection: { disabledRuleIds: ['rule-a'] },
        source: 'desktop',
      })
      .catch((error: unknown) => error);
    const memoryLeaseError = await api
      .updatePrivateMemory({
        workspaceId: 'alpha',
        privateMemory: true,
        source: 'workspace_settings',
      })
      .catch((error: unknown) => error);
    for (const error of [planLeaseError, memoryLeaseError]) {
      expect(mayHaveBeenSaved(error)).toBe(false);
      expect(payload(error)).toMatchObject({
        kind: 'unavailable',
        details: { reason: 'lease_lapsed' },
        retry: { kind: 'same_request' },
      });
    }

    // A domain not_found must not be turned into a lease outage.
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
      .updatePrivateMemory({
        workspaceId: 'alpha',
        privateMemory: true,
        source: 'workspace_settings',
      })
      .catch((error: unknown) => error);
    expect(payload(domainNotFound)).toMatchObject({
      kind: 'not_found',
      code: 'core.workspace.notFound',
      retry: { kind: 'never' },
    });

    // An unclassified session acquisition error still propagates as is.
    const unexpected = new Error('unexpected-session-bug');
    const { onFallback } = setupRoute({ sessionError: unexpected });
    await expect(
      api.updatePlanDetection({
        workspaceId: 'alpha',
        planDetection: { disabledRuleIds: ['rule-a'] },
        source: 'desktop',
      }),
    ).rejects.toBe(unexpected);
    expect(onFallback).not.toHaveBeenCalled();

    expect(localInstruction).not.toHaveBeenCalled();
    expect(await snapshotRecords()).toEqual(before);
  });

  it('routes a selected window on Windows and preserves Remote Control, non-window, and missing-operation paths', async () => {
    const win = setupRoute({ platform: 'win32' });
    const winCmds = commands(windowCaller);
    await winCmds.api.updatePlanDetection({
      workspaceId: 'alpha',
      planDetection: { disabledRuleIds: ['rule-win'] },
      source: 'desktop',
    });
    const winMemory = await winCmds.api.updatePrivateMemory({
      workspaceId: 'alpha',
      privateMemory: true,
      source: 'workspace_settings',
    });
    expect(winMemory).toEqual({ workspaceId: 'alpha', privateMemory: true });
    expect(win.sent.map(({ operation }) => operation)).toEqual([
      'core.workspace.planDetection.update',
      'core.workspace.privateMemory.update',
    ]);
    expect(winCmds.localInstruction).not.toHaveBeenCalled();

    // Remote Control bridge and non-window callers keep their in-process path
    // even while the daemon is latched unreachable.
    const latched = setupRoute({ reachable: () => false });
    for (const caller of [bridgeCaller, nonWindowCaller]) {
      const local = commands(caller, true);
      await local.api.updatePlanDetection({
        workspaceId: 'alpha',
        planDetection: { disabledRuleIds: ['rule-rc'] },
        source: 'desktop',
      });
      const memory = await local.api.updatePrivateMemory({
        workspaceId: 'alpha',
        privateMemory: true,
        source: 'workspace_settings',
      });
      expect(memory).toEqual({ workspaceId: 'alpha', privateMemory: true });
      expect(local.localInstruction).toHaveBeenCalledTimes(2);
    }
    expect(latched.sessionCalls).not.toHaveBeenCalled();
    expect(latched.sent).toEqual([]);

    // A daemon that does not advertise the operation still falls back in process.
    const unadvertised = setupRoute({ offered: [] });
    const localWindow = commands(windowCaller, true);
    await localWindow.api.updatePlanDetection({
      workspaceId: 'alpha',
      planDetection: { disabledRuleIds: ['rule-unadvertised'] },
      source: 'desktop',
    });
    const unadvertisedMemory = await localWindow.api.updatePrivateMemory({
      workspaceId: 'alpha',
      privateMemory: false,
      source: 'workspace_settings',
    });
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
      .updatePlanDetection({
        workspaceId: 'alpha',
        planDetection: { disabledRuleIds: ['rule-a'] },
        source: 'desktop',
      })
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
      .updatePlanDetection({
        workspaceId: 'alpha',
        planDetection: { disabledRuleIds: ['rule-a'] },
        source: 'desktop',
      })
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
      .updatePrivateMemory({
        workspaceId: 'alpha',
        privateMemory: true,
        source: 'workspace_settings',
      })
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
