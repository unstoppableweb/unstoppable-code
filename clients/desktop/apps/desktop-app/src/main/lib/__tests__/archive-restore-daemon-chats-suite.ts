import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import * as directoryFlush from '@canopy/core-platform/directory-flush';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { emptyChatMigrationSource } from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-migration';
import type * as Repositories from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type * as Storage from '@canopy/core-runtime/storage';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import {
  buildCodeReviewScopeKey,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type ArchivedContainerRestoreResponse,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_SCOPE_FENCE_TTL_MS,
  CoreChatScopeFlatSplitResultSchema,
  CoreChatTabsAdhocMigrateParamsSchema,
  CoreChatSnapshotGetResultSchema,
  CoreChatTabsAdhocMigrateResultSchema,
  type CanopyCallerDescriptor,
  type CanopyQueryResult,
  type CoreChatTabsAdhocMigrateParams,
  type CoreChatTabsAdhocMigrateResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import {
  addFormat4OnlyContent,
  FORMAT_4_ONLY_CONTENT,
  FORMAT_4_ONLY_TEXT,
  readFormat4OnlyContent,
} from '../../../../../core-daemon/src/__tests__/format4-archive-fixtures';
import {
  saveOldChats,
  storedChatFormat,
} from '../../../../../../packages/core-runtime/src/node/chat/storage/__tests__/old-chat-storage-fixtures';
import { registerArchiveDeleteLiveWorktreeSuite } from './archive-delete-live-worktree-suite';
import type * as DaemonLiveSessions from '../../../../../core-daemon/src/chat-live-sessions';
import type * as DaemonPorts from '../../../../../core-daemon/src/chat-host-ports';
import type * as DaemonReads from '../../../../../core-daemon/src/chat-host-reads';
import type * as DaemonRepositoryOptions from '../../../../../core-daemon/src/chat-host-repository-options';
import type * as DaemonRowSource from '../../../../../core-daemon/src/worktree-row-source';
import type * as DaemonScope from '../../../../../core-daemon/src/chat-host-scope';
import type * as DaemonSessions from '../../../../../core-daemon/src/chat-host-sessions';
import type * as DaemonStandalone from '../../../../../core-daemon/src/chat-host-standalone';
import * as browserLifecycle from '../../browser/browser-profile-lifecycle';
import * as fenceHold from '../../canopy-runtime/chat-scope-fence-hold';
import { DAEMON_CHAT_SCOPE_FENCE_RENEW_MS } from '../../canopy-runtime/daemon-chat-scope-fence';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
} from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import { withWindow } from '../../canopy-runtime/__tests__/scheduled-send-time-window-suite';
import * as scopeRoute from '../../canopy-runtime/daemon-chat-scope-route';
import type { DaemonChatScopeWrite } from '../../canopy-runtime/daemon-chat-scope-route';
import type {
  DaemonChatScopeSplit,
  DaemonChatScopeSplitUndo,
} from '../../canopy-runtime/daemon-chat-scope-split-route';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { inProcessPlanWriteRoute } from '../../__tests__/helpers/in-process-plan-writes';
import { captureWorkEntryArchivedContainer } from '../archived-container-capture';
import { applyArchivedContainerRetention } from '../archived-container-retention';
import { restoreArchivedContainer } from '../archived-container-restore';
import * as archivedContainers from '../archived-containers';
import * as ledgerLifecycle from '../../ledger/lifecycle';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  releaseChatScopeWriterLock,
  withArchiveCaptureReservation,
} from '../chat-delta-journal/writer-lock';
import { chatHostDiagnosticsPort } from '../chat-host-ports/diagnostics';
import {
  ChatStorageV2,
  type ChatMigrationCheckpoint,
} from '../chat-storage-v2';
import {
  appendWorkEntryRows,
  createWorkEntry,
  listWorkEntries,
  removeWorkEntryRow,
} from '../cowork-work-entries';
import {
  getArchivedContainerAttachmentsDir,
  getArchivedContainerDir,
  getArchivedContainerManifestPath,
  getArchivedContainersRootDir,
  getPlanExploreRegistryFilePath,
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceWorktreeDir,
  getWorktreeAttachmentsDir,
  getWorktreeDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import * as planWriteRoute from '../daemon-plan-write-route';
import { createTrackedPlan, listTrackedPlans } from '../plan-persistence';
import { refreshWorkspaceRegistries } from '../sidebar-items';
import { archiveWorkEntry } from '../work-entry-archive';
import { setWorkspaceTargetHoldConfirmer } from '../workspace-target-exclusion';
import { readWorkspaceWorktrees } from '../workspace-persistence';
import { registerCodeReviewTarget } from '../code-review-registry';
import { resolveTrackedPlansFilePath } from '../resolve-worktree';
import * as purgeQueue from '../worktree-data-purge-queue';
import { getWorktreeItemStore } from '../worktree-item-store';
import {
  archiveSingleRepoWorktree,
  createSingleRepoWorktree,
} from '../worktree-service';
import { listWorktreeRecovery } from '../worktree-recovery-description';
import { finishWorktreeRecovery } from '../worktree-recovery-finish';
import { refuseWipes } from './fixtures/refused-chat-wipes';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';

const TIMEOUT_MS = 120_000;
const CODE_PROJECT = 'restore-code';
const COWORK_PROJECT = 'restore-cowork';
const AT = '2026-12-01T00:00:00.000Z';

export type Scope = { readonly projectId: string; readonly worktreeId: string };
type Mutation = Parameters<ChatStateV2Repository['transact']>[1][number];
type Tab = Extract<Mutation, { type: 'tab.created' }>['tab'];
type ChatFiles = Pick<
  Awaited<ReturnType<ChatStateV2Repository['getState']>>,
  'tabsFile' | 'archivesFile'
>;
type Handler = (params: unknown, context: CanopyHandlerContext) => unknown;
type WriteAny = (
  operation: string,
  params: unknown,
  attempt: Parameters<DaemonChatScopeSplit>[1],
) => Promise<unknown>;

type ImportFault = 'refused' | 'reply-lost' | 'opened-first';

export interface DaemonChats {
  readonly repository: ChatStateV2Repository;
  readonly write: DaemonChatScopeWrite;
  readonly clock: { aheadMs: number };
  readonly migrate: (
    params: CoreChatTabsAdhocMigrateParams,
  ) => Promise<CoreChatTabsAdhocMigrateResult>;
  readonly copyOldBotChats: (
    projectId?: string,
  ) => Promise<
    readonly { readonly entryId: string; readonly createdAt: string }[]
  >;
  readonly openProject: (projectId: string) => Promise<void>;
  readonly split: DaemonChatScopeSplit;
  readonly splitUndo: DaemonChatScopeSplitUndo;
  readonly snapshot: (
    scope: Scope,
  ) => Promise<CanopyQueryResult<'core.chat.snapshot.get'>>;
  readonly running: (Scope & { readonly chatId: string })[];
  readonly activeSessions: (params: unknown) => Promise<unknown>;
  readonly faults: ImportFault[];
  readonly importKeys: string[];
  readonly importFailures: string[];
  readonly captureFailures: string[];
  readonly directoryOf: (scope: Scope) => string;
  readonly asPromotingBuild: (
    work: (repository: ChatStateV2Repository) => Promise<void>,
  ) => Promise<void>;
  readonly release: () => Promise<void>;
}

interface DaemonModules {
  readonly storage: typeof Storage;
  readonly repositories: typeof Repositories;
  readonly rowSource: typeof DaemonRowSource;
  readonly ports: typeof DaemonPorts;
  readonly reads: typeof DaemonReads;
  readonly scope: typeof DaemonScope;
  readonly sessions: typeof DaemonSessions;
  readonly standalone: typeof DaemonStandalone;
  readonly liveSessions: typeof DaemonLiveSessions;
  readonly repositoryOptions: typeof DaemonRepositoryOptions;
}

async function loadDaemonModules(): Promise<DaemonModules> {
  let loaded: DaemonModules | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = {
      storage: await import('@canopy/core-runtime/storage'),
      repositories:
        await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository'),
      rowSource:
        await import('../../../../../core-daemon/src/worktree-row-source'),
      ports: await import('../../../../../core-daemon/src/chat-host-ports'),
      reads: await import('../../../../../core-daemon/src/chat-host-reads'),
      scope: await import('../../../../../core-daemon/src/chat-host-scope'),
      sessions:
        await import('../../../../../core-daemon/src/chat-host-sessions'),
      standalone:
        await import('../../../../../core-daemon/src/chat-host-standalone'),
      liveSessions:
        await import('../../../../../core-daemon/src/chat-live-sessions'),
      repositoryOptions:
        await import('../../../../../core-daemon/src/chat-host-repository-options'),
    };
  });
  if (!loaded) throw new Error('The daemon modules did not load');
  return loaded;
}

let daemonModules: Promise<DaemonModules> | undefined;

export async function startDaemonChats(
  dataRoot: string,
  { refusesRetiringTasks = false } = {},
): Promise<DaemonChats> {
  const {
    storage: { STORAGE_OWNERSHIP },
    repositories,
    rowSource: { installDaemonWorktreeRowSource },
    ports: { installDaemonChatHostPorts },
    reads: daemonReads,
    scope: daemonScope,
    sessions: daemonSessions,
    standalone: daemonStandalone,
    liveSessions: { createDaemonChatLiveSessions },
    repositoryOptions: { DAEMON_CHAT_REPOSITORY_OPTIONS },
  } = await (daemonModules ??= loadDaemonModules());
  const releaseRows = installDaemonWorktreeRowSource(dataRoot);
  const releasePorts = installDaemonChatHostPorts({ dataRoot });
  const options = {
    ...DAEMON_CHAT_REPOSITORY_OPTIONS,
    writerPrincipal: 'daemon',
    ownershipRows: STORAGE_OWNERSHIP,
    ...(refusesRetiringTasks && {
      isRetiringWorkEntry: (scope: Scope): Promise<boolean> =>
        daemonScope.isRetiringWorkEntry(dataRoot, scope),
    }),
  } as const;
  const repository = new repositories.ChatStateV2Repository(options);
  const clock = { aheadMs: 0 };
  const fences = new daemonScope.ChatScopeFenceRegistry({
    now: (): number => Date.now() + clock.aheadMs,
    storageIdentity: daemonScope.chatScopeStorageIdentity,
  });
  const instructions: Readonly<Record<string, Handler | undefined>> =
    daemonScope.createDaemonChatScopeModule({
      getRepository: () => repository,
      getFences: () => fences,
      dataRoot,
      ownership: STORAGE_OWNERSHIP,
    }).handlers.instructions;
  const standaloneInstructions: Readonly<Record<string, Handler | undefined>> =
    daemonStandalone.createDaemonChatStandaloneModule({
      dataRoot,
      getRepository: () => repository,
      admitScopeWrite: (scope, run) => {
        if (fences.refusesCommand(scope))
          throw new Error('The chats are being deleted');
        return fences.runAdmitted(scope, run);
      },
      ownershipRows: STORAGE_OWNERSHIP,
    }).handlers.instructions;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:chat-scope',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [...daemonScope.DAEMON_CHAT_SCOPE_PEER_GRANTS],
  };
  const running: DaemonChats['running'] = [];
  const attempts = {
    running: (scope: Scope): Promise<DaemonChats['running']> =>
      Promise.resolve(
        running.filter(
          ({ projectId, worktreeId }) =>
            projectId === scope.projectId && worktreeId === scope.worktreeId,
        ),
      ),
  } as unknown as Parameters<
    typeof createDaemonChatLiveSessions
  >[0]['attempts'];
  const sessionQueries: Readonly<Record<string, Handler | undefined>> =
    daemonSessions.createDaemonChatSessionModule({
      dataRoot,
      ownership: STORAGE_OWNERSHIP,
      getQueue: () => undefined,
      liveSessions: createDaemonChatLiveSessions({
        attempts,
        getRepository: () => repository,
      }),
    }).handlers.queries;
  const readQueries: Readonly<Record<string, Handler | undefined>> =
    daemonReads.createDaemonChatReadsModule({
      getRepository: () => repository,
      dataRoot,
      ownershipRows: STORAGE_OWNERSHIP,
    }).handlers.queries;
  const faults: ImportFault[] = [];
  const importKeys: string[] = [];
  const importFailures: string[] = [];
  const captureFailures: string[] = [];
  const write: DaemonChatScopeWrite = async (operation, params, attempt) => {
    const serve = instructions[operation];
    if (!serve) throw new Error(`${operation} is not served`);
    attempt.markReached();
    attempt.markDispatched();
    const meta: unknown = Reflect.get(Object(params), '_meta');
    const key: unknown = Reflect.get(Object(meta), 'idempotencyKey');
    const isImport = operation === 'core.chat.scope.import';
    const fault = isImport ? faults.shift() : undefined;
    if (isImport) importKeys.push(String(key));
    if (fault === 'opened-first') {
      const { scope } = params as unknown as { scope: Scope };
      await repository.getRevision(scope);
    }
    if (fault === 'refused')
      throw new CanopyClientError({
        kind: 'failed_precondition',
        message: 'The import was refused',
        retry: { kind: 'never' },
      });
    let served: unknown;
    try {
      served = await serve(params, {
        requestId: `${operation}-${String(key)}`,
        caller,
        lease: { leaseId: 'electron-main-chat-scope' },
        metadata: typeof key === 'string' ? { idempotencyKey: key } : {},
        signal: new AbortController().signal,
      });
    } catch (error) {
      const cause: unknown = Reflect.get(Object(error), 'runtimeCause');
      if (isImport) importFailures.push(String(cause ?? error));
      if (operation === 'core.chat.scope.capture')
        captureFailures.push(String(cause ?? error));
      throw error;
    }
    if (fault === 'reply-lost') throw new CanopyOutcomeUnknownError();
    return served as never;
  };
  return {
    repository,
    write,
    clock,
    split: (params, attempt): ReturnType<DaemonChatScopeSplit> =>
      (write as unknown as WriteAny)(
        'core.chat.scope.split',
        params,
        attempt,
      ) as ReturnType<DaemonChatScopeSplit>,
    splitUndo: (params, attempt): ReturnType<DaemonChatScopeSplitUndo> =>
      (write as unknown as WriteAny)(
        'core.chat.scope.split.undo',
        params,
        attempt,
      ) as ReturnType<DaemonChatScopeSplitUndo>,
    snapshot: async ({
      projectId,
      worktreeId,
    }): Promise<CanopyQueryResult<'core.chat.snapshot.get'>> => {
      const serve = readQueries['core.chat.snapshot.get'];
      if (!serve) throw new Error('The chat snapshot is not served');
      const served = await serve(
        { scope: { workspaceId: projectId, worktreeId } },
        {
          requestId: 'chat-snapshot',
          caller,
          lease: { leaseId: 'electron-main-chat-reads' },
          metadata: {},
          signal: new AbortController().signal,
        },
      );
      return CoreChatSnapshotGetResultSchema.parse(served);
    },
    migrate: async (params): Promise<CoreChatTabsAdhocMigrateResult> => {
      const serve = instructions['core.chat.tabs.adhocMigrate'];
      if (!serve) throw new Error('The chat migration is not served');
      const wire = CoreChatTabsAdhocMigrateParamsSchema.parse(params);
      const served = await serve(wire, {
        requestId: 'adhoc-migrate',
        caller,
        lease: { leaseId: 'electron-main-chat-scope' },
        metadata: {},
        signal: new AbortController().signal,
      });
      return CoreChatTabsAdhocMigrateResultSchema.parse(served);
    },
    copyOldBotChats: async (
      projectId = APP_ADVISOR_PROJECT_ID,
    ): ReturnType<DaemonChats['copyOldBotChats']> => {
      const serve = instructions['core.chat.scope.flatSplit'];
      if (!serve) throw new Error('The old Bot chat move is not served');
      const served = await serve(
        {
          projectId,
          step: 'copy',
          _meta: { idempotencyKey: randomUUID() },
        },
        {
          requestId: 'old-bot-chats',
          caller,
          lease: { leaseId: 'electron-main-chat-scope' },
          metadata: {},
          signal: new AbortController().signal,
        },
      );
      const result = CoreChatScopeFlatSplitResultSchema.parse(served);
      if (result.outcome !== 'copied')
        throw new Error('The old Bot chats were not copied');
      return result.entries;
    },
    openProject: async (projectId): Promise<void> => {
      const serve = standaloneInstructions['core.chat.standalone.init'];
      if (!serve) throw new Error('Opening a chat project is not served');
      await serve(
        { projectId },
        {
          requestId: 'open-project',
          caller,
          lease: { leaseId: 'electron-main-chat-scope' },
          metadata: {},
          signal: new AbortController().signal,
        },
      );
    },
    running,
    activeSessions: async (params): Promise<unknown> => {
      const serve = sessionQueries['core.chat.sessions.active.list'];
      if (!serve) throw new Error('The live chat list is not served');
      return await serve(params, {
        requestId: 'active-sessions',
        caller,
        lease: { leaseId: 'electron-main-chat-reads' },
        metadata: {},
        signal: new AbortController().signal,
      });
    },
    faults,
    importKeys,
    importFailures,
    captureFailures,
    directoryOf: daemonScope.chatScopeStorageIdentity,
    asPromotingBuild: async (work): Promise<void> => {
      const promoting = new repositories.ChatStateV2Repository({
        ...options,
        format4Promotion: (): boolean => true,
      });
      try {
        await work(promoting);
      } finally {
        await promoting.drainAll();
      }
    },
    release: async (): Promise<void> => {
      await fences.dispose();
      await repository.drainAll();
      releasePorts();
      releaseRows();
    },
  };
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
}

export async function writeJson(
  filePath: string,
  value: unknown,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function createRepository(
  root: string,
  name = 'app',
): Promise<string> {
  const origin = path.join(root, `${name}.git`);
  const work = path.join(root, name);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', '-o', 'origin', origin, work], {
    stdio: 'pipe',
  });
  for (const [key, value] of [
    ['core.hooksPath', os.devNull],
    ['user.name', 'Canopy Test'],
    ['user.email', 'test@canopy.example'],
    ['commit.gpgsign', 'false'],
  ])
    git(work, ['config', key, value]);
  git(work, ['checkout', '-q', '-B', 'main']);
  await writeFile(path.join(work, 'README.md'), 'base\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'base']);
  git(work, ['push', '-q', '-u', 'origin', 'main']);
  return work;
}

export const chat = (id: string, fields: Partial<Tab> = {}): Tab => ({
  id,
  title: id,
  createdAt: AT,
  providerType: 'claude',
  messages: [
    {
      id: `${id}-m1`,
      role: 'user',
      blocks: [{ type: 'text', text: `said in ${id}` }],
      timestamp: 1,
    },
  ],
  ...fields,
});

export function registerArchiveRestoreDaemonChatsSuite(): void {
  describe('CAN-9912: an archive restores with its chats while core-daemon owns chat storage', () => {
    let root = '';
    let originalDataDir: string | undefined;
    let uninstallRowSource: () => void;
    let closeW5Store: (() => Promise<void>) | undefined;
    let runtime: DesktopCanopyDispatcher;
    let daemon: DaemonChats;

    beforeAll(() => {
      uninstallRowSource = installDesktopWorktreeRowSource();
    });
    afterAll(() => {
      uninstallRowSource();
    });

    beforeEach(async () => {
      root = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'canopy-restore-chats-')),
      );
      const repos = path.join(root, 'repos');
      await mkdir(repos);
      const repoPath = await createRepository(repos);
      originalDataDir = process.env.CANOPY_DATA_DIR;
      const dataRoot = path.join(root, 'data');
      process.env.CANOPY_DATA_DIR = dataRoot;
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: CODE_PROJECT,
            name: 'Code',
            type: 'single-repo',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
          {
            id: COWORK_PROJECT,
            name: 'Cowork',
            type: 'cowork',
            color: 'blue',
            collapsed: false,
            order: 1,
          },
        ],
      });
      await writeJson(getWorkspaceConfigPath(CODE_PROJECT), {
        version: 1,
        type: 'single-repo',
        repoPath,
      });
      await writeJson(getWorkspaceConfigPath(COWORK_PROJECT), {
        version: 1,
        type: 'cowork',
        repos: [],
      });
      closeW5Store = await installRoutedW5GoldenStore();
      runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
      await refreshWorkspaceRegistries();
      daemon = await startDaemonChats(dataRoot);
      const real = scopeRoute.createChatScopeRoute;
      jest
        .spyOn(scopeRoute, 'createChatScopeRoute')
        .mockImplementation((options) =>
          real({ ...options, daemon: daemon.write }),
        );
      setChatScopeDeletionForTests(
        createChatScopeDeletion({
          route: () => scopeRoute.createChatScopeRoute(),
          revokeScopeSecrets: () => Promise.resolve(),
        }),
      );
      jest
        .spyOn(browserLifecycle, 'withBrowserTaskOwnerRemoval')
        .mockImplementation((_projectId, _worktreeId, removeOwner) =>
          removeOwner(),
        );
    }, TIMEOUT_MS);

    afterEach(async () => {
      await settleDetachedWork();
      setChatScopeDeletionForTests();
      jest.restoreAllMocks();
      await runtime.shutdown();
      await daemon.release();
      await closeW5Store?.();
      if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = originalDataDir;
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }, TIMEOUT_MS);

    async function seed(scope: Scope): Promise<void> {
      await daemon.repository.transact(
        scope,
        [
          { type: 'tab.created', tab: chat('plain') },
          {
            type: 'tab.created',
            tab: chat('lost-session', { sdkSessionId: 'no-such-transcript' }),
          },
          {
            type: 'archive.upserted',
            entry: {
              tab: chat('archived'),
              archivedAt: new Date().toISOString(),
              turnCount: 1,
            },
          },
        ],
        { source: 'renderer-command', mutationId: `seed-${scope.worktreeId}` },
      );
    }

    async function chatsOf(scope: Scope): Promise<{
      live: { id: string; readOnly: boolean; text: string }[];
      archived: { id: string; text: string }[];
      notes: string[];
    }> {
      const { tabsFile, archivesFile } = await daemon.repository.getState(
        scope,
        {
          chatIds: [
            'plain',
            'lost-session',
            'archived',
            'old-live',
            'old-second',
            'old-archived',
          ],
        },
      );
      const textOf = (tab: Tab): string =>
        tab.messages
          .flatMap(({ blocks }) => blocks)
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('');
      return {
        live: tabsFile.tabs.map((tab) => ({
          id: tab.id,
          readOnly: tab.readOnly === true,
          text: textOf(tab),
        })),
        archived: archivesFile.archived.map(({ tab }) => ({
          id: tab.id,
          text: textOf(tab),
        })),
        notes: tabsFile.tabs.flatMap((tab) =>
          (tab.pendingSystemInstructions ?? []).map(({ id }) => id),
        ),
      };
    }

    const RESTORED = {
      live: [
        { id: 'plain', readOnly: false, text: 'said in plain' },
        { id: 'lost-session', readOnly: true, text: 'said in lost-session' },
      ],
      archived: [{ id: 'archived', text: 'said in archived' }],
    };

    async function archiveState(scope: Scope): Promise<unknown> {
      const directory = getArchivedContainerDir(
        scope.projectId,
        scope.worktreeId,
      );
      const entries = await readdir(directory, {
        recursive: true,
        withFileTypes: true,
      });
      const files = entries
        .filter((entry) => entry.isFile() && entry.name !== 'container.json')
        .map((entry) => path.join(entry.parentPath, entry.name))
        .sort();
      const { diskUsage: _measured, ...manifest } =
        await archivedContainers.readArchivedContainerManifest(
          scope.projectId,
          scope.worktreeId,
        );
      void _measured;
      expect(manifest.restoredTo).toBeUndefined();
      return {
        manifest,
        files: await Promise.all(
          files.map(
            async (file) =>
              `${path.relative(directory, file)} ${createHash('sha256')
                .update(await readFile(file))
                .digest('hex')}`,
          ),
        ),
      };
    }

    async function archiveEntry(
      projectId: string,
      entryId: string,
    ): Promise<void> {
      const entry = (await listWorkEntries(projectId)).find(
        ({ id }) => id === entryId,
      );
      if (!entry) throw new Error('Expected the Work Entry');
      await scopeRoute
        .createChatScopeRoute()
        .archiveWorkEntry({ projectId, worktreeId: entryId }, (captureChats) =>
          captureWorkEntryArchivedContainer({
            workspaceId: projectId,
            entryId,
            entryTitle: 'Restore me',
            entryCreatedAt: entry.createdAt,
            retentionDays: 7,
            captureChats,
          }),
        );
      await removeWorkEntryRow(projectId, entryId);
    }

    const kinds = {
      worktree: {
        projectId: CODE_PROJECT,
        create: async (): Promise<string> => {
          const created = await createSingleRepoWorktree({
            workspaceId: CODE_PROJECT,
            branchName: 'feature/restore-me',
            allowBaseBranchNetwork: false,
            startPostCreateSetup: false,
            seedPanelLayoutMode: false,
            deferGitSetup: false,
          });
          return created.id;
        },
        archive: async (worktreeId: string): Promise<void> => {
          await archiveSingleRepoWorktree({
            workspaceId: CODE_PROJECT,
            worktreeId,
            deleteBranch: false,
          });
        },
        listed: async (): Promise<string[]> =>
          (await readWorkspaceWorktrees(CODE_PROJECT)).map(({ uuid }) => uuid),
      },
      'work entry': {
        projectId: COWORK_PROJECT,
        create: async (): Promise<string> => {
          const { entry } = await createWorkEntry(COWORK_PROJECT, {
            title: 'Restore me',
            seedPanelLayoutMode: false,
          });
          return entry.id;
        },
        archive: (entryId: string): Promise<void> =>
          archiveEntry(COWORK_PROJECT, entryId),
        listed: async (): Promise<string[]> =>
          (await listWorkEntries(COWORK_PROJECT)).map(({ id }) => id),
      },
    } as const;
    type Kind = keyof typeof kinds;
    const KINDS = ['worktree', 'work entry'] as const satisfies readonly Kind[];

    async function archived(
      kind: Kind,
      chats: 'some' | 'none' | ((scope: Scope) => Promise<void>) = 'some',
    ): Promise<Scope> {
      const { projectId, create, archive, listed } = kinds[kind];
      const scope = { projectId, worktreeId: await create() };
      await settleDetachedWork();
      if (chats === 'some') await seed(scope);
      else if (chats !== 'none') await chats(scope);
      await archive(scope.worktreeId);
      await settleDetachedWork();
      expect(await listed()).toEqual([]);
      return scope;
    }

    const restore = (scope: Scope): Promise<ArchivedContainerRestoreResponse> =>
      restoreArchivedContainer(scope.projectId, scope.worktreeId);

    function restoredScope(
      scope: Scope,
      response: ArchivedContainerRestoreResponse,
    ): Scope {
      const worktreeId =
        response.restoredWorktreeId ?? response.restoredEntryId;
      if (!worktreeId) throw new Error('Expected a restored destination');
      return { projectId: scope.projectId, worktreeId };
    }

    async function expectRestored(
      kind: Kind,
      scope: Scope,
      response: ArchivedContainerRestoreResponse,
    ): Promise<void> {
      const destination = restoredScope(scope, response);
      expect(await kinds[kind].listed()).toEqual([destination.worktreeId]);
      expect(await chatsOf(destination)).toMatchObject(RESTORED);
    }

    describe('an error after the archive is marked as restored', () => {
      const recordOf = (scope: Scope): string =>
        path.join(
          getArchivedContainerDir(scope.projectId, scope.worktreeId),
          'container.json',
        );

      async function filesOnlyArchive(): Promise<Scope> {
        const repoPath = path.join(root, 'repos', 'app');
        const scope = await archived('worktree', async (created) => {
          const checkout = getWorkspaceWorktreeDir(
            created.projectId,
            created.worktreeId,
          );
          for (const [folder, text] of [
            [checkout, 'ours\n'],
            [repoPath, 'theirs\n'],
          ]) {
            await writeFile(path.join(folder, 'README.md'), text);
            git(folder, ['commit', '-q', '-a', '-m', text.trim()]);
          }
          expect(() => {
            git(checkout, ['merge', 'main']);
          }).toThrow();
          await seed(created);
        });
        expect(
          await archivedContainers.readArchivedContainerManifest(
            scope.projectId,
            scope.worktreeId,
          ),
        ).toMatchObject({ version: 3 });
        return scope;
      }
      async function gitStateArchive(): Promise<Scope> {
        const scope = await archived('worktree');
        expect(
          await archivedContainers.readArchivedContainerManifest(
            scope.projectId,
            scope.worktreeId,
          ),
        ).toMatchObject({ version: 2 });
        return scope;
      }

      function failFlushAfterMark(scope: Scope): () => void {
        const flush = directoryFlush.flushDirectory;
        const folder = path.dirname(recordOf(scope));
        const failing = jest
          .spyOn(directoryFlush, 'flushDirectory')
          .mockImplementation(async (directory, options) => {
            if (
              directory === folder &&
              (await readFile(recordOf(scope), 'utf8')).includes('"restoredTo"')
            )
              throw new directoryFlush.DirectoryFlushError(
                'flush',
                new Error('The folder was not flushed'),
              );
            return flush(directory, options);
          });
        return () => failing.mockRestore();
      }

      async function expectSamePlaceFinished(
        kind: Kind,
        scope: Scope,
      ): Promise<void> {
        jest
          .spyOn(ledgerLifecycle, 'recordLedgerRestoreIntent')
          .mockResolvedValue('recorded');
        const mend = failFlushAfterMark(scope);
        await expect(restore(scope)).rejects.toBeInstanceOf(
          directoryFlush.DirectoryFlushError,
        );
        mend();
        await settleDetachedWork();
        const [worktreeId, ...others] = await kinds[kind].listed();
        expect(others).toEqual([]);
        if (!worktreeId)
          throw new Error('Expected the restored place in the list');
        const place = { projectId: scope.projectId, worktreeId };
        expect(await chatsOf(place)).toMatchObject(RESTORED);
        await daemon.repository.transact(
          place,
          [{ type: 'tab.created', tab: chat('started') }],
          {
            source: 'renderer-command',
            mutationId: 'started',
          },
        );
        const notes = path.join(
          getWorkspaceWorktreeDir(place.projectId, worktreeId),
          'notes.txt',
        );
        if (kind === 'worktree') await writeFile(notes, 'mine\n');

        expect(restoredScope(scope, await restore(scope))).toEqual(place);
        expect(await kinds[kind].listed()).toEqual([worktreeId]);
        const { tabsFile } = await daemon.repository.getState(place);
        expect(tabsFile.tabs.map(({ id }) => id)).toEqual(
          expect.arrayContaining(['plain', 'started']),
        );
        if (kind === 'worktree')
          expect(await readFile(notes, 'utf8')).toBe('mine\n');
        expect(
          await archivedContainers.listArchivedContainerManifests(
            scope.projectId,
          ),
        ).toEqual([]);
      }

      const allArchives: readonly [string, Kind, () => Promise<Scope>][] = [
        ['a task', 'work entry', (): Promise<Scope> => archived('work entry')],
        ['a worktree with Git state', 'worktree', gitStateArchive],
        ['a worktree with files only', 'worktree', filesOnlyArchive],
      ];

      function failReadAfterImport(): jest.SpyInstance {
        const read =
          archivedContainers.readArchivedContainerManifestIncludingExpired;
        return jest
          .spyOn(
            archivedContainers,
            'readArchivedContainerManifestIncludingExpired',
          )
          .mockImplementation((projectId, containerId) =>
            daemon.faults.length === 0
              ? Promise.reject(new Error('The record cannot be read'))
              : read(projectId, containerId),
          );
      }

      it.each(allArchives)(
        '%s that is not marked is taken back when its record cannot be read, and the next restore is whole',
        async (_, kind, make) => {
          const scope = await make();
          const unread = failReadAfterImport();
          daemon.faults.push('refused');
          await expect(restore(scope)).rejects.toThrow(
            'The import was refused',
          );
          await expect(
            archivedContainers.readArchivedContainerManifestIncludingExpired(
              scope.projectId,
              scope.worktreeId,
            ),
          ).rejects.toThrow('The record cannot be read');
          unread.mockRestore();
          await settleDetachedWork();
          expect(await kinds[kind].listed()).toEqual([]);
          await expectRestored(kind, scope, await restore(scope));
        },
        TIMEOUT_MS,
      );

      type LostRecord =
        | 'cannot be read once'
        | 'is away for a moment'
        | 'is damaged for good';

      function loseMarkedRecordOnce(
        scope: Scope,
        how: LostRecord,
      ): () => number {
        const read =
          archivedContainers.readArchivedContainerManifestIncludingExpired;
        const record = recordOf(scope);
        let losses = 0;
        jest
          .spyOn(
            archivedContainers,
            'readArchivedContainerManifestIncludingExpired',
          )
          .mockImplementation(async (projectId, containerId) => {
            const found = await read(projectId, containerId);
            if (!found.restoredTo || losses > 0) return found;
            losses += 1;
            if (how === 'cannot be read once')
              throw new Error('The record cannot be read');
            if (how === 'is damaged for good') {
              await writeFile(record, '{}');
              return read(projectId, containerId);
            }
            await rename(record, `${record}.away`);
            try {
              return await read(projectId, containerId);
            } finally {
              await rename(`${record}.away`, record);
            }
          });
        return () => losses;
      }

      describe.each<LostRecord>([
        'cannot be read once',
        'is away for a moment',
      ])('while its record %s', (how) => {
        it.each(allArchives)(
          '%s stays, and the next restore finishes the same one',
          async (_, kind, make) => {
            const scope = await make();
            const losses = loseMarkedRecordOnce(scope, how);
            await expectSamePlaceFinished(kind, scope);
            expect(losses()).toBe(1);
          },
          60_000,
        );
      });

      it.each(allArchives)(
        '%s stays when the record of its marked archive is damaged for good, also after a refused restore, and a worktree also after its deletion was refused',
        async (_, kind, make) => {
          const scope = await make();
          const losses = loseMarkedRecordOnce(scope, 'is damaged for good');
          const mend = failFlushAfterMark(scope);
          await expect(restore(scope)).rejects.toBeInstanceOf(
            directoryFlush.DirectoryFlushError,
          );
          mend();
          expect(losses()).toBe(1);
          await settleDetachedWork();
          const { projectId } = scope;
          const [worktreeId, ...others] = await kinds[kind].listed();
          expect(others).toEqual([]);
          expect(await chatsOf({ projectId, worktreeId })).toMatchObject(
            RESTORED,
          );
          expect(
            await archivedContainers.listArchivedContainerManifests(projectId),
          ).toEqual([]);
          await expect(restore(scope)).rejects.toThrow('Invalid archived');
          if (kind === 'worktree') {
            expect(worktreeId).toBe(scope.worktreeId);
            await expect(kinds[kind].archive(worktreeId)).rejects.toThrow();
          }
          await settleDetachedWork();
          expect(await kinds[kind].listed()).toEqual([worktreeId]);
          expect(await chatsOf({ projectId, worktreeId })).toMatchObject(
            RESTORED,
          );
        },
        60_000,
      );

      it.each(allArchives)(
        '%s stays with what is in it, and the next restore finishes the same one',
        async (_, kind, make) => {
          await expectSamePlaceFinished(kind, await make());
        },
        60_000,
      );
    });

    it.each([
      ['files only', 'the new worktree', 3, true],
      ['files only', 'the earlier worktree', 3, true],
      ['a kind that the window does not know', 'the new worktree', 0, true],
      ['Git state', 'the new worktree', 2, false],
      ['a task', 'the new task', 1, false],
    ] as const)(
      'saved prompts after a restore in the window from an archive of %s, when %s is deleted for good',
      async (_, goes, version, stay) => {
        const { useArchivedContainersStore } =
          await import('../../../renderer/src/stores/archivedContainersStore');
        const { useProjectsStore } =
          await import('../../../renderer/src/stores/projectsStore');
        const { useStandaloneChatStore } =
          await import('../../../renderer/src/stores/standaloneChatStore');
        const { usePipelineRunsStore } =
          await import('../../../renderer/src/stores/pipelineRunsStore');
        const stash =
          await import('../../../renderer/src/lib/promptStashStorage');
        const keepWhole = <State>(store: {
          getState: () => State;
          setState: (state: State, replace: true) => void;
        }): (() => void) => {
          const state = store.getState();
          return () => store.setState(state, true);
        };
        const putBack = [
          keepWhole(useArchivedContainersStore),
          keepWhole(useProjectsStore),
          keepWhole(useStandaloneChatStore),
          keepWhole(usePipelineRunsStore),
        ];
        const projectId = CODE_PROJECT;
        const [archiveId, made] = [randomUUID(), randomUUID()];
        const chatIds = ['in-both', 'in-the-earlier-only'];
        const saved = (): string[] =>
          chatIds.flatMap((id) => stash.readPromptStash(id).map(() => id));
        const owners = (): string[] =>
          ['', archiveId, made].filter((id) =>
            stash.hasPromptStashForScope(projectId, id),
          );
        let archives = version === 0 ? [] : [{ id: archiveId, version }];
        await withWindow(
          () => Promise.reject(new Error('No chat is shown')),
          async () => {
            const api: unknown = Reflect.get(globalThis.window, 'api');
            Reflect.set(Object(api), 'loadProjects', () =>
              Promise.reject(new Error('The list is not read here')),
            );
            Reflect.set(Object(api), 'archivedContainers', {
              list: () => Promise.resolve(archives),
              restore: () => {
                archives = [];
                return Promise.resolve({
                  kind: version === 1 ? 'work-entry' : 'worktree',
                  [version === 1 ? 'restoredEntryId' : 'restoredWorktreeId']:
                    made,
                  warnings: [],
                });
              },
            });
            for (const id of chatIds)
              stash.stashPrompt(
                id,
                [{ type: 'paragraph', children: [{ text: id }] }],
                stash.promptStashScope(projectId, archiveId),
              );
            useProjectsStore.setState({ projects: [] });
            const store = useArchivedContainersStore.getState();
            await store.loadForWorkspace(projectId);
            await store.restore(projectId, archiveId);
            expect(saved()).toEqual(chatIds);
            expect(owners()).toEqual([stay ? '' : made]);
            await store.settleDeleted(
              projectId,
              goes === 'the earlier worktree' ? archiveId : made,
            );
            expect(saved()).toEqual(stay ? chatIds : []);
            stash.removePromptStashesForProject(projectId);
            expect(saved()).toEqual([]);
          },
        ).finally(() => {
          for (const back of putBack) back();
        });
      },
      TIMEOUT_MS,
    );

    it.each(KINDS)(
      'brings a %s back with its live and archived chats',
      async (kind) => {
        const scope = await archived(kind);
        const response = await restore(scope);
        await expectRestored(kind, scope, response);
        expect(response.warnings.join('\n')).toContain('lost-session');
        if (kind === 'work entry')
          expect((await chatsOf(restoredScope(scope, response))).notes).toEqual(
            ['chat-address-changed'],
          );
      },
      TIMEOUT_MS,
    );

    it.each([
      ['worktree', 'v1'],
      ['work entry', 'v2'],
    ] as const)(
      'CAN-9907 brings a %s back whose chats nobody has opened since %s storage',
      async (kind, format) => {
        const old = (id: string, fields: Partial<Tab> = {}): Tab =>
          chat(id, { executionHarness: 'claude', model: 'opus', ...fields });
        const scope = await archived(kind, (target) =>
          saveOldChats(daemon.directoryOf(target), format, {
            tabs: [
              old('plain'),
              old('lost-session', { sdkSessionId: 'no-such-transcript' }),
            ],
            archived: [{ tab: old('archived'), archivedAt: AT, turnCount: 1 }],
          }),
        );
        await expectRestored(kind, scope, await restore(scope));
      },
      TIMEOUT_MS,
    );

    it(
      'archives a Task made from an old Bot chat before that old chat goes, and brings it back',
      async () => {
        const slot = {
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
        };
        const task = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'plain' };
        const old = (id: string): Tab =>
          chat(id, { executionHarness: 'claude', model: 'opus' });
        await saveOldChats(daemon.directoryOf(slot), 'v2', {
          tabs: [old('plain'), old('old-second')],
        });
        await appendWorkEntryRows(
          task.projectId,
          (await daemon.copyOldBotChats()).map(({ entryId, createdAt }) => ({
            id: entryId,
            createdAt,
          })),
        );
        const { repository } = daemon;
        const transactWith = repository.transactWith.bind(repository);
        const archivedBefore: string[] = [];
        jest
          .spyOn(repository, 'transactWith')
          .mockImplementation(async (scope, ...rest) => {
            if (scope.worktreeId === slot.worktreeId) {
              const { tabs } =
                await archivedContainers.readArchivedContainerChats(
                  task.projectId,
                  task.worktreeId,
                );
              archivedBefore.push(...tabs.map(({ id }) => id));
            }
            return transactWith(scope, ...rest);
          });

        await archiveEntry(task.projectId, task.worktreeId);
        expect(archivedBefore).toEqual(['plain']);
        expect((await chatsOf(slot)).live.map(({ id }) => id)).toEqual([
          'old-second',
        ]);

        const destination = restoredScope(task, await restore(task));
        expect((await chatsOf(destination)).live).toEqual([
          { id: 'plain', readOnly: false, text: 'said in plain' },
        ]);
      },
      TIMEOUT_MS,
    );

    it.each(['worktree'] as const)(
      'brings a %s back whose archive holds no chats',
      async (kind) => {
        const scope = await archived(kind, 'none');
        const response = await restore(scope);
        const destination = restoredScope(scope, response);
        expect(await kinds[kind].listed()).toEqual([destination.worktreeId]);
        expect(await chatsOf(destination)).toMatchObject({
          live: [],
          archived: [],
        });
      },
      TIMEOUT_MS,
    );

    it.each(KINDS)(
      'a refused import, one nobody answers for and a failure after it each leave the archive of a %s whole, and the next restore brings each chat back once',
      async (kind) => {
        const scope = await archived(kind);
        const before = await archiveState(scope);
        const expectRolledBack = async (): Promise<void> => {
          await settleDetachedWork();
          expect(await kinds[kind].listed()).toEqual([]);
          expect(await archiveState(scope)).toEqual(before);
        };
        daemon.faults.push('refused');
        await expect(restore(scope)).rejects.toThrow('The import was refused');
        await expectRolledBack();

        daemon.faults.push('reply-lost', 'reply-lost');
        await expect(restore(scope)).rejects.toBeInstanceOf(
          CanopyOutcomeUnknownError,
        );
        await expectRolledBack();
        const unanswered = daemon.importKeys.at(-1);

        const commitArchive = archivedContainers.commitArchivedContainer;
        let failed = false;
        const commit = jest
          .spyOn(archivedContainers, 'commitArchivedContainer')
          .mockImplementation((manifest, operation) => {
            if (manifest.restoredTo && !failed) {
              failed = true;
              return Promise.reject(new Error('The archive was not marked'));
            }
            return commitArchive(manifest, operation);
          });
        await expect(restore(scope)).rejects.toThrow(
          'The archive was not marked',
        );
        commit.mockRestore();
        await expectRolledBack();

        daemon.importKeys.length = 0;
        daemon.faults.push('reply-lost');
        await expectRestored(kind, scope, await restore(scope));
        expect(daemon.importKeys).toHaveLength(2);
        expect(new Set(daemon.importKeys).size).toBe(1);
        expect(daemon.importKeys).not.toContain(unanswered);
      },
      TIMEOUT_MS,
    );

    type Stuck =
      | 'its own chats'
      | 'its code review chat'
      | 'the chat of its plan'
      | 'the chat of a plan it cannot look up';

    async function stickTo(owner: Scope, stuck: Stuck): Promise<void> {
      if (stuck === 'its own chats') {
        refuseWipes(daemon, 'at the start', () => [owner]);
        return;
      }
      const review = buildCodeReviewScopeKey(owner.projectId, owner.worktreeId);
      const aside =
        stuck === 'its code review chat'
          ? { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: review }
          : { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: 'a-plan' };
      if (stuck === 'its code review chat')
        await registerCodeReviewTarget(review, owner);
      else
        await writeJson(getPlanExploreRegistryFilePath(), {
          version: 1,
          targets: { 'a-plan': owner },
        });
      await mkdir(daemon.directoryOf(aside), { recursive: true });
      await daemon.repository.transact(
        aside,
        [{ type: 'tab.created', tab: chat('beside') }],
        { source: 'renderer-command', mutationId: 'seed-beside' },
      );
      if (stuck === 'the chat of a plan it cannot look up') {
        const plans = resolveTrackedPlansFilePath(
          owner.projectId,
          owner.worktreeId,
        );
        await mkdir(path.dirname(plans), { recursive: true });
        await writeFile(plans, '{ damaged');
      }
      refuseWipes(daemon, 'at the start', () => [aside]);
    }

    it.each<
      [
        Kind,
        archive: 'Task' | 'with Git' | 'files only',
        Stuck,
        outcome: 'goes' | 'stays',
      ]
    >([
      ['work entry', 'Task', 'its own chats', 'goes'],
      ['worktree', 'with Git', 'its own chats', 'stays'],
      ['worktree', 'with Git', 'its code review chat', 'goes'],
      ['worktree', 'with Git', 'the chat of its plan', 'goes'],
      ['worktree', 'with Git', 'the chat of a plan it cannot look up', 'goes'],
      ['worktree', 'files only', 'its own chats', 'goes'],
      ['worktree', 'files only', 'its code review chat', 'goes'],
      ['worktree', 'files only', 'the chat of its plan', 'goes'],
      [
        'worktree',
        'files only',
        'the chat of a plan it cannot look up',
        'goes',
      ],
    ])(
      'CAN-11310: a failed restore works as before when a chat wipe fails too (%s, archive %s, %s): the restored row %s',
      async (kind, archive, stuck, outcome) => {
        const scope = await archived(kind, async (source) => {
          await seed(source);
          if (archive !== 'files only') return;
          const checkout = getWorktreeDir(source.projectId, source.worktreeId);
          await writeFile(path.join(checkout, 'pending.txt'), 'new\n');
          git(checkout, ['add', '-N', 'pending.txt']);
        });
        const saved = await archivedContainers.readArchivedContainerManifest(
          scope.projectId,
          scope.worktreeId,
        );
        if (kind === 'worktree')
          expect(saved.version).toBe(archive === 'files only' ? 3 : 2);
        const queued = jest.spyOn(purgeQueue, 'queueWorktreeDataPurge');
        const purged = jest.spyOn(getWorktreeItemStore(), 'purge');
        const commitArchive = archivedContainers.commitArchivedContainer;
        const restored: Scope[] = [];
        jest
          .spyOn(archivedContainers, 'commitArchivedContainer')
          .mockImplementation(async (manifest, operation) => {
            if (!manifest.restoredTo) return commitArchive(manifest, operation);
            const owner = {
              projectId: scope.projectId,
              worktreeId: manifest.restoredTo.id,
            };
            restored.push(owner);
            await stickTo(owner, stuck);
            throw new Error('The archive was not marked');
          });

        await expect(restore(scope)).rejects.toThrow(
          'The archive was not marked',
        );
        await settleDetachedWork();
        const [owner] = restored;
        expect(await kinds[kind].listed()).toEqual(
          outcome === 'stays' ? [owner.worktreeId] : [],
        );
        expect(
          purged.mock.calls.some(
            ([target]) =>
              target.scope === 'worktree' &&
              target.worktreeId === owner.worktreeId,
          ),
        ).toBe(stuck !== 'its own chats');
        if (kind === 'work entry')
          expect(queued).toHaveBeenCalledWith({
            ...owner,
            includePanelLayoutMode: true,
            includePanelLayout: true,
          });
        expect(
          (
            await archivedContainers.readArchivedContainerManifest(
              scope.projectId,
              scope.worktreeId,
            )
          ).restoredTo,
        ).toBeUndefined();
      },
      TIMEOUT_MS,
    );

    const archivedAtFormat4 = (kind: Kind): Promise<Scope> =>
      archived(kind, (scope) =>
        daemon.asPromotingBuild(async (repository) => {
          await repository.transact(
            scope,
            [{ type: 'tab.created', tab: chat('plain') }],
            { source: 'renderer-command', mutationId: 'seed-format4' },
          );
          for (const content of FORMAT_4_ONLY_CONTENT)
            await addFormat4OnlyContent(content, {
              repository,
              scope,
              chatId: 'plain',
              directory: daemon.directoryOf(scope),
            });
        }),
      );

    async function expectFormat4Restored(
      kind: Kind,
      scope: Scope,
      response: ArchivedContainerRestoreResponse,
    ): Promise<void> {
      const destination = restoredScope(scope, response);
      expect(await kinds[kind].listed()).toEqual([destination.worktreeId]);
      const { live, archived: archivedChats } = await chatsOf(destination);
      expect(live.map(({ id }) => id)).toEqual(['plain']);
      expect(live[0]?.text).toContain('said in plain');
      expect(archivedChats).toEqual([]);
      for (const content of FORMAT_4_ONLY_CONTENT)
        expect(
          await readFormat4OnlyContent(content, {
            repository: daemon.repository,
            scope: destination,
            chatId: 'plain',
            directory: daemon.directoryOf(destination),
          }),
        ).toEqual(FORMAT_4_ONLY_TEXT[content]);
    }

    it.each(['worktree'] as const)(
      'brings a %s back from a format 4 archive with its child stream and its paged message',
      async (kind) => {
        const scope = await archivedAtFormat4(kind);
        const response = await restore(scope).catch(() => undefined);
        expect(daemon.importFailures).toEqual([]);
        if (!response) throw new Error('The archive was not restored');
        await expectFormat4Restored(kind, scope, response);
        expect(daemon.importKeys).toHaveLength(1);
      },
      TIMEOUT_MS,
    );

    it(
      'brings a worktree back from a format 4 archive when something opened its chats first',
      async () => {
        const scope = await archivedAtFormat4('worktree');
        daemon.faults.push('opened-first');
        const response = await restore(scope).catch(() => undefined);
        expect(daemon.importFailures).toEqual([]);
        if (!response) throw new Error('The archive was not restored');
        await expectFormat4Restored('worktree', scope, response);
        expect(daemon.importKeys).toHaveLength(1);
      },
      TIMEOUT_MS,
    );

    registerArchiveDeleteLiveWorktreeSuite({
      root: () => root,
      repositoryPath: () => path.join(root, 'repos', 'app'),
      directoryOf: (scope) => daemon.directoryOf(scope),
      addChat: (scope, chatId) =>
        daemon.repository.transact(
          scope,
          [{ type: 'tab.created', tab: chat(chatId) }],
          { source: 'renderer-command', mutationId: `add-${chatId}` },
        ),
      createWorktree: async () => {
        const { projectId, create } = kinds.worktree;
        const scope = { projectId, worktreeId: await create() };
        await settleDetachedWork();
        return scope;
      },
      archiveWorktree: async ({ worktreeId }) => {
        await kinds.worktree.archive(worktreeId);
        await settleDetachedWork();
      },
    });

    const OLD_FILES = [
      'chats.json',
      'chat-archives.json',
      'chat-journal.jsonl',
    ];

    async function oldArchive(): Promise<{
      scope: Scope;
      directory: string;
      oldFiles: () => Promise<Record<string, string>>;
    }> {
      const scope = await archived('work entry', 'none');
      const directory = getArchivedContainerDir(
        scope.projectId,
        scope.worktreeId,
      );
      for (const name of ['chat-storage-v2', 'chat-storage-manifests'])
        await rm(path.join(directory, name), { recursive: true });
      await writeJson(path.join(directory, 'chats.json'), {
        version: 1,
        revision: 1,
        activeTabId: 'old-live',
        tabs: [chat('old-live'), chat('old-second')],
      });
      await writeJson(path.join(directory, 'chat-archives.json'), {
        version: 1,
        revision: 1,
        archived: [{ tab: chat('old-archived'), archivedAt: AT, turnCount: 1 }],
      });
      await writeFile(
        path.join(directory, 'chat-journal.jsonl'),
        `${JSON.stringify({
          v: 1,
          revision: 2,
          mutationId: 'old-2',
          source: 'renderer-command',
          occurredAt: AT,
          mutations: [
            {
              type: 'message.upserted',
              chatId: 'old-live',
              message: {
                id: 'old-live-m2',
                role: 'assistant',
                blocks: [{ type: 'text', text: ' and answered' }],
                timestamp: 2,
              },
            },
          ],
        })}\n`,
      );
      return {
        scope,
        directory,
        oldFiles: async () => {
          const present = await readdir(directory);
          const found: Record<string, string> = {};
          for (const name of OLD_FILES)
            if (present.includes(name))
              found[name] = await readFile(path.join(directory, name), 'utf8');
          return found;
        },
      };
    }

    async function killUpgradeAt(
      scope: Scope,
      point: ChatMigrationCheckpoint,
    ): Promise<void> {
      const archives = getArchivedContainersRootDir(scope.projectId);
      const atDeath = path.join(root, 'at-death');
      let storageDirectory = '';
      const upgrade = jest
        .spyOn(ChatStorageV2.prototype, 'migrate')
        .mockImplementationOnce(function (
          this: ChatStorageV2,
          ...args: Parameters<ChatStorageV2['migrate']>
        ) {
          storageDirectory = this.directory;
          return this.migrate(
            args[0],
            async (reached) => {
              if (reached !== point) return;
              await cp(archives, atDeath, {
                recursive: true,
                filter: (source) =>
                  path.basename(source) !== CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
              });
              throw new Error('The app was killed');
            },
            args[2],
          );
        });
      try {
        await expect(
          archivedContainers.readArchivedContainerChats(
            scope.projectId,
            scope.worktreeId,
          ),
        ).rejects.toThrow('The app was killed');
      } finally {
        upgrade.mockRestore();
      }
      await releaseChatScopeWriterLock(storageDirectory);
      await rm(archives, { recursive: true });
      await rename(atDeath, archives);
    }

    it.each([
      {
        left: 'an unfinished copy',
        point: 'staged',
        selected: false,
        removed: [],
      },
      {
        left: 'v2 selected and the old files half removed',
        point: 'manifest',
        selected: true,
        removed: ['chats.json'],
      },
    ] as const)(
      'finishes an old archive upgrade that was killed with $left, and brings every chat back once',
      async ({ point, selected, removed }) => {
        const { scope, directory, oldFiles } = await oldArchive();
        const original = await oldFiles();
        expect(Object.keys(original)).toEqual(OLD_FILES);
        await killUpgradeAt(scope, point);
        for (const name of removed) await rm(path.join(directory, name));

        const isNative = (): Promise<boolean> =>
          archivedContainers.archivedContainerChatsAreNative(
            scope.projectId,
            scope.worktreeId,
          );
        const stored = await readdir(path.join(directory, 'chat-storage-v2'));
        const unfinished = `${scope.worktreeId}.staging-`;
        expect(stored.some((name) => name.startsWith(unfinished))).toBe(
          point === 'staged',
        );
        expect(stored.includes(scope.worktreeId)).toBe(point !== 'staged');
        expect(await isNative()).toBe(selected);
        const scratch = async (): Promise<string[]> =>
          (await readdir(directory)).filter((name) =>
            name.startsWith('.chat-migration-'),
          );
        expect(await scratch()).toHaveLength(1);
        if (!selected) expect(await oldFiles()).toEqual(original);

        const { tabs } = await archivedContainers.readArchivedContainerChats(
          scope.projectId,
          scope.worktreeId,
        );
        expect(tabs.map(({ id }) => id)).toEqual(['old-live', 'old-second']);
        expect(await isNative()).toBe(true);
        expect(await oldFiles()).toEqual({});
        expect(await scratch()).toEqual([]);

        const response = await restore(scope);
        const destination = restoredScope(scope, response);
        expect(await kinds['work entry'].listed()).toEqual([
          destination.worktreeId,
        ]);
        expect(await chatsOf(destination)).toMatchObject({
          live: [
            {
              id: 'old-live',
              readOnly: false,
              text: 'said in old-live and answered',
            },
            {
              id: 'old-second',
              readOnly: false,
              text: 'said in old-second',
            },
          ],
          archived: [{ id: 'old-archived', text: 'said in old-archived' }],
        });
      },
      TIMEOUT_MS,
    );

    it(
      'a killed upgrade leaves nothing outside its archive, so its project can still be deleted',
      async () => {
        const { scope } = await oldArchive();
        await killUpgradeAt(scope, 'staged');
        expect(
          await readdir(getArchivedContainersRootDir(scope.projectId)),
        ).toEqual([scope.worktreeId]);
        const manifests =
          await archivedContainers.listArchivedContainerManifestsStrict(
            scope.projectId,
          );
        expect(manifests.map(({ id }) => id)).toEqual([scope.worktreeId]);
      },
      TIMEOUT_MS,
    );

    describe('a chat folder without its manifest file', () => {
      const manifestOf = (directory: string): string =>
        path.join(
          path.dirname(path.dirname(directory)),
          'chat-storage-manifests',
          `${path.basename(directory)}.json`,
        );

      async function openScope(): Promise<Scope> {
        const { projectId, create } = kinds.worktree;
        const scope = { projectId, worktreeId: await create() };
        await settleDetachedWork();
        return scope;
      }

      const add = (scope: Scope, id: string): Promise<unknown> =>
        daemon.repository.transact(
          scope,
          [{ type: 'tab.created', tab: chat(id) }],
          { source: 'renderer-command', mutationId: `add-${id}` },
        );

      const say = (scope: Scope, id: string, text: string): Promise<unknown> =>
        daemon.repository.transact(
          scope,
          [
            {
              type: 'message.upserted',
              chatId: 'plain',
              message: {
                id,
                role: 'assistant',
                blocks: [{ type: 'text', text }],
                timestamp: 5,
              },
            },
          ],
          { source: 'provider', mutationId: `say-${id}`, chatIds: ['plain'] },
        );

      const answer = (scope: Scope): Promise<unknown> =>
        daemon.repository.transact(
          scope,
          [
            {
              type: 'runtime.patched',
              chatId: 'plain',
              runtime: { status: 'streaming', queuedMessageIds: [] },
            },
            {
              type: 'message.upserted',
              chatId: 'plain',
              message: {
                id: 'm-running',
                role: 'assistant',
                blocks: [{ type: 'text', text: ' and later' }],
                timestamp: 5,
              },
            },
          ],
          { source: 'provider', mutationId: 'running', chatIds: ['plain'] },
        );

      async function restartDaemon(
        whileStopped: () => Promise<void>,
      ): Promise<void> {
        await daemon.release();
        await whileStopped();
        daemon = await startDaemonChats(path.join(root, 'data'));
      }

      async function restartWithoutManifest(
        scope: Scope,
        change: (directory: string) => Promise<void> = () => Promise.resolve(),
      ): Promise<string> {
        const directory = daemon.directoryOf(scope);
        const copy = path.join(root, 'copied-while-open');
        await cp(directory, copy, { recursive: true });
        await restartDaemon(async () => {
          await rm(directory, { recursive: true });
          await rename(copy, directory);
          await rm(manifestOf(directory));
          await change(directory);
          await rm(manifestOf(directory), { force: true });
        });
        return directory;
      }

      async function filesIn(
        directory: string,
      ): Promise<Record<string, string>> {
        const found: Record<string, string> = {};
        for (const entry of await readdir(directory, {
          recursive: true,
          withFileTypes: true,
        })) {
          if (!entry.isFile()) continue;
          const file = path.join(entry.parentPath, entry.name);
          found[path.relative(directory, file)] = await readFile(file, 'utf8');
        }
        return found;
      }

      const WRITTEN_AGAIN = '[chat] Chat manifest written again';
      const SAVED = [
        chat('plain', { executionHarness: 'claude', model: 'opus' }),
      ];

      async function saveAs(scope: Scope, format: string): Promise<void> {
        const directory = daemon.directoryOf(scope);
        if (format === 'v4')
          await daemon.asPromotingBuild(async (repository) => {
            await repository.transact(
              scope,
              [{ type: 'tab.created', tab: chat('plain') }],
              { source: 'renderer-command', mutationId: 'seed-format4' },
            );
          });
        else
          await saveOldChats(directory, format === 'v2' ? 'v2' : 'v3', {
            tabs: SAVED,
          });
        expect(await storedChatFormat(directory)).toBe(format);
      }

      const shown = async (scope: Scope): Promise<unknown> =>
        (await chatsOf(scope)).live.map(({ id, text }) => ({ id, text }));

      const ONE_STREAM = {
        plain: {
          entryCount: 1,
          registrySha256: 'a'.repeat(64),
          registryBytes: 1,
        },
      };
      const putStreamList = (
        folder: string,
        parents: Record<string, unknown>,
      ): Promise<void> =>
        writeJson(
          path.join(
            folder,
            'transcripts',
            'delegations',
            'stream-catalog.json',
          ),
          { version: 1, checkpointRevision: 1, parents },
        );
      it.each(['v2', 'v3', 'v4'])(
        'shows every message of a %s folder and takes the next one',
        async (format) => {
          const scope = await openScope();
          await saveAs(scope, format);
          const later = format === 'v2' ? '' : ' and later';
          if (later) await answer(scope);
          await restartWithoutManifest(scope, async (folder) => {
            const reverts = path.join(folder, 'revert-artifacts');
            await mkdir(reverts);
            await writeFile(path.join(reverts, 'revert-1.md'), 'reverted');
            if (format === 'v3') await putStreamList(folder, {});
            for (const name of ['.DS_Store', '._live-index.json', '.localized'])
              await writeFile(path.join(folder, name), '');
          });
          const text = `said in plain${later}`;
          expect(await shown(scope)).toEqual([{ id: 'plain', text }]);

          await say(scope, 'm-next', ' and next');
          expect(await shown(scope)).toEqual([
            { id: 'plain', text: `${text} and next` },
          ]);
        },
        TIMEOUT_MS,
      );

      const listed = async (scope: Scope): Promise<string[]> =>
        (await daemon.snapshot(scope)).tabs.items.map(({ chatId }) => chatId);

      it(
        'has its chats in the list at the first read',
        async () => {
          const scope = await openScope();
          await seed(scope);
          await restartWithoutManifest(scope);
          expect(await listed(scope)).toEqual(['plain', 'lost-session']);
        },
        TIMEOUT_MS,
      );

      it.each(KINDS)(
        'archives and restores a %s with the text of its chats',
        async (kind) => {
          const scope = await archived(kind, async (target) => {
            await seed(target);
            await restartWithoutManifest(target);
          });
          await expectRestored(kind, scope, await restore(scope));
        },
        TIMEOUT_MS,
      );

      const removeArchiveManifest = (scope: Scope): Promise<void> =>
        rm(
          path.join(
            getArchivedContainerDir(scope.projectId, scope.worktreeId),
            'chat-storage-manifests',
            `${scope.worktreeId}.json`,
          ),
        );

      it(
        'in an archive comes back with the text of its chats',
        async () => {
          const scope = await archived('worktree');
          await removeArchiveManifest(scope);
          await expectRestored('worktree', scope, await restore(scope));
        },
        TIMEOUT_MS,
      );

      it(
        'in a format 4 archive comes back with its child stream and its paged message',
        async () => {
          const scope = await archivedAtFormat4('worktree');
          await removeArchiveManifest(scope);
          await expectFormat4Restored('worktree', scope, await restore(scope));
        },
        TIMEOUT_MS,
      );

      const removeIn =
        (name: string) =>
        (folder: string): Promise<void> =>
          rm(path.join(folder, name));
      const writeIn =
        (name: string) =>
        (folder: string): Promise<void> =>
          writeFile(path.join(folder, name), '{');
      const UNSURE: readonly {
        readonly what: string;
        readonly changes: readonly ((folder: string) => Promise<void>)[];
      }[] = [
        {
          what: 'an index file that is not readable',
          changes: [writeIn('archive-index.json')],
        },
        {
          what: 'a journal that is not readable',
          changes: [writeIn('delta-journal.log')],
        },
        { what: 'an unknown file', changes: [writeIn('delta-journal-v3.log')] },
        { what: 'an unknown JSON file', changes: [writeIn('more.json')] },
        {
          what: 'a version 3 journal and a list of streams with an entry',
          changes: [
            (folder): Promise<void> => putStreamList(folder, ONE_STREAM),
          ],
        },
        {
          what: 'an unfinished checkpoint and without its journal',
          changes: [
            async (folder): Promise<void> => {
              const live: unknown = JSON.parse(
                await readFile(path.join(folder, 'live-index.json'), 'utf8'),
              );
              const revision: unknown = Reflect.get(Object(live), 'revision');
              await writeJson(path.join(folder, 'delta-checkpoint.json'), {
                v: 1,
                phase: 'transcripts',
                fromRevision: revision,
                targetRevision: revision,
                appliedThrough: revision,
              });
            },
            removeIn('delta-journal.log'),
          ],
        },
      ];

      it.each(UNSURE)(
        'with $what gives an error and stays as it is',
        async ({ changes }) => {
          const scope = await openScope();
          await seed(scope);
          expect(await storedChatFormat(daemon.directoryOf(scope))).toBe('v3');
          const directory = await restartWithoutManifest(
            scope,
            async (folder) => {
              for (const change of changes) await change(folder);
            },
          );
          const before = await filesIn(directory);
          await expect(daemon.snapshot(scope)).rejects.toThrow();
          await expect(add(scope, 'old-live')).rejects.toThrow();
          expect(await filesIn(directory)).toEqual(before);
          expect(await storedChatFormat(directory)).toBe('v1');
        },
        TIMEOUT_MS,
      );

      it.each([
        {
          what: 'a list of streams that names a missing file',
          format: 'v4',
          change: (folder: string): Promise<void> =>
            putStreamList(folder, ONE_STREAM),
        },
        {
          what: 'no file for a pending change',
          format: 'v2',
          change: removeIn('metadata-journal.jsonl'),
        },
      ])(
        'of $format with $what gives an error and stays as it is',
        async ({ format, change }) => {
          const scope = await openScope();
          await saveAs(scope, format);
          const directory = await restartWithoutManifest(scope, change);
          const before = await filesIn(directory);
          await expect(add(scope, 'old-live')).rejects.toThrow();
          expect(await filesIn(directory)).toEqual(before);
          expect(await storedChatFormat(directory)).toBe('v1');
        },
        TIMEOUT_MS,
      );

      it(
        'in a format 4 archive with a stream list that is not readable gives an error and stays as it is',
        async () => {
          const scope = await archivedAtFormat4('worktree');
          await removeArchiveManifest(scope);
          const directory = path.join(
            getArchivedContainerDir(scope.projectId, scope.worktreeId),
            'chat-storage-v2',
            scope.worktreeId,
          );
          await writeJson(
            path.join(
              directory,
              'transcripts',
              'delegations',
              'stream-catalog.json',
            ),
            {},
          );
          const before = await filesIn(directory);
          await expect(
            archivedContainers.readArchivedContainerChats(
              scope.projectId,
              scope.worktreeId,
            ),
          ).rejects.toThrow();
          expect(await filesIn(directory)).toEqual(before);
          expect(await storedChatFormat(directory)).toBe('v1');
        },
        TIMEOUT_MS,
      );

      it.each([
        { stop: 'before', format: 'v1' },
        { stop: 'after', format: 'v3' },
      ])(
        'shows every chat when the first try stopped $stop its manifest got its name',
        async ({ stop, format }) => {
          const scope = await openScope();
          await seed(scope);
          const directory = await restartWithoutManifest(scope);
          const before = await filesIn(directory);
          const files =
            jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
          const { rename: renameFile } = files;
          const stopped = jest
            .spyOn(files, 'rename')
            .mockImplementation(async (source, target) => {
              const isManifest = String(target) === manifestOf(directory);
              if (!isManifest || stop === 'after')
                await renameFile(source, target);
              if (isManifest)
                throw Object.assign(new Error('stopped'), { code: 'EIO' });
            });
          await expect(chatsOf(scope)).rejects.toThrow();
          stopped.mockRestore();
          expect(await filesIn(directory)).toEqual(before);
          expect(await storedChatFormat(directory)).toBe(format);

          await restartDaemon(() => Promise.resolve());
          expect(await chatsOf(scope)).toMatchObject({
            live: [
              { id: 'plain', text: 'said in plain' },
              { id: 'lost-session', text: 'said in lost-session' },
            ],
            archived: [{ id: 'archived', text: 'said in archived' }],
          });
        },
        TIMEOUT_MS,
      );

      it.each([
        { format: 'v3', journal: 'delta-journal.log' },
        { format: 'v4', journal: 'delta-journal-v2.log' },
      ])(
        'and without its $format journal shows the chat without its running answer, and the log has the date of the index files',
        async ({ format, journal }) => {
          const scope = await openScope();
          await saveAs(scope, format);
          await answer(scope);
          let log = '';
          const written = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation((chunk) => {
              log += String(chunk);
              return true;
            });
          const directory = await restartWithoutManifest(
            scope,
            async (folder) => {
              await rm(path.join(folder, journal));
              const at = new Date(AT);
              await utimes(path.join(folder, 'live-index.json'), at, at);
            },
          );
          expect(await shown(scope)).toEqual([
            { id: 'plain', text: 'said in plain' },
          ]);
          written.mockRestore();
          expect(
            log
              .split('\n')
              .filter((line) => line.includes('Chat manifest written again'))
              .map((line): unknown => JSON.parse(line)),
          ).toEqual([
            {
              level: 'warn',
              message: WRITTEN_AGAIN,
              details: {
                scope: path.basename(directory),
                deltaJournal: 'none',
                indexFilesAt: AT,
                unknownFiles: 0,
              },
            },
          ]);
        },
        TIMEOUT_MS,
      );

      it(
        'and with a file of somebody else shows its chats, keeps that file, and the log has only the count',
        async () => {
          const scope = await openScope();
          await seed(scope);
          let log = '';
          const written = jest
            .spyOn(process.stderr, 'write')
            .mockImplementation((chunk) => {
              log += String(chunk);
              return true;
            });
          const directory = await restartWithoutManifest(
            scope,
            writeIn('holiday.txt'),
          );
          expect(await chatsOf(scope)).toMatchObject({
            live: [
              { id: 'plain', text: 'said in plain' },
              { id: 'lost-session', text: 'said in lost-session' },
            ],
            archived: [{ id: 'archived', text: 'said in archived' }],
          });
          written.mockRestore();
          expect(
            await readFile(path.join(directory, 'holiday.txt'), 'utf8'),
          ).toBe('{');
          expect(log).toContain('"unknownFiles":1');
          expect(log).not.toContain('holiday');
        },
        TIMEOUT_MS,
      );

      it(
        'and with a name for a scope is in the log without that name',
        async () => {
          const store = new ChatStorageV2(
            path.join(root, 'named'),
            'fix-the-invoice',
          );
          const open = (): Promise<void> =>
            store.migrate(
              () => Promise.resolve(emptyChatMigrationSource()),
              undefined,
              { writerPrincipal: 'daemon' },
            );
          const warn = jest
            .spyOn(chatHostDiagnosticsPort, 'warn')
            .mockImplementation(() => undefined);
          try {
            await open();
            await rm(store.manifestPath);
            await open();
          } finally {
            await releaseChatScopeWriterLock(store.directory);
          }
          expect(warn.mock.calls).toMatchObject([
            [WRITTEN_AGAIN, { scope: 'named scope' }],
          ]);
        },
        TIMEOUT_MS,
      );

      it.each([
        {
          state: 'without an index file',
          change: removeIn('archive-index.json'),
        },
        {
          state: 'beside a damaged old file that was put aside',
          change: async (folder: string): Promise<void> => {
            const chats = path.join(folder, '..', '..', 'chats');
            await mkdir(chats, { recursive: true });
            await writeFile(
              path.join(chats, `${path.basename(folder)}.json.unrecoverable-1`),
              'damaged',
            );
          },
        },
      ])(
        'and $state stays as it is, byte for byte, when the app only reads the list of its chats',
        async ({ change }) => {
          const scope = await openScope();
          await seed(scope);
          const directory = await restartWithoutManifest(scope, change);
          const before = await filesIn(directory);
          expect(await listed(scope)).toEqual([]);
          expect(await filesIn(directory)).toEqual(before);
          expect(await storedChatFormat(directory)).toBe('v1');
        },
        TIMEOUT_MS,
      );

      const OLD_TABS = JSON.stringify({
        version: 1,
        revision: 1,
        activeTabId: 'old-live',
        tabs: [chat('old-live', { executionHarness: 'claude', model: 'opus' })],
      });

      it.each([
        { family: 'chats', suffix: '', text: OLD_TABS },
        { family: 'chats', suffix: '.bak', text: OLD_TABS },
        {
          family: 'chat-archives',
          suffix: '',
          text: JSON.stringify({
            version: 1,
            revision: 1,
            archived: [
              {
                tab: chat('old-archived', {
                  executionHarness: 'claude',
                  model: 'opus',
                }),
                archivedAt: AT,
                turnCount: 1,
              },
            ],
          }),
        },
      ])(
        'with an old $family file$suffix beside it becomes, byte for byte, what the old file alone becomes',
        async ({ family, suffix, text }) => {
          const scope = await openScope();
          await seed(scope);
          const directory = daemon.directoryOf(scope);
          const saved = path.join(root, 'saved-folder');
          await cp(directory, saved, { recursive: true });
          const oldFile = path.join(
            path.dirname(path.dirname(directory)),
            family,
            `${path.basename(directory)}.json${suffix}`,
          );
          const load = async (folder?: string): Promise<unknown> => {
            await restartDaemon(async () => {
              await rm(directory, { recursive: true });
              await rm(manifestOf(directory));
              if (folder) await cp(folder, directory, { recursive: true });
              await mkdir(path.dirname(oldFile), { recursive: true });
              await writeFile(oldFile, text);
            });
            const { live, archived: old } = await chatsOf(scope);
            const manifest = await readFile(manifestOf(directory), 'utf8');
            return {
              chats: [...live, ...old].map((shownChat) => shownChat.text),
              files: await filesIn(directory),
              oldFiles: await readdir(path.dirname(oldFile)),
              manifest: manifest.replace(
                /"migrationId":\s*"[^"]+"/g,
                '"migrationId":""',
              ),
            };
          };
          const alone = await load();
          expect(alone).toMatchObject({
            chats: [expect.stringMatching(/^said in old-/)],
          });
          expect(await load(saved)).toEqual(alone);
        },
        TIMEOUT_MS,
      );

      it(
        'that holds only staged visuals takes its first chat',
        async () => {
          const scope = await openScope();
          const directory = daemon.directoryOf(scope);
          await mkdir(path.join(directory, 'visual-staging'), {
            recursive: true,
          });
          await writeFile(
            path.join(directory, 'visual-staging', 'staged.txt'),
            'staged',
          );
          await add(scope, 'old-live');
          expect((await chatsOf(scope)).live).toMatchObject([
            { id: 'old-live', text: 'said in old-live' },
          ]);
        },
        TIMEOUT_MS,
      );

      const removeChats = (
        scope: Scope,
        live: readonly string[],
        old: readonly string[] = [],
      ): Promise<unknown> =>
        daemon.repository.transactWith(
          scope,
          () => [
            ...live.map((tabId): Mutation => ({ type: 'tab.removed', tabId })),
            ...old.map((chatId): Mutation => ({
              type: 'archive.removed',
              archiveEntryId: chatId,
              chatId,
            })),
          ],
          {
            source: 'migration',
            mutationId: 'empty-the-scope',
            checkpoint: true,
          },
        );

      const expectDeleted = async (
        scope: Scope,
        directory: string,
      ): Promise<void> => {
        await daemon.repository.deleteEmptyScope(scope);
        expect(
          (await readdir(path.dirname(directory))).filter((name) =>
            name.startsWith(path.basename(directory)),
          ),
        ).toEqual([]);
        expect(await storedChatFormat(directory)).toBe('v1');
      };

      it.each([
        { left: 'every file', gone: [] },
        {
          left: 'no journal',
          gone: ['delta-journal.log', 'metadata-journal.jsonl'],
        },
      ])(
        'after a deletion that stopped and left $left is gone when the scope is deleted again',
        async ({ gone }) => {
          const scope = await openScope();
          await seed(scope);
          await removeChats(scope, ['plain', 'lost-session'], ['archived']);
          const directory = await restartWithoutManifest(
            scope,
            async (folder) => {
              for (const name of gone) await rm(path.join(folder, name));
            },
          );
          await expectDeleted(scope, directory);
        },
        TIMEOUT_MS,
      );

      it(
        'and without an index file takes a new chat and can be deleted, also with an unknown file',
        async () => {
          const scope = await openScope();
          await seed(scope);
          const directory = await restartWithoutManifest(
            scope,
            async (folder) => {
              await writeIn('holiday.txt')(folder);
              await removeIn('archive-index.json')(folder);
            },
          );
          await add(scope, 'old-live');
          expect(await shown(scope)).toEqual([
            { id: 'old-live', text: 'said in old-live' },
          ]);
          await removeChats(scope, ['old-live']);
          await expectDeleted(scope, directory);
        },
        TIMEOUT_MS,
      );
    });

    const describePosix =
      process.platform === 'win32' ? describe.skip : describe;
    describePosix(
      'the chat writer lock folder on a computer with umask 002',
      () => {
        const NOT_PRIVATE = 'not private to this user';
        let previousUmask = 0;
        let locks = '';

        beforeEach(() => {
          previousUmask = process.umask(0o002);
          locks = path.join(
            path.dirname(getWorkspaceConfigPath(COWORK_PROJECT)),
            CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
          );
        });
        afterEach(() => {
          process.umask(previousUmask);
        });

        const { archive, create, listed } = kinds['work entry'];
        const emptyTask = async (): Promise<Scope> => {
          const worktreeId = await create();
          await settleDetachedWork();
          return { projectId: COWORK_PROJECT, worktreeId };
        };
        const modeOf = async (directory: string): Promise<number> =>
          (await lstat(directory)).mode & 0o777;
        const leaveGroupWritable = async (): Promise<void> => {
          await mkdir(locks);
          await chmod(locks, 0o775);
        };

        it.each(['absent', 'empty and group-writable'] as const)(
          'archives a task that never had a chat and saves the first chat of others with the folder %s',
          async (left) => {
            const target = await emptyTask();
            const other = await emptyTask();
            await expect(lstat(locks)).rejects.toMatchObject({
              code: 'ENOENT',
            });
            if (left !== 'absent') await leaveGroupWritable();

            await archive(target.worktreeId);
            await settleDetachedWork();
            expect(await listed()).toEqual([other.worktreeId]);
            expect(await modeOf(locks)).toBe(0o700);

            for (const scope of [other, await emptyTask()]) {
              await seed(scope);
              expect(await chatsOf(scope)).toMatchObject({
                live: [{ id: 'plain' }, { id: 'lost-session' }],
                archived: [{ id: 'archived' }],
              });
            }
          },
          TIMEOUT_MS,
        );

        it(
          'saves the first chat of a project whose folder was left empty and group-writable',
          async () => {
            const scope = await emptyTask();
            await leaveGroupWritable();
            await seed(scope);
            expect((await chatsOf(scope)).live).toHaveLength(2);
            expect(await modeOf(locks)).toBe(0o700);
          },
          TIMEOUT_MS,
        );

        it(
          'still refuses a group-writable folder with something in it, and leaves it as it was',
          async () => {
            const target = await emptyTask();
            const other = await emptyTask();
            await leaveGroupWritable();
            const planted = `${other.worktreeId}.retiring.json`;
            await writeFile(path.join(locks, planted), '{}');

            await expect(archive(target.worktreeId)).rejects.toThrow();
            await settleDetachedWork();
            expect((await listed()).sort()).toEqual(
              [target.worktreeId, other.worktreeId].sort(),
            );
            await expect(seed(other)).rejects.toThrow(NOT_PRIVATE);
            expect(await modeOf(locks)).toBe(0o775);
            expect(await readdir(locks)).toEqual([planted]);
          },
          TIMEOUT_MS,
        );

        it(
          'still refuses a link in place of the folder, and leaves its target as it was',
          async () => {
            const scope = await emptyTask();
            const elsewhere = path.join(root, 'elsewhere');
            await mkdir(elsewhere);
            await chmod(elsewhere, 0o775);
            await symlink(elsewhere, locks);
            await expect(seed(scope)).rejects.toThrow();
            expect(await modeOf(elsewhere)).toBe(0o775);
            expect(await readdir(elsewhere)).toEqual([]);
          },
          TIMEOUT_MS,
        );
      },
    );

    describe('the clean-up by age removes no archive that only misses its record', () => {
      const refs = (): string =>
        execFileSync(
          'git',
          [
            '-C',
            path.join(root, 'repos', 'app'),
            'for-each-ref',
            'refs/app/archived-containers',
          ],
          { encoding: 'utf8' },
        );
      const folderOf = ({ projectId, worktreeId }: Scope): string =>
        getArchivedContainerDir(projectId, worktreeId);
      const recordOf = ({ projectId, worktreeId }: Scope): string =>
        getArchivedContainerManifestPath(projectId, worktreeId);

      async function filesOf(scope: Scope): Promise<string[]> {
        const folder = folderOf(scope);
        const entries = await readdir(folder, {
          recursive: true,
          withFileTypes: true,
        });
        return Promise.all(
          entries
            .filter((entry) => entry.isFile())
            .map((entry) => path.join(entry.parentPath, entry.name))
            .sort()
            .map(
              async (file) =>
                `${path.relative(folder, file)} ${createHash('sha256')
                  .update(await readFile(file))
                  .digest('hex')}`,
            ),
        );
      }

      async function cleanUpAfter(...hours: number[]): Promise<void> {
        for (const hour of hours)
          await applyArchivedContainerRetention(Date.now() + hour * 3_600_000);
      }

      async function moveAway(file: string): Promise<() => Promise<void>> {
        const away = path.join(await mkdtemp(path.join(root, 'away-')), 'it');
        await rename(file, away);
        return () => rename(away, file);
      }

      beforeEach(() => {
        const plans = inProcessPlanWriteRoute();
        jest
          .spyOn(planWriteRoute, 'createPlanOnDaemon')
          .mockImplementation(plans.createPlanOnDaemon);
        jest
          .spyOn(planWriteRoute, 'writePlanRecordOnDaemon')
          .mockImplementation(plans.writePlanRecordOnDaemon);
      });

      const attachmentOf = ({ projectId, worktreeId }: Scope): string =>
        path.join(
          getWorktreeAttachmentsDir(projectId, worktreeId),
          'attached.txt',
        );

      async function withWork(scope: Scope): Promise<void> {
        await seed(scope);
        await mkdir(path.dirname(attachmentOf(scope)), { recursive: true });
        await writeFile(attachmentOf(scope), 'attached\n');
        if (scope.projectId !== CODE_PROJECT) return;
        await createTrackedPlan({
          ...scope,
          source: 'claude',
          id: 'kept-plan',
          content: '# Kept plan\n',
        });
        await writeFile(
          path.join(
            getWorkspaceWorktreeDir(scope.projectId, scope.worktreeId),
            'uncommitted.txt',
          ),
          'work\n',
        );
      }

      async function expectWholeAgain(kind: Kind, scope: Scope): Promise<void> {
        const response = await restore(scope);
        await expectRestored(kind, scope, response);
        const destination = restoredScope(scope, response);
        const { projectId, worktreeId } = destination;
        expect(await readFile(attachmentOf(destination), 'utf8')).toBe(
          'attached\n',
        );
        if (kind !== 'worktree') return;
        expect(await listTrackedPlans(projectId, worktreeId)).toMatchObject([
          { id: 'kept-plan', content: '# Kept plan\n' },
        ]);
        const work = path.join(
          getWorkspaceWorktreeDir(projectId, worktreeId),
          'uncommitted.txt',
        );
        expect(await readFile(work, 'utf8')).toBe('work\n');
      }

      it.each(KINDS)(
        'a finished %s archive stays with its Git references, and is whole when its record is back',
        async (kind) => {
          const scope = await archived(kind, withWork);
          const bringBack = await moveAway(recordOf(scope));
          const before = { files: await filesOf(scope), refs: refs() };
          expect(before.refs !== '').toBe(kind === 'worktree');
          await cleanUpAfter(25);
          expect({ files: await filesOf(scope), refs: refs() }).toEqual(before);
          await bringBack();
          await expectWholeAgain(kind, scope);
        },
        TIMEOUT_MS,
      );

      it.each(['damaged', 'a folder'])(
        'an archive whose record is %s stays with its Git references',
        async (state) => {
          const scope = await archived('worktree', withWork);
          await rm(recordOf(scope));
          if (state === 'damaged') await writeFile(recordOf(scope), '{');
          else await mkdir(recordOf(scope));
          const before = { files: await filesOf(scope), refs: refs() };
          await cleanUpAfter(25);
          expect({ files: await filesOf(scope), refs: refs() }).toEqual(before);
        },
        TIMEOUT_MS,
      );

      it(
        'an empty archive folder stays with the Git references of its archive, and the archive is whole when the rest is back',
        async () => {
          const scope = await archived('worktree', withWork);
          const before = refs();
          expect(before).not.toBe('');
          const folder = folderOf(scope);
          const bringBack = await moveAway(folder);
          await mkdir(folder);
          await cleanUpAfter(0, 25);
          expect(await readdir(folder)).toEqual([]);
          expect(refs()).toBe(before);
          await rm(folder, { recursive: true });
          await bringBack();
          await expectWholeAgain('worktree', scope);
        },
        TIMEOUT_MS,
      );

      it(
        'after an incomplete backup is put back, the start and 36 hours of clean-ups lose nothing, and both archives restore whole',
        async () => {
          const worktree = await archived('worktree', withWork);
          const task = await archived('work entry', withWork);
          const references = refs();
          const completeBackup = [
            await moveAway(getArchivedContainersRootDir(COWORK_PROJECT)),
            await moveAway(recordOf(worktree)),
          ];
          const files = await filesOf(worktree);

          await cleanUpAfter(0, 12, 24, 36);

          expect(await filesOf(worktree)).toEqual(files);
          expect(refs()).toBe(references);
          for (const bringBack of completeBackup) await bringBack();
          await expectWholeAgain('worktree', worktree);
          await expectWholeAgain('work entry', task);
        },
        TIMEOUT_MS,
      );
    });

    describe('CAN-9907: a copied chat loses its pending turn bind and keeps its remote mark', () => {
      const remoteTurnLatch = 'remote-input';
      const remoteTurnPendingBind = { turnId: 'turn', inputId: 'unsaved' };
      const BOUND = ['bound', 'bound-archived'].map((id) => ({
        id,
        remoteTurnLatch,
        remoteTurnPendingBind,
      }));
      const COPIED = BOUND.map(({ id }) => ({ id, remoteTurnLatch }));
      const attempt = {
        markReached: (): void => undefined,
        markDispatched: (): void => undefined,
      };

      const marksOf = ({ tabsFile, archivesFile }: ChatFiles): unknown[] =>
        [...tabsFile.tabs, ...archivesFile.archived.map(({ tab }) => tab)].map(
          (tab) => ({
            id: tab.id,
            remoteTurnLatch: tab.remoteTurnLatch,
            remoteTurnPendingBind: tab.remoteTurnPendingBind,
          }),
        );
      const marksIn = async (scope: Scope): Promise<unknown[]> =>
        marksOf(await daemon.repository.getState(scope));

      async function worktree(name: string): Promise<Scope> {
        const { id } = await createSingleRepoWorktree({
          workspaceId: CODE_PROJECT,
          branchName: `feature/${name}`,
          allowBaseBranchNetwork: false,
          startPostCreateSetup: false,
          seedPanelLayoutMode: false,
          deferGitSetup: false,
        });
        await settleDetachedWork();
        return { projectId: CODE_PROJECT, worktreeId: id };
      }

      const addChats = (
        scope: Scope,
        ids: readonly string[],
      ): Promise<unknown> =>
        daemon.repository.transact(
          scope,
          ids.map((id): Mutation => ({ type: 'tab.created', tab: chat(id) })),
          { source: 'renderer-command', mutationId: `add-${ids.join()}` },
        );

      async function addBoundChats(scope: Scope): Promise<void> {
        const [live, archivedId] = BOUND.map(({ id }) => id);
        await addChats(scope, [live, archivedId]);
        await daemon.repository.transact(
          scope,
          [live, archivedId].flatMap((chatId): Mutation[] => [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { remoteTurnLatch },
            },
            {
              type: 'runtime.patched',
              chatId,
              runtime: {
                status: 'completed',
                queuedMessageIds: [],
                turn: {
                  phase: 'idle',
                  decisionPending: false,
                  catchingUp: false,
                  endedTurnIds: [remoteTurnPendingBind.turnId],
                  background: { native: [], managed: { live: 0, queued: 0 } },
                  lastEnded: {
                    id: remoteTurnPendingBind.turnId,
                    origin: 'user',
                    userMessageId: remoteTurnPendingBind.inputId,
                    inputIds: [remoteTurnPendingBind.inputId],
                    startedAtMs: 1,
                    endedAtMs: 2,
                    outcome: 'completed',
                    pauses: [],
                  },
                },
              },
            },
          ]),
          { source: 'provider', mutationId: 'bind-turns' },
        );
        await daemon.repository.transactWith(
          scope,
          (current) => {
            const tab = current.tabsFile.tabs.find(
              ({ id }) => id === archivedId,
            );
            if (!tab) throw new Error('Expected the chat to archive');
            return [
              { type: 'tab.removed', tabId: archivedId },
              {
                type: 'archive.upserted',
                entry: { tab, archivedAt: AT, turnCount: 1 },
              },
            ];
          },
          {
            source: 'renderer-command',
            mutationId: 'archive-bound',
            chatIds: [archivedId],
          },
        );
      }

      it(
        'through a staged import',
        async () => {
          const source = await worktree('import-source');
          const destination = await worktree('import-destination');
          await addBoundChats(source);
          await addChats(destination, ['here']);
          for (const scope of [source, destination])
            expect(await daemon.repository.evictScope(scope)).toBe(true);
          await daemon.asPromotingBuild(async (promoting) => {
            for (const scope of [source, destination])
              await promoting.getState(scope);
          });
          expect(await marksIn(source)).toEqual(BOUND);

          const { location } = await daemon.write(
            'core.chat.scope.capture',
            {
              scope: source,
              destination: { kind: 'staging', projectId: source.projectId },
              _meta: { idempotencyKey: 'capture-bound' },
            },
            attempt,
          );
          await expect(
            daemon.write(
              'core.chat.scope.import',
              {
                scope: destination,
                source: location,
                merge: true,
                _meta: { idempotencyKey: 'import-bound' },
              },
              attempt,
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          expect(await marksIn(destination)).toEqual([
            { id: 'here' },
            ...COPIED,
          ]);
        },
        TIMEOUT_MS,
      );

      it(
        'through a split and its undo',
        async () => {
          const source = await worktree('split-source');
          const destination = await worktree('split-destination');
          await addBoundChats(source);
          expect(await marksIn(source)).toEqual(BOUND);

          const { recoveryLocation, destinations } = await daemon.split(
            {
              source,
              targets: [
                {
                  destination,
                  chatIds: ['bound'],
                  archiveIds: ['bound-archived'],
                },
              ],
              _meta: { idempotencyKey: 'split-bound' },
            },
            attempt,
          );
          expect(await marksIn(source)).toEqual([]);
          expect(await marksIn(destination)).toEqual(COPIED);
          if (!recoveryLocation) throw new Error('Expected a recovery copy');
          await expect(
            daemon.splitUndo(
              {
                source,
                recoveryLocation,
                destinations,
                _meta: { idempotencyKey: 'undo-bound' },
              },
              attempt,
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          expect(await marksIn(source)).toEqual(COPIED);
        },
        TIMEOUT_MS,
      );

      it(
        'when it joins a capture that already exists',
        async () => {
          const source = await worktree('capture-source');
          const capture = (append: boolean): Promise<ChatFiles> =>
            daemon.repository.captureArchivedScope(
              source,
              path.join(root, 'capture'),
              append,
              false,
              {
                check: (): void => undefined,
                beforePublish: (): void => undefined,
                checkCount: (): void => undefined,
              },
            );
          await addChats(source, ['first']);
          await capture(false);
          await addBoundChats(source);
          expect(await marksIn(source)).toEqual([{ id: 'first' }, ...BOUND]);
          expect(marksOf(await capture(true))).toEqual([
            { id: 'first' },
            ...COPIED,
          ]);
        },
        TIMEOUT_MS,
      );
    });
    describe('CAN-11227: an archive that stopped after it was saved takes the newest chats before anything goes', () => {
      let stops = 0;
      beforeEach(() => {
        stops = 0;
        const deletion = createChatScopeDeletion({
          route: () => scopeRoute.createChatScopeRoute(),
          revokeScopeSecrets: () => Promise.resolve(),
        });
        setChatScopeDeletionForTests({
          ...deletion,
          deleteScope: (scope) => {
            if (stops === 0) return deletion.deleteScope(scope);
            stops -= 1;
            return Promise.reject(new Error('The disk stopped'));
          },
        });
      });

      const AFTER_STOP = 'said in plain and answered after the stop';
      const NOT_SAVED =
        "Couldn't finish the archive, so this worktree stays in the list.";

      async function stopped(): Promise<Scope> {
        const scope = {
          projectId: CODE_PROJECT,
          worktreeId: await kinds.worktree.create(),
        };
        await settleDetachedWork();
        await seed(scope);
        stops = 1;
        await expect(
          kinds.worktree.archive(scope.worktreeId),
        ).rejects.toThrow();
        await settleDetachedWork();
        expect(await kinds.worktree.listed()).toEqual([scope.worktreeId]);
        await archivedContainers.readArchivedContainerManifest(
          scope.projectId,
          scope.worktreeId,
        );
        return scope;
      }

      async function writeNewer(scope: Scope): Promise<void> {
        await daemon.repository.transact(
          scope,
          [
            { type: 'tab.created', tab: chat('after-stop') },
            {
              type: 'message.upserted',
              chatId: 'plain',
              message: {
                id: 'plain-m2',
                role: 'assistant',
                blocks: [
                  { type: 'text', text: ' and answered after the stop' },
                ],
                timestamp: 2,
              },
            },
          ],
          {
            source: 'renderer-command',
            mutationId: `newer-${scope.worktreeId}`,
          },
        );
      }

      async function textsOf(scope: Scope): Promise<Record<string, string>> {
        const ids = (
          await daemon.repository.getState(scope, { chatIds: [] })
        ).tabsFile.tabs.map(({ id }) => id);
        const { tabsFile } = await daemon.repository.getState(scope, {
          chatIds: ids,
        });
        return Object.fromEntries(
          tabsFile.tabs.map((tab) => [
            tab.id.replace(/-r[0-9a-f]{12}$/, '-copy'),
            tab.messages
              .flatMap(({ blocks }) => blocks)
              .map((block) => (block.type === 'text' ? block.text : ''))
              .join(''),
          ]),
        );
      }

      async function savedIds(scope: Scope): Promise<string[]> {
        const saved = await archivedContainers.readArchivedContainerChats(
          scope.projectId,
          scope.worktreeId,
        );
        return saved.tabs.map(({ id }) => id).sort();
      }

      async function restoredTexts(
        scope: Scope,
      ): Promise<Record<string, string>> {
        expect(await kinds.worktree.listed()).toEqual([]);
        return textsOf(restoredScope(scope, await restore(scope)));
      }

      const DOORS = {
        Archive: (scope: Scope): Promise<unknown> =>
          archiveSingleRepoWorktree({
            workspaceId: scope.projectId,
            worktreeId: scope.worktreeId,
            deleteBranch: false,
            lockAfterArchive: true,
          }),
        "a person's Delete": (scope: Scope): Promise<unknown> =>
          kinds.worktree.archive(scope.worktreeId),
        'Finish archive': async (scope: Scope): Promise<unknown> => {
          const [entry] = (
            await listWorktreeRecovery({ workspaceId: scope.projectId })
          ).entries;
          if (!entry?.diagnosis) throw new Error('Expected a record to finish');
          const { operationId, revision } = entry.diagnosis;
          const result = await finishWorktreeRecovery({
            workspaceId: scope.projectId,
            operationId,
            revision,
          });
          expect(result.status).not.toMatch(/^(refused|interrupted)$/);
          return result;
        },
      } as const;

      it.each(['Archive', "a person's Delete", 'Finish archive'] as const)(
        '%s keeps a chat written after the stop and a new turn in an old chat, and the restore brings both back beside the old copy',
        async (door) => {
          const scope = await stopped();
          await writeNewer(scope);
          await DOORS[door](scope);
          await settleDetachedWork();
          expect(await restoredTexts(scope)).toEqual({
            plain: 'said in plain',
            'plain-copy': AFTER_STOP,
            'lost-session': 'said in lost-session',
            'after-stop': 'said in after-stop',
          });
        },
        TIMEOUT_MS,
      );

      it.each([
        [
          'Archive stops before the chats go when its fence ended after the last save, and the next Archive saves what was written since',
          false,
        ],
        [
          'Archive stops before the chats go when an answer from before its fence ended comes after the new fence is there',
          true,
        ],
      ] as const)(
        '%s',
        async (_title, earlierRenewal) => {
          const scope = {
            projectId: CODE_PROJECT,
            worktreeId: await kinds.worktree.create(),
          };
          await settleDetachedWork();
          await seed(scope);
          const write = daemon.write;
          const fenceIds: string[] = [];
          const events = new EventEmitter();
          let holdsAnswer = false;
          let storageFenced = false;
          jest
            .spyOn(daemon, 'write')
            .mockImplementation(async (operation, params, attempt) => {
              const served = await write(operation, params, attempt);
              if (operation === 'core.chat.scope.deletion.begin') {
                fenceIds.push(String(Reflect.get(Object(served), 'fenceId')));
                storageFenced =
                  Reflect.get(Object(params), 'fence') === 'storage';
              }
              if (operation === 'core.chat.scope.flush' && holdsAnswer) {
                holdsAnswer = false;
                events.emit('accepted');
                await once(events, 'asked');
              }
              return served;
            });
          const ask = fenceHold.assertChatScopeFenceHeld;
          jest
            .spyOn(fenceHold, 'assertChatScopeFenceHeld')
            .mockImplementation(() => {
              const answer = ask();
              if (storageFenced) events.emit('asked');
              return answer;
            });
          const schedule = global.setInterval;
          let renew = (): void => undefined;
          jest
            .spyOn(global, 'setInterval')
            .mockImplementation((callback, delay, ...args) => {
              if (delay === DAEMON_CHAT_SCOPE_FENCE_RENEW_MS)
                renew = (): void => callback(...args);
              return schedule(callback, delay, ...args);
            });
          const deletion = createChatScopeDeletion({
            route: () => scopeRoute.createChatScopeRoute(),
            revokeScopeSecrets: () => Promise.resolve(),
          });
          let standsStill = true;
          setChatScopeDeletionForTests({
            ...deletion,
            deleteScope: async (target) => {
              if (standsStill) {
                standsStill = false;
                if (earlierRenewal) {
                  const accepted = once(events, 'accepted');
                  holdsAnswer = true;
                  renew();
                  await accepted;
                }
                daemon.clock.aheadMs += CORE_CHAT_SCOPE_FENCE_TTL_MS.max;
                for (const fenceId of fenceIds)
                  await scopeRoute
                    .flushDaemonChatScope(scope, (operation, params, attempt) =>
                      write(
                        operation,
                        Object.assign({}, params, { fenceId }),
                        attempt,
                      ),
                    )
                    .catch(() => undefined);
                await scopeRoute.flushDaemonChatScope(scope, write);
                await writeNewer(scope);
              }
              return deletion.deleteScope(target);
            },
          });

          await expect(DOORS.Archive(scope)).rejects.toThrow();
          await settleDetachedWork();
          expect(standsStill).toBe(false);
          expect(await kinds.worktree.listed()).toEqual([scope.worktreeId]);
          expect(await textsOf(scope)).toMatchObject({
            plain: AFTER_STOP,
            'after-stop': 'said in after-stop',
          });
          await scopeRoute.flushDaemonChatScope(scope, write);

          await DOORS.Archive(scope);
          await settleDetachedWork();
          expect(await restoredTexts(scope)).toEqual({
            plain: 'said in plain',
            'plain-copy': AFTER_STOP,
            'lost-session': 'said in lost-session',
            'after-stop': 'said in after-stop',
          });
        },
        TIMEOUT_MS,
      );

      it(
        'a reply lost after the chats were added deletes nothing, and the second try adds nothing twice',
        async () => {
          const scope = await stopped();
          await writeNewer(scope);
          const write = daemon.write;
          let lose = true;
          jest
            .spyOn(daemon, 'write')
            .mockImplementation(async (operation, params, attempt) => {
              const served = await write(operation, params, attempt);
              if (operation === 'core.chat.scope.capture' && lose) {
                lose = false;
                throw new CanopyOutcomeUnknownError();
              }
              return served;
            });
          setChatScopeDeletionForTests(
            createChatScopeDeletion({
              route: () => scopeRoute.createChatScopeRoute(),
              revokeScopeSecrets: () => Promise.resolve(),
            }),
          );
          await expect(DOORS.Archive(scope)).rejects.toThrow(NOT_SAVED);
          expect(await kinds.worktree.listed()).toEqual([scope.worktreeId]);
          expect(await textsOf(scope)).toMatchObject({
            plain: AFTER_STOP,
            'after-stop': 'said in after-stop',
          });
          const once = await savedIds(scope);
          expect(once.filter((id) => id === 'after-stop')).toHaveLength(1);
          await DOORS.Archive(scope);
          await settleDetachedWork();
          expect(await savedIds(scope)).toEqual(once);
          const manifest =
            await archivedContainers.readArchivedContainerManifest(
              scope.projectId,
              scope.worktreeId,
            );
          expect(manifest.chatCount).toBe(once.length);
        },
        TIMEOUT_MS,
      );

      it(
        'core-daemon refuses a capture whose answer leaves out a chat of the worktree, the worktree stays in the list, and the next try adds no chat twice',
        async () => {
          const scope = await stopped();
          await writeNewer(scope);
          const { repository } = daemon;
          const capture = repository.captureArchivedScope.bind(repository);
          const leftOut = jest
            .spyOn(repository, 'captureArchivedScope')
            .mockImplementation(async (...args: Parameters<typeof capture>) => {
              const saved = await capture(...args);
              return {
                ...saved,
                tabsFile: {
                  ...saved.tabsFile,
                  tabs: saved.tabsFile.tabs.filter(
                    ({ id }) => id !== 'after-stop',
                  ),
                },
              };
            });
          const failed = daemon.captureFailures.length;
          try {
            await expect(DOORS.Archive(scope)).rejects.toThrow(NOT_SAVED);
            expect(leftOut).toHaveBeenCalled();
          } finally {
            leftOut.mockRestore();
          }
          expect(daemon.captureFailures.slice(failed)).toEqual([
            expect.stringContaining(
              'The archive is missing a chat of this scope.',
            ) as unknown,
          ]);
          expect(await kinds.worktree.listed()).toEqual([scope.worktreeId]);
          expect(await textsOf(scope)).toMatchObject({
            plain: AFTER_STOP,
            'after-stop': 'said in after-stop',
          });
          const once = await savedIds(scope);
          expect(once.filter((id) => id === 'after-stop')).toHaveLength(1);
          await DOORS.Archive(scope);
          await settleDetachedWork();
          expect(await kinds.worktree.listed()).toEqual([]);
          expect(await savedIds(scope)).toEqual(once);
        },
        TIMEOUT_MS,
      );

      it(
        'saved chats that cannot be read stop the save, and delete nothing',
        async () => {
          const scope = await stopped();
          await writeNewer(scope);
          const directory = getArchivedContainerDir(
            scope.projectId,
            scope.worktreeId,
          );
          const away = path.join(root, 'saved-chats-away');
          await rename(path.join(directory, 'chat-storage-v2'), away);
          await expect(DOORS.Archive(scope)).rejects.toThrow(NOT_SAVED);
          expect(await kinds.worktree.listed()).toEqual([scope.worktreeId]);
          expect(await textsOf(scope)).toMatchObject({ plain: AFTER_STOP });
          await rename(away, path.join(directory, 'chat-storage-v2'));
        },
        TIMEOUT_MS,
      );

      it(
        'Finish archive with saved chats that cannot be read answers that the newest chats were not saved, and deletes nothing',
        async () => {
          const scope = await stopped();
          await writeNewer(scope);
          const directory = getArchivedContainerDir(
            scope.projectId,
            scope.worktreeId,
          );
          await rm(path.join(directory, 'chat-storage-v2'), {
            recursive: true,
          });
          const [entry] = (
            await listWorktreeRecovery({ workspaceId: scope.projectId })
          ).entries;
          if (!entry?.diagnosis) throw new Error('Expected a record to finish');
          const { operationId, revision } = entry.diagnosis;
          expect(
            await finishWorktreeRecovery({
              workspaceId: scope.projectId,
              operationId,
              revision,
            }),
          ).toEqual({ status: 'refused', check: 'chats-not-saved' });
          expect(await kinds.worktree.listed()).toEqual([scope.worktreeId]);
          expect(await textsOf(scope)).toMatchObject({ plain: AFTER_STOP });
        },
        TIMEOUT_MS,
      );

      it(
        'core-daemon adds no chat to a saved worktree archive whose worktree was created at another time',
        async () => {
          const scope = await stopped();
          await writeNewer(scope);
          const directory = getArchivedContainerDir(
            scope.projectId,
            scope.worktreeId,
          );
          const file = path.join(directory, 'container.json');
          const saved = await readFile(file, 'utf8');
          const manifest: unknown = JSON.parse(saved);
          if (typeof manifest !== 'object' || manifest === null)
            throw new Error('Expected the archive manifest');
          expect(manifest).toMatchObject({
            projectId: scope.projectId,
            id: scope.worktreeId,
            kind: 'worktree',
          });
          expect(manifest).not.toHaveProperty('restoredTo');
          expect(manifest).not.toHaveProperty('createdAt', AT);
          await writeFile(file, JSON.stringify({ ...manifest, createdAt: AT }));
          const before = await savedIds(scope);
          const failed = daemon.captureFailures.length;
          await expect(
            scopeRoute
              .createChatScopeRoute()
              .withFence(scope, 'service', (hold) =>
                withArchiveCaptureReservation(directory, 'other-time', () =>
                  hold.captureArchivedContainer(
                    scope.projectId,
                    scope.worktreeId,
                    'other-time',
                  ),
                ),
              ),
          ).rejects.toThrow();
          expect(daemon.captureFailures.slice(failed)).toEqual([
            expect.stringContaining(
              'The archive no longer belongs to this Work Entry.',
            ) as unknown,
          ]);
          await writeFile(file, saved);
          expect(await savedIds(scope)).toEqual(before);
        },
        TIMEOUT_MS,
      );

      it(
        'a Task archived again after its first archive stopped at the data hold keeps both versions of a changed attachment',
        async () => {
          const entryId = await kinds['work entry'].create();
          const files = getWorktreeAttachmentsDir(COWORK_PROJECT, entryId);
          await mkdir(files, { recursive: true });
          await writeFile(path.join(files, 'notes.txt'), 'OLD FILE');
          const archive = (): Promise<unknown> =>
            archiveWorkEntry({
              workspaceId: COWORK_PROJECT,
              entryId,
              requireArchivedContainer: true,
            });
          const undo = setWorkspaceTargetHoldConfirmer((_, __, hold) =>
            hold === 'dataCleanup'
              ? Promise.reject(new Error('The background service is away.'))
              : Promise.resolve((): void => undefined),
          );
          try {
            await expect(archive()).rejects.toThrow(
              "Couldn't add the newest attachments and plans",
            );
          } finally {
            undo();
          }
          await settleDetachedWork();
          expect(await kinds['work entry'].listed()).toContain(entryId);
          await writeFile(path.join(files, 'notes.txt'), 'NEW FILE');
          await archive();
          await settleDetachedWork();
          const kept = getArchivedContainerAttachmentsDir(
            COWORK_PROJECT,
            entryId,
          );
          const names = (await readdir(kept)).sort();
          expect(names).toEqual([
            expect.stringMatching(/^notes-[0-9a-f]{8}\.txt$/),
            'notes.txt',
          ]);
          expect(
            await Promise.all(
              names.map((name) => readFile(path.join(kept, name), 'utf8')),
            ),
          ).toEqual(['NEW FILE', 'OLD FILE']);
          expect(await kinds['work entry'].listed()).not.toContain(entryId);
        },
        TIMEOUT_MS,
      );

      it(
        'a restored archive refuses with its sentence and deletes nothing',
        async () => {
          const scope = await stopped();
          jest
            .spyOn(ledgerLifecycle, 'recordLedgerRestoreIntent')
            .mockResolvedValue('not_durable');
          const destination = restoredScope(scope, await restore(scope));
          await settleDetachedWork();
          const kept =
            await archivedContainers.readArchivedContainerManifestIncludingExpired(
              scope.projectId,
              scope.worktreeId,
            );
          expect(kept.restoredTo?.id).toBe(destination.worktreeId);
          await writeNewer(scope);
          await expect(DOORS["a person's Delete"](scope)).rejects.toThrow(
            "Couldn't remove this worktree because its archive was already restored. It stays in the list.",
          );
          expect((await kinds.worktree.listed()).sort()).toEqual(
            [scope.worktreeId, destination.worktreeId].sort(),
          );
          expect(await textsOf(scope)).toMatchObject({ plain: AFTER_STOP });
        },
        TIMEOUT_MS,
      );

      it(
        'an archive past its keeping time takes the newest chats and is kept from now on',
        async () => {
          const scope = await stopped();
          const file = path.join(
            getArchivedContainerDir(scope.projectId, scope.worktreeId),
            'container.json',
          );
          const hour = 60 * 60 * 1_000;
          await writeJson(file, {
            ...JSON.parse(await readFile(file, 'utf8')),
            archivedAt: new Date(Date.now() - 2 * hour).toISOString(),
            expiresAt: new Date(Date.now() - hour).toISOString(),
          });
          await writeNewer(scope);
          await DOORS["a person's Delete"](scope);
          await settleDetachedWork();
          expect(
            (await archivedContainers.listArchivedContainers(CODE_PROJECT)).map(
              ({ id }) => id,
            ),
          ).toContain(scope.worktreeId);
          expect(await restoredTexts(scope)).toMatchObject({
            'after-stop': 'said in after-stop',
          });
        },
        TIMEOUT_MS,
      );

      it(
        'with no newer chat the finish adds no copy, and the restore is the one of a plain archive',
        async () => {
          const scope = await stopped();
          const before = await savedIds(scope);
          await DOORS.Archive(scope);
          await settleDetachedWork();
          expect(await savedIds(scope)).toEqual(before);
          const response = await restore(scope);
          await expectRestored('worktree', scope, response);
        },
        TIMEOUT_MS,
      );
    });
  });
}
