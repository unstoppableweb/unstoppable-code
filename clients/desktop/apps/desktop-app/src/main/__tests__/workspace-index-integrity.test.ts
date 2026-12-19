import { createHash } from 'node:crypto';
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
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime/runtime/errors';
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
  assertCoworkChatRootPresent,
  checkCoworkExternalFolder,
  withWorkspaceDirectoryWrite,
} from '../lib/cowork-folder-guard';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  getArchivedContainerManifestPath,
  getWorktreeDiscoveryFilePath,
  getWorkspaceConfigPath,
  getWorkspaceHomeDir,
  getWorkspaceWorkEntriesFilePath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreesFilePath,
} from '../lib/paths';
import { withW5RepositoryLock } from '../lib/w5-repository-locks';
import {
  isWorkspaceWorktreeRecentlyRemoved,
  readWorkspaceWorktreesUnlocked,
  removeWorkspaceWorktrees,
  setBeforeProjectPluginDefaultsChangeHandler,
  updateWorkspaceOwnership,
} from '../lib/workspace-persistence';
import { readPersonalProjectPreviewRows } from '../services/personal-project-preview-rows';
import { getPrimaryProjectConfigFilePath } from '../lib/canopy-json';
import { withPersonalProjectPreviewDeadline } from '../services/personal-project-preview';
import { flushPreferencesWrites } from '../lib/preferences-store';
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
  readFileSync,
  realpathSync,
  rmSync,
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
      // reconcile (CAN-10387): one plugin-layer reconcile per sent save,
      // never another in the Cowork wrapper.
      const afterSaves: string[] = [];
      const wrapperReconciles = jest.spyOn(
        pluginDefaultsLayer,
        'reconcileManifestPluginDefaults',
      );
      settingsDaemon(order, {
        afterSave: async ({ workspaceId }) => {
          afterSaves.push(workspaceId);
          await pluginDefaultsLayer.reconcileDaemonPluginDefaults(workspaceId);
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
