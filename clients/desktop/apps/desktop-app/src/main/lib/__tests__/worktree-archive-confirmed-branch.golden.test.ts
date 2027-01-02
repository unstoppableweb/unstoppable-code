import { standIn } from '@canopy/core-runtime/platform/testing';
import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import type * as AutomationDaemon from '../../__tests__/helpers/automation-daemon';
import type * as InProcessPlanWrites from '../../__tests__/helpers/in-process-plan-writes';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof IdentityTestHost>(
      '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host',
    )
    .createTsxWorkerThreads(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
    purgeWorktreeData: jest.fn(() => Promise.resolve()),
  })),
  peekObservabilityService: jest.fn(() => null),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.mock('../../archive/desktop-archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('../../__tests__/helpers/desktop-archive-io-engine')
      .executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
}));
jest.mock('../../cost-index/lifecycle', () => ({
  ...jest.requireActual<object>('../../cost-index/lifecycle'),
  prepareEntryCostArchive: jest.fn(() => Promise.resolve()),
  finishEntryCostArchive: jest.fn(() => Promise.resolve()),
}));
jest.mock('../project-worktree-runtime', () => ({
  ...jest.requireActual<object>('../project-worktree-runtime'),
  startProjectWorktreePostCreateSetup: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../daemon-plan-write-route', () =>
  jest
    .requireActual<typeof InProcessPlanWrites>(
      '../../__tests__/helpers/in-process-plan-writes',
    )
    .inProcessPlanWriteRoute(),
);
jest.mock('../daemon-automation-store-route', () =>
  jest.requireActual<typeof AutomationDaemon>(
    '../../__tests__/helpers/automation-daemon',
  ),
);
jest.mock('../daemon-automation-run-route', () =>
  jest.requireActual<typeof AutomationDaemon>(
    '../../__tests__/helpers/automation-daemon',
  ),
);
jest.mock('../../canopy-runtime/daemon-chat-sessions-route', () => ({
  ...jest.requireActual<object>(
    '../../canopy-runtime/daemon-chat-sessions-route',
  ),
  readDaemonChatActiveSessions: jest.fn(() => Promise.resolve(null)),
}));

import { ageFiles } from './fixtures/daemon-chat-host-session';
import { createHash } from 'node:crypto';
import { finishWorktreeRecovery } from '../worktree-recovery-finish';
import { trackedPlansFileUnder } from '@canopy/core-runtime/node/plans/tracked-plans-path';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fs, {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import * as agentSession from '@canopy/core-runtime/node/agent/session';
import {
  lifecycleJournalSlotName,
  readDestructiveJournal,
} from '@canopy/core-runtime/node/w5/destructive-journal';
import {
  archiveMultiRepoWorktreeInCore,
  archiveSingleRepoWorktreeInCore,
} from '@canopy/core-runtime/node/w5/worktree-archive';
import * as gitTreeSnapshot from '@canopy/core-runtime/node/git/git-tree-snapshot';
import { createWorktreeDiscardService } from '@canopy/core-runtime/node/worktree/discard';
import { getCanopyJsonPath } from '@canopy/desktop-shared/node/lib/canopy-json';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import {
  buildCodeReviewScopeKey,
  CODE_REVIEW_CHAT_PROJECT_ID,
  IPC_CHANNELS,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type AppAdvisorWatcherSummary,
  type WorktreeData,
} from '@canopy/desktop-shared/types';
import {
  CORE_WORKSPACE_ITEM_GRANTS,
  CoreWorktreeArchiveParamsSchema,
  CoreWorktreeCreateParamsSchema,
  CoreWorktreeDeleteParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { KeyedAsyncLock } from '@canopy/core-runtime/node/keyed-async-lock';
import { encodeWorkspaceItemId } from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { sweepExpiredWorkEntryArchives } from '../../../../../core-daemon/src/expired-work-entry-archives';
import { createDaemonWorktreeDiscardGitPort } from '../../../../../core-daemon/src/worktree-discard';
import { runAsLocalFenceHolder } from '../../app-advisor/local-fence-holder';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import type * as DaemonArchiveReads from '../../../../../core-daemon/src/archive-execution-reads';
import type * as ArchiveIoEngine from '../../__tests__/helpers/desktop-archive-io-engine';
import * as botEntryGuard from '../../bots/bot-entry-guard';
import * as browserLifecycle from '../../browser/browser-profile-lifecycle';
import { BrowserProfileService } from '../../browser/browser-profile-service';
import { stubDaemonChatScopeWrite } from '../../__tests__/helpers/chat-state-service-fixture';
import * as checkoutWrites from '../../canopy-runtime/daemon-checkout-write-route';
import { resetDaemonChatToPoint } from '../../canopy-runtime/daemon-chat-lifecycle-instructions-route';
import * as hostedTurns from '../../canopy-runtime/daemon-chat-provider-event-route';
import {
  createChatScopeDeletion,
  setChatScopeDeletionForTests,
} from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import * as chatScopeRoute from '../../canopy-runtime/daemon-chat-scope-route';
import * as flatSplitRoute from '../../canopy-runtime/daemon-chat-scope-flat-split-route';
import { setDaemonChatWorkSourceForTests } from '../../canopy-runtime/daemon-chat-work';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import * as reviewScheduler from '../../canopy-runtime/core-review-scheduler';
import * as daemonHealth from '../../canopy-runtime/electron-daemon-health';
import { destructiveJournalTransport } from '../../canopy-runtime/daemon-destructive-journal-client';
import {
  worktreeDiscardCopy,
  worktreeDiscardRefusalCopy,
  worktreeRecoveryRetainedFact,
} from '@canopy/ui-shared/lib/worktree-discard-copy';
import { worktreeRemovalRetryable } from '@canopy/app-state/worktree-discard';
import { registerChatProjectHandlers } from '../../ipc/chat-projects';
import { migrateStandaloneChatToCowork } from '../cowork-migration';
import {
  coworkMigrationMapTestExports,
  writeCoworkMigrationMap,
} from '../cowork-migration-map';
import {
  flatChatSplitTestExports,
  migrateCoworkChatsToWorkEntries,
} from '../cowork-work-entry-migration';
import { registerAppAdvisorWatcherHandlers } from '../../ipc/app-advisor-watchers';
import { registerArchivedContainerHandlers } from '../../ipc/archived-containers';
import { deleteTrackedPlanForIpc } from '../../ipc/plans';
import { registerProjectHandlers } from '../../ipc/projects';
import { registerWorkspaceItemHandlers } from '../../ipc/workspace-items';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { registerWorktreeDiscardHandlers } from '../../ipc/worktree-discard';
import { registerWorktreeHandlers } from '../../ipc/worktrees';
import * as ledger from '../../ledger/lifecycle';
import { canopyRouteFixtures } from '../../mcp/__tests__/helpers/canopy-route-fixtures';
import {
  McpHttpProxyService,
  type CanopyWorktreeSessionRoute,
} from '../../mcp/http-proxy-service';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import { remoteBridgeRemovalCheck } from '../../remote-control/host/removal-authorization';
import * as backgroundContext from '../../services/background-execution-context';
import * as scriptsService from '../../services/scripts-service';
import {
  acquireSplitDestinationWorktreeClaim,
  releaseSplitDestinationWorktreeClaim,
} from '../../services/split-lock-service';
import { setArchivedContainerGitIoExecutorForTests } from '../archived-container-git';
import * as archivedGit from '../archived-container-git';
import * as archiveRecovery from '../archived-container-recovery';
import { restoreArchivedContainer } from '../archived-container-restore';
import {
  applyArchivedContainerRetention,
  purgeExpiredArchivedContainersForWorkspace,
} from '../archived-container-retention';
import { captureWorkEntryArchivedContainer } from '../archived-container-capture';
import * as archivedContainers from '../archived-containers';
import {
  listArchivedContainerManifests,
  readArchivedContainerChats,
  readArchivedContainerTrackedPlans,
} from '../archived-containers';
import * as archiveFailures from '../archive-failure-telemetry';
import * as planPersistence from '../plan-persistence';
import { createTrackedPlan, listTrackedPlans } from '../plan-persistence';
import * as restoreRecords from '../archived-container-restore-records';
import {
  activateWorkEntryWorkspace,
  createWorkEntry,
  listWorkEntries,
  removeWorkEntryRow,
} from '../cowork-work-entries';
import { resolveTrackedPlansFilePath } from '../resolve-worktree';
import * as workspaceRecords from '../workspace-record-decision-port';
import { pendingWorktreeDataPurges } from '../worktree-data-purge-queue';
import { reconcileGitPendingWorktrees } from '../worktree-boot-recovery';
import { setAsideWorktreeRecovery } from '../worktree-recovery-set-aside';
import * as worktreeService from '../worktree-service';
import {
  readWorktreeSummary,
  writeWorktreeSummarySnapshot,
} from '../worktree-summary-persistence';
import { archiveRefusalOutcome } from '@canopy/app-state';
import { getAppErrorDefinition } from '@canopy/protocol/app-errors';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { NODE_INSTRUCTION_FILE_READS } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { createWorkspaceReadinessReader } from '@canopy/core-runtime/node/worktree/workspace-readiness';
import {
  desktopSharedCanopyJsonSource,
  desktopSharedHookNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from '../../../../../core-daemon/src/canopy-json-source';
import * as appErrorPolicy from '../../ipc/app-error-policy';
import { runCreateWorktreeHostAction } from '../../pipelines/host-create-worktree';
import * as autoArchive from '../auto-archive';
import * as autoArchiveBranches from '../auto-archive-branches';
import { electronTeardownPort } from '../auto-archive-teardown';
import { BrowserRetirementTimeoutError } from '../browser-retirement-deadline';
import { resetChatToPoint } from '../chat-reset-to-point';
import * as chatTabsReader from '../chat-tabs-reader';
import type * as ArchiveStorage from '../daemon-archive-storage-route';
import type * as WatcherStoreRoute from '../daemon-watcher-store-route';
import * as discardRoute from '../daemon-worktree-discard-route';
import * as removalAdmission from '../daemon-worktree-removal-admission';
import * as gitModule from '../git';
import {
  listCodeReviewTargets,
  registerCodeReviewTarget,
} from '../code-review-registry';
import * as mainProcessLogging from '../main-process-logging';
import {
  getAgentObservabilityAuditDayFilePath,
  getArchivedContainerAttachmentsDir,
  getArchivedContainerChatsPath,
  getArchivedContainerDir,
  getArchivedContainerGitStateStagedPath,
  getArchivedContainerManifestPath,
  getArchivedContainersRootDir,
  getArchivedContainerTrackedPlansPath,
  getArchiveOnMergeFilePath,
  getCodeReviewRegistryFilePath,
  getDataDir,
  getPlanExploreRegistryFilePath,
  getW5DestructiveLifecycleDir,
  getWorkspaceChatTabsFilePath,
  getWorkspaceConfigPath,
  getWorkspaceDir,
  getWorkspaceIndexFilePath,
  getWorkspaceTrackedPlansFilePath,
  getWorkspaceWorkEntriesFilePath,
  getWorkspaceWorkEntryAutoDeleteFilePath,
  getWorkspaceWorktreesFilePath,
  getWorktreeAttachmentsDir,
  getWorktreeDataDir,
  getWorktreeDir,
  installDesktopWorktreeRowSource,
} from '../paths';
import * as preferencesStore from '../preferences-store';
import { READ_ONLY_SCOPE_ERROR } from '../read-only-scope';
import * as removeTreeModule from '../remove-tree-without-asar';
import * as scriptExecution from '../script-execution';
import * as terminalDrivenChat from '../terminal-driven-chat';
import * as transientRetry from '../transient-error-retry-service';
import { isRecord } from '../type-guards';
import {
  hasUnfinishedWorkspaceDeletion,
  INCARNATION_MARKER,
  readDirectoryStatIdentity,
  readInFlightWorktreeDestructiveOperations,
  readWorkspaceDestructiveRecoveries,
  reportDestructiveRecovery,
  type DestructiveRecoveryRecord,
} from '../w5-destructive-recovery';
import * as windowSend from '../window-send';
import {
  armArchiveOnMerge,
  disarmWorkEntryAutoDeleteByUser,
  listWorkEntryAutoDeleteSnapshots,
  setWorkEntryAutoDeleteFromAgent,
  startWorkEntryAutoDeleteScheduler,
} from '../work-entry-auto-delete';
import * as archiveOnMergeStore from '../work-entry-auto-delete/archive-on-merge';
import { readArms } from '../work-entry-auto-delete/store';
import { deleteWorkspaceById, isWorkspaceIndexed } from '../workspace-deletion';
import {
  readWorkspaceWorktrees,
  updateWorkspaceWorktrees,
} from '../workspace-persistence';
import {
  readAllSidebarItems,
  refreshWorkspaceRegistries,
} from '../sidebar-items';
import { stopPolling } from '../github-poller';
import { registerWorkspaceTypes } from '../workspace-registry';
import {
  setWorkspaceTargetHoldConfirmer,
  withWorkspaceTargetAutoArchiveLease,
} from '../workspace-target-exclusion';
import * as branchCheck from '../worktree-archive-branch-check';
import {
  describeWorktreeDiscard,
  withTypedArchiveRefusal,
} from '../worktree-discard';
import { getWorktreeItemStore } from '../worktree-item-store';
import * as liveCleanup from '../worktree-live-cleanup';
import { recordWorktreeActivity } from '../worktree-observer-records';
import { listWorktreeRecovery } from '../worktree-recovery-description';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
  warningRequiresDestructiveCleanup,
} from '../worktree-service';
import {
  chat,
  startDaemonChats,
  type DaemonChats,
  type Scope,
} from './archive-restore-daemon-chats-suite';
import {
  isStored,
  refuseWipes,
  saidOnDisk,
  WIPE_STOPS,
} from './fixtures/refused-chat-wipes';
import { registerAutoDeleteDaemonChatsSuite } from './auto-delete-daemon-chats-suite';
import { registerPairedDeviceSmallDeletesSuite } from './paired-device-small-deletes-suite';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';

const including = (...items: unknown[]): unknown =>
  expect.arrayContaining(items);
const containing = (text: string): unknown => expect.stringContaining(text);
const something = (): unknown => expect.anything();

jest.setTimeout(60_000);

const PROJECT = 'removal';
const MEMBERS = 'members';
const NOTES = 'notes';
const FIXTURE_PARENT =
  process.platform === 'linux' && existsSync('/dev/shm')
    ? '/dev/shm'
    : os.tmpdir();
const USER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'renderer',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};
const WIRE: CanopyCallerDescriptor = {
  ...USER,
  clientInstanceId: 'agent-action:removal',
  grants: ['core.worktree.read', 'core.worktree.write', 'core.workspace.write'],
};

type Fields = Record<string, unknown>;
type DaemonArchivedChats = Awaited<
  ReturnType<typeof readArchivedContainerChats>
>;
type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
const event = standIn<IpcMainInvokeEvent>({
  sender: { isDestroyed: (): boolean => false, send: (): void => {} },
});
const engine = jest.requireActual<typeof ArchiveIoEngine>(
  '../../__tests__/helpers/desktop-archive-io-engine',
);
const runArchiveIo = engine.executeArchiveIoRequest;

let root: string;
let repo: string;
let aliasDataRoot = false;
let originalDataDir: string | undefined;
let uninstallRowSource: () => void;
let closeW5Store: () => Promise<void>;
let runtime: DesktopCanopyDispatcher;
let inspector: ReturnType<typeof createWorktreeDiscardService>;
const effects: string[] = [];
const failing = new Set<string>();

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function hasBranch(repoPath: string, name: string): boolean {
  return git(repoPath, ['branch', '--list', name]) !== '';
}

let template: string | undefined;

function createRepository(parent: string): string {
  if (!template) {
    template = mkdtempSync(path.join(FIXTURE_PARENT, 'canopy-removal-base-'));
    const origin = path.join(template, 'app.git');
    const work = path.join(template, 'app');
    git(template, ['init', '-q', '--bare', '-b', 'main', origin]);
    git(origin, ['config', 'core.hooksPath', os.devNull]);
    git(template, ['clone', '-q', '-o', 'origin', origin, work]);
    for (const [key, value] of [
      ['core.hooksPath', os.devNull],
      ['user.name', 'Canopy Test'],
      ['user.email', 'test@canopy.example'],
      ['commit.gpgsign', 'false'],
    ])
      git(work, ['config', key, value]);
    git(work, ['checkout', '-q', '-b', 'main']);
    execFileSync('sh', ['-c', 'echo base > README.md'], { cwd: work });
    git(work, ['add', '-A']);
    git(work, ['commit', '-q', '-m', 'base']);
    git(work, ['push', '-q', '-u', 'origin', 'main']);
  }
  cpSync(template, parent, { recursive: true });
  const work = path.join(parent, 'app');
  git(work, ['remote', 'set-url', 'origin', path.join(parent, 'app.git')]);
  git(work, ['update-index', '-q', '--refresh']);
  return work;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeProject(
  id: string,
  type: 'single-repo' | 'multi-repo' | 'cowork',
  config: Fields,
): Promise<void> {
  await writeJson(getWorkspaceIndexFilePath(), {
    version: 1,
    workspaces: [
      { id, name: id, type, color: 'blue', collapsed: false, order: 0 },
    ],
  });
  await writeJson(getWorkspaceConfigPath(id), { version: 1, type, ...config });
}

async function filesIn(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile())
      files[path.relative(folder, file)] = await readFile(file, 'base64');
  }
  return files;
}

const CREATED_AT = '2026-09-01T00:00:00.000Z';

async function writeCoworkProjects(
  ...projects: [id: string, name: string][]
): Promise<void> {
  const cowork = { createdAt: CREATED_AT, archiveRetentionDays: 7 };
  for (const [id] of projects) await writeProject(id, 'cowork', { cowork });
  await writeJson(getWorkspaceIndexFilePath(), {
    version: 1,
    workspaces: projects.map(([id, name], order) => ({
      id,
      name,
      type: 'cowork',
      color: 'blue',
      collapsed: false,
      order,
    })),
  });
  await refreshWorkspaceRegistries();
}

async function writeNotes(): Promise<string> {
  const createdAt = CREATED_AT;
  await writeProject(NOTES, 'cowork', { cowork: { createdAt } });
  const tasks = getWorkspaceWorkEntriesFilePath(NOTES);
  await writeJson(tasks, {
    version: 1,
    entries: [{ id: 'task', title: 'Task', createdAt }],
  });
  jest
    .spyOn(agentSession, 'destroyWorktreeSessions')
    .mockImplementation((_projectId, worktreeId) => {
      effects.push(`stop ${worktreeId}`);
      return Promise.resolve();
    });
  return tasks;
}

beforeAll(() => {
  uninstallRowSource = installDesktopWorktreeRowSource();
});

afterAll(() => {
  uninstallRowSource();
  if (template) rmSync(template, { recursive: true, force: true });
});

beforeEach(async () => {
  effects.length = 0;
  failing.clear();
  handlers.clear();
  root = await realpath(
    await mkdtemp(path.join(FIXTURE_PARENT, 'canopy-removal-')),
  );
  repo = createRepository(path.join(root, 'repos'));
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = path.join(root, 'data');
  if (aliasDataRoot) {
    await mkdir(path.join(root, 'real-data'));
    await symlink(
      path.join(root, 'real-data'),
      process.env.CANOPY_DATA_DIR,
      'junction',
    );
  }
  await writeProject(PROJECT, 'single-repo', {
    repoPath: repo,
    scripts: { teardown: 'echo down' },
  });
  registerWorkspaceTypes(
    new Map([
      [PROJECT, 'single-repo'],
      [MEMBERS, 'multi-repo'],
      [NOTES, 'cowork'],
    ]),
  );
  setChatScopeDeletionForTests(
    createChatScopeDeletion({
      route: () =>
        chatScopeRoute.createChatScopeRoute({
          route: () => 'daemon',
          workspaceType: () => 'single-repo',
          registryComplete: () => true,
          hasCodeReviewRow: () => false,
          daemon: stubDaemonChatScopeWrite,
        }),
      revokeScopeSecrets: () => Promise.resolve(),
    }),
  );
  setDaemonChatWorkSourceForTests({
    queuedChats: () => Promise.resolve([]),
    runningWork: () =>
      Promise.resolve({ runningChatIds: [], backgroundWorkChatIds: [] }),
    waitingRetries: () => Promise.resolve([]),
    savedHookChats: () => Promise.resolve([]),
  });
  closeW5Store = await installRoutedW5GoldenStore();
  const osName = hostPlatformOperatingSystem();
  inspector = createWorktreeDiscardService({
    dataRoot: await realpath(getDataDir()),
    os: osName,
    git: createDaemonWorktreeDiscardGitPort({ os: osName }),
  });
  jest
    .spyOn(discardRoute, 'describeWorktreeDiscardThroughDaemon')
    .mockImplementation((workspaceId, worktreeId, options) =>
      inspector.describeWorktreeDiscard({
        workspaceId,
        worktreeId,
        ...options,
      }),
    );
  jest
    .spyOn(discardRoute, 'discardWorktreeThroughDaemon')
    .mockImplementation((request, execute) =>
      inspector.discardWorktree(request, execute),
    );
  jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
    handlers.set(channel, (...args) => Reflect.apply(handler, undefined, args));
  });
  jest
    .spyOn(scriptExecution, 'runDesktopScript')
    .mockImplementation(({ runId = 'run', context, script }) => {
      const name =
        context.kind === 'workspace-repo'
          ? `${script.scriptName} ${context.repoId}`
          : script.scriptName;
      effects.push(`run ${name}`);
      const failed = failing.has(name);
      return Promise.resolve({
        runId,
        logRef: null,
        response: {
          success: !failed,
          exitCode: failed ? 1 : 0,
          output: failed ? `${name} exploded` : '',
          timedOut: false,
          durationMs: 0,
        },
      });
    });
  jest
    .spyOn(scriptsService, 'cancelWorktreeSetup')
    .mockImplementation((): Promise<void> => {
      effects.push('cancel setup');
      return Promise.resolve();
    });
  const cleanUp = liveCleanup.cleanupLiveWorktreeState;
  jest
    .spyOn(liveCleanup, 'cleanupLiveWorktreeState')
    .mockImplementation((...args) => {
      effects.push('drain live state');
      return cleanUp(...args);
    });
  const port = liveCleanup.electronLiveResourcePort;
  const drain = port.drainWorktree.bind(port);
  jest.spyOn(port, 'drainWorktree').mockImplementation((...args) => {
    effects.push('drain live state');
    return drain(...args);
  });
  jest
    .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
    .mockResolvedValue([]);
  stopPolling();
  runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  const resolveCaller = (): CanopyCallerDescriptor => USER;
  const options = { dispatcher: runtime, resolveCaller };
  registerProjectHandlers(() => null, runtime, resolveCaller);
  registerWorkspaceHandlers(() => null, options);
  registerWorktreeHandlers(() => null, options);
  registerWorktreeDiscardHandlers(options);
  registerChatProjectHandlers(options);
});

afterEach(async () => {
  setChatScopeDeletionForTests();
  setDaemonChatWorkSourceForTests();
  registerWorkspaceTypes(new Map());
  await settleDetachedWork();
  await runtime.shutdown();
  await closeW5Store();
  setArchivedContainerGitIoExecutorForTests();
  jest.restoreAllMocks();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

function useServiceChats(): (() => DaemonChats) & {
  restart: () => Promise<void>;
} {
  let service: DaemonChats;
  const start = async (): Promise<void> => {
    service = await startDaemonChats(await realpath(getDataDir()));
  };
  beforeEach(async () => {
    await start();
    const write: DaemonChats['write'] = (...args) => service.write(...args);
    const createRoute = chatScopeRoute.createChatScopeRoute;
    jest
      .spyOn(chatScopeRoute, 'createChatScopeRoute')
      .mockImplementation((options) =>
        createRoute({ ...options, daemon: write }),
      );
    setChatScopeDeletionForTests(
      createChatScopeDeletion({
        route: () => chatScopeRoute.createChatScopeRoute(),
        revokeScopeSecrets: () => Promise.resolve(),
      }),
    );
  });
  afterEach(async () => {
    await settleDetachedWork();
    await service.release();
  });
  return Object.assign(() => service, {
    restart: async (): Promise<void> => {
      await service.release();
      await start();
    },
  });
}

const invoke = async (
  channel: string,
  ...args: unknown[]
): Promise<unknown> => {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`${channel} is unregistered`);
  return await handler(event, ...args);
};

function fieldsOf(value: unknown): Fields {
  if (!isRecord(value)) throw new Error('Expected a record');
  return value;
}

const readFields = async (filePath: string): Promise<Fields> =>
  fieldsOf(JSON.parse(await readFile(filePath, 'utf8')));

function missingFile(error: unknown): null {
  if (Reflect.get(Object(error), 'code') === 'ENOENT') return null;
  throw error;
}

const contentsOf = (filePath: string): Promise<string | null> =>
  readFile(filePath, 'utf8').catch(missingFile);

async function rejectionOf(answer: Promise<unknown>): Promise<string> {
  const thrown = await answer.then(
    (): never => {
      throw new Error('Expected a rejection');
    },
    (error: unknown) => error,
  );
  return thrown instanceof Error ? thrown.message : String(thrown);
}

async function rowOf(
  worktreeId: string,
  workspaceId = PROJECT,
): Promise<WorktreeData> {
  const row = (await readWorkspaceWorktrees(workspaceId)).find(
    (entry) => entry.uuid === worktreeId,
  );
  if (!row) throw new Error(`No persisted row for ${worktreeId}`);
  return row;
}

async function createWorktree(
  branchName = 'removal/topic',
  workspaceId = PROJECT,
): Promise<WorktreeData> {
  const created = fieldsOf(
    workspaceId === PROJECT
      ? await invoke(IPC_CHANNELS.worktreeCreate, {
          projectId: PROJECT,
          branchName,
        })
      : await invoke(IPC_CHANNELS.workspaceCreateWorktree, {
          workspaceId,
          branchName,
        }),
  );
  await settleDetachedWork();
  effects.length = 0;
  return rowOf(String(created.id), workspaceId);
}

async function relistWorktree(
  worktreeId: string,
  identity: Partial<Pick<WorktreeData, 'displayName' | 'storageKey'>>,
  workspaceId = PROJECT,
): Promise<void> {
  const row = await rowOf(worktreeId, workspaceId);
  await updateWorkspaceWorktrees(workspaceId, (rows) =>
    rows.filter((entry) => entry.uuid !== worktreeId),
  );
  await updateWorkspaceWorktrees(workspaceId, (rows) => [
    ...rows,
    { ...row, ...identity, replica: undefined },
  ]);
  expect(await rowOf(worktreeId, workspaceId)).toMatchObject(identity);
}

const checkoutOf = (row: WorktreeData, workspaceId = PROJECT): string =>
  getWorktreeDir(workspaceId, row.uuid);

const quarantineOf = (row: WorktreeData, workspaceId = PROJECT): string => {
  const dir = checkoutOf(row, workspaceId);
  return path.join(
    path.dirname(dir),
    `.${path.basename(dir)}.archive-quarantine`,
  );
};

const journalFileOf = (worktreeId: string): string =>
  path.join(
    getW5DestructiveLifecycleDir(),
    lifecycleJournalSlotName(PROJECT, worktreeId),
  );

async function journalOf(
  row: WorktreeData,
  workspaceId = PROJECT,
): Promise<DestructiveRecoveryRecord | undefined> {
  const records = await readWorkspaceDestructiveRecoveries(workspaceId);
  return records.find((record) => record.worktreeId === row.uuid);
}

const rowIds = async (workspaceId = PROJECT): Promise<string[]> =>
  (await readWorkspaceWorktrees(workspaceId)).map(({ uuid }) => uuid);

const archivedIds = async (workspaceId = PROJECT): Promise<string[]> =>
  (await listArchivedContainerManifests(workspaceId)).map(
    (manifest) => manifest.originalWorktree?.uuid ?? manifest.id,
  );

async function expectUntouched(...rows: WorktreeData[]): Promise<void> {
  expect(effects).toEqual([]);
  await expectKept(...rows);
}

async function expectKept(...rows: WorktreeData[]): Promise<void> {
  for (const row of rows) {
    expect(await contentsOf(path.join(checkoutOf(row), 'README.md'))).toBe(
      'base\n',
    );
    expect(await rowIds()).toContain(row.uuid);
    expect(await journalOf(row)).toBeUndefined();
    expect(await archivedIds()).not.toContain(row.uuid);
  }
}

async function shareCheckout(
  row: WorktreeData,
  workspaceId = PROJECT,
): Promise<{ other: WorktreeData; work: string }> {
  const other = await createWorktree(`${row.branchName}-owner`, workspaceId);
  await relistWorktree(
    other.uuid,
    { displayName: row.displayName },
    workspaceId,
  );
  expect(checkoutOf(other, workspaceId)).toBe(checkoutOf(row, workspaceId));
  const work = path.join(checkoutOf(row, workspaceId), 'unsaved.txt');
  await writeFile(work, 'other work\n');
  effects.length = 0;
  return { other, work };
}

const loseSource = (): Promise<void> =>
  rm(repo, { recursive: true, force: true });

function loseArchivedSnapshots(): void {
  const refs = git(repo, [
    'for-each-ref',
    '--format=%(refname)',
    `refs/app/archived-containers/${PROJECT}/`,
  ]);
  for (const ref of refs.split('\n').filter(Boolean))
    git(repo, ['update-ref', '-d', ref]);
  git(repo, ['reflog', 'expire', '--expire=now', '--all']);
  git(repo, ['gc', '--quiet', '--prune=now']);
}

const archive = (row: WorktreeData, request: Fields = {}): Promise<unknown> =>
  invoke(IPC_CHANNELS.worktreeArchive, {
    projectId: PROJECT,
    worktreeId: row.uuid,
    expectedCreatedAt: row.createdAt,
    lockAfterArchive: true,
    ...request,
  });

const archiveMembers = (
  row: WorktreeData,
  request: Fields = {},
): Promise<unknown> =>
  invoke(IPC_CHANNELS.workspaceArchiveWorktree, {
    workspaceId: MEMBERS,
    worktreeId: row.uuid,
    expectedCreatedAt: row.createdAt,
    lockAfterArchive: true,
    ...request,
  });

const deleteProject = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT });

const deleteMembers = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS });

async function readForWire(
  row: WorktreeData,
  workspaceId = PROJECT,
): Promise<{ expectedRevision: number; expectedCreatedAt: string }> {
  const read = await runtime.query(
    'core.worktree.get',
    { scope: { workspaceId }, worktreeId: row.uuid },
    { caller: WIRE },
  );
  return {
    expectedRevision: read.revision ?? 0,
    expectedCreatedAt: read.createdAt,
  };
}

async function archiveOnTheWire(
  row: WorktreeData,
  workspaceId = PROJECT,
  read?: { expectedRevision: number; expectedCreatedAt: string },
): Promise<unknown> {
  return runtime.instruction(
    'core.worktree.archive',
    CoreWorktreeArchiveParamsSchema.parse({
      scope: { workspaceId },
      worktreeId: row.uuid,
      ...(read ?? (await readForWire(row, workspaceId))),
      archived: true,
    }),
    { caller: WIRE },
  );
}

async function deleteOnTheWire(
  row: WorktreeData,
  workspaceId = PROJECT,
): Promise<unknown> {
  const metadata = { idempotencyKey: `removal-delete-${row.uuid}` };
  return runtime.instruction(
    'core.worktree.delete',
    CoreWorktreeDeleteParamsSchema.parse({
      scope: { workspaceId },
      worktreeId: row.uuid,
      ...(await readForWire(row, workspaceId)),
      _meta: metadata,
    }),
    { caller: WIRE, metadata },
  );
}

function autoDelete(
  row: WorktreeData,
  teardown: 'error' | 'force',
  workspaceId = PROJECT,
  revalidate?: () => Promise<{ deleteBranch?: boolean }>,
): ReturnType<typeof autoArchive.removeWorkspaceTarget> {
  return withWorkspaceTargetAutoArchiveLease(workspaceId, row.uuid, () =>
    autoArchive.removeWorkspaceTarget(
      {
        surface: workspaceId === PROJECT ? 'single-repo' : 'multi-repo',
        workspaceId,
        workspaceName: workspaceId,
        targetId: row.uuid,
        targetName: row.displayName,
        createdAt: row.createdAt,
        ...(row.lastTouchedAt === undefined
          ? {}
          : { lastTouchedAt: row.lastTouchedAt }),
        inactivityDays: 7,
        worktree: row,
      },
      { mode: 'delete', teardown, branch: { kind: 'keep' } },
      'auto-delete',
      revalidate,
    ),
  );
}

async function whileSplitting<T>(
  row: WorktreeData,
  work: () => Promise<T>,
): Promise<T> {
  acquireSplitDestinationWorktreeClaim(PROJECT, row.uuid);
  try {
    return await work();
  } finally {
    releaseSplitDestinationWorktreeClaim(PROJECT, row.uuid);
  }
}

function failCheckoutRemovalOnce(): void {
  let failed = false;
  jest
    .spyOn(engine, 'executeArchiveIoRequest')
    .mockImplementation((request, signal, hooks) => {
      if (request.type !== 'remove-worktree' || failed)
        return runArchiveIo(request, signal, hooks);
      failed = true;
      return Promise.reject(new Error('remove-worktree failed'));
    });
}

function atRemovalLock(before: () => void | Promise<void>): void {
  const lock = gitModule.withWorktreeRemovalLock;
  jest
    .spyOn(gitModule, 'withWorktreeRemovalLock')
    .mockImplementationOnce((repoPath, operation) =>
      lock(repoPath, async (remove) => {
        await before();
        return operation(remove);
      }),
    );
}

async function interrupt(
  when: 'before the checkout moves aside' | 'after the checkout moved aside',
  removal: () => Promise<unknown>,
): Promise<void> {
  setArchivedContainerGitIoExecutorForTests(
    async (request, signal = new AbortController().signal) => {
      const stop = request.type === 'prepare-teardown';
      if (stop && when === 'before the checkout moves aside')
        throw new Error('stopped');
      const result = await runArchiveIo(request, signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      });
      if (stop) throw new Error('stopped');
      return result;
    },
  );
  await rejectionOf(removal());
  setArchivedContainerGitIoExecutorForTests();
  effects.length = 0;
}

async function createProjectRepository(
  source: string,
  files: Record<string, string> = {},
): Promise<void> {
  createRepository(path.dirname(source));
  await writeFile(path.join(source, '.gitignore'), 'repos/\n');
  await writeFile(getCanopyJsonPath(source), '{ "version": 1 }\n');
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await writeFile(path.join(source, name), content);
  }
  git(source, ['add', '-A']);
  git(source, ['commit', '-q', '-m', 'project root']);
  git(source, ['push', '-q', 'origin', 'main']);
}

async function addMembers(
  options: { source?: false; sharedMember?: true; memberLink?: true } = {},
): Promise<Record<string, string>> {
  const api = createRepository(path.join(root, 'api'));
  const web = createRepository(path.join(root, 'web'));
  const repos: Record<string, string> = {
    api,
    web,
    ...(options.sharedMember ? { 'api-alias': `${api}/` } : {}),
  };
  if (options.memberLink) {
    repos['api-link'] = path.join(root, 'api-link');
    await symlink(api, repos['api-link'], 'junction');
  }
  const source = path.join(root, 'stack', 'app');
  if (options.source !== false) await createProjectRepository(source);
  await writeProject(MEMBERS, 'multi-repo', {
    ...(options.source === false ? {} : { sourceRepoPath: source }),
    repos: Object.entries(repos).map(([id, repoPath]) => ({
      id,
      name: id,
      repoPath,
      scripts: { teardown: 'echo down' },
    })),
    scripts: {
      'before-teardown': 'echo before',
      'after-teardown': 'echo after',
    },
  });
  return options.source === false ? repos : { ...repos, root: source };
}

const describeDiscard = async (
  row: WorktreeData,
  request: Fields = {},
): Promise<Fields> =>
  fieldsOf(
    await invoke(IPC_CHANNELS.worktreeDiscardDescribe, {
      projectId: PROJECT,
      worktreeId: row.uuid,
      ...request,
    }),
  );

const discard = async (
  row: WorktreeData,
  confirmation: unknown = 'any',
  request: Fields = {},
): Promise<Fields> =>
  fieldsOf(
    await invoke(IPC_CHANNELS.worktreeDiscard, {
      projectId: PROJECT,
      worktreeId: row.uuid,
      confirmation,
      ...request,
    }),
  );

async function expectDiscarded(
  row: WorktreeData,
  ...targets: [kind: string, location: string][]
): Promise<void> {
  const described = await describeDiscard(row);
  expect(described.status).toBe('discardable');
  for (const [kind, location] of targets)
    expect(described.targets).toContainEqual(
      expect.objectContaining({ kind, path: await realpath(location) }),
    );
  const discarded = await discard(row, described.confirmation);
  expect(discarded.status).toBe('discarded');
  expect(discarded.removed).toEqual(
    expect.arrayContaining(targets.map(([kind]) => kind)),
  );
  for (const [, location] of targets) expect(existsSync(location)).toBe(false);
  expect(existsSync(checkoutOf(row))).toBe(false);
  expect(await rowIds()).not.toContain(row.uuid);
  expect(await journalOf(row)).toMatchObject({ state: 'completed' });
}

async function expectBothRefuse(
  row: WorktreeData,
  reason: string,
  worktreeId = row.uuid,
): Promise<void> {
  const refused = { status: 'refused', refusal: { reason }, targets: [] };
  const params = { workspaceId: PROJECT, worktreeId };
  const daemon = await inspector.describeWorktreeDiscard(params);
  const desktop = await describeWorktreeDiscard(PROJECT, worktreeId);
  expect({ daemon, desktop }).toMatchObject({
    daemon: refused,
    desktop: refused,
  });
  expect(await discard(row, daemon.confirmation, { worktreeId })).toMatchObject(
    { status: 'refused', reason },
  );
  jest
    .spyOn(discardRoute, 'discardWorktreeThroughDaemon')
    .mockImplementationOnce((_request, execute) => execute());
  expect(
    await discard(row, desktop.confirmation, { worktreeId }),
  ).toMatchObject({ status: 'refused', reason });
  expect(effects).toEqual([]);
}

async function savedUnderAnotherRoot(): Promise<(target: string) => string> {
  const alias = path.join(root, 'saved-data');
  await symlink(await realpath(getDataDir()), alias, 'junction');
  return (target) => path.join(alias, path.relative(getDataDir(), target));
}

async function editStagedCapture(
  row: WorktreeData,
  edit: (capture: Fields, teardown: Fields) => Fields,
): Promise<void> {
  const file = getArchivedContainerGitStateStagedPath(PROJECT, row.uuid);
  const capture = await readFields(file);
  await writeJson(file, edit(capture, fieldsOf(capture.teardown)));
}

async function saveTeardownUnder(
  row: WorktreeData,
  saved: (target: string) => string,
): Promise<void> {
  await editStagedCapture(row, (capture, teardown) => ({
    ...capture,
    teardown: {
      ...teardown,
      canonicalPath: saved(String(teardown.canonicalPath)),
      quarantinePath: saved(String(teardown.quarantinePath)),
    },
  }));
}

const throughParent = (target: string): string => {
  const parent = path.dirname(target);
  return [parent, '..', path.basename(parent), path.basename(target)].join(
    path.sep,
  );
};

describe('discarding a worktree whose removal cannot finish', () => {
  it('happens only once its source is gone, for the description the user confirmed, while no split holds it', async () => {
    const row = await createWorktree();
    await expectBothRefuse(row, 'no-broken-removal');

    await loseSource();
    const described = await describeDiscard(row);
    expect(described).toMatchObject({
      status: 'discardable',
      causes: ['source-gone'],
      targets: [{ kind: 'live-checkout', reason: 'source-gone' }],
    });
    const { confirmation } = described;
    expect(await discard(row, 'another-description')).toMatchObject({
      status: 'refused',
      reason: 'changed',
      description: { confirmation },
    });
    expect(
      await whileSplitting(row, () => discard(row, confirmation)),
    ).toMatchObject({ status: 'refused', reason: 'busy' });
    await expectUntouched(row);

    await expectDiscarded(row, ['live-checkout', checkoutOf(row)]);
    expect(effects).toEqual(['drain live state']);
    expect(await archivedIds()).toEqual([]);
    expect(await journalOf(row)).toMatchObject({
      operation: 'worktree-delete',
      outcome: { success: true, discard: { removed: ['live-checkout'] } },
    });
  });

  it.each([
    ['checkout folder', 'displayName'],
    ['storage key', 'storageKey'],
  ] as const)(
    'is refused while another listed worktree uses its %s, and allowed for one with its own',
    async (_, key) => {
      const row = await createWorktree('removal/shared');
      const other = await createWorktree('removal/owner');
      const separate = await createWorktree('removal/separate');
      if (key === 'displayName')
        await relistWorktree(other.uuid, { displayName: row.displayName });
      else
        for (const { uuid } of [row, other])
          await relistWorktree(uuid, { storageKey: 'legacy-owner' });
      const work = path.join(checkoutOf(other), 'unsaved.txt');
      await writeFile(work, 'other work\n');
      const rows = await readWorkspaceWorktrees(PROJECT);
      await loseSource();

      await expectBothRefuse(row, 'evidence-mismatch');
      const message = worktreeDiscardRefusalCopy('evidence-mismatch');
      expect(message).toMatch(/another worktree.*same folder/i);
      const description = await describeWorktreeDiscard(PROJECT, row.uuid);
      const { lead, disconnectedWarning } = worktreeDiscardCopy(description);
      expect([lead, disconnectedWarning, message].join(' ')).not.toMatch(
        /try again|already gone/i,
      );
      expect(
        worktreeRemovalRetryable({
          phase: 'open',
          busy: false,
          offer: {
            workspaceId: PROJECT,
            worktreeId: row.uuid,
            worktreeName: row.displayName,
            message,
            retry: jest.fn(),
          },
          description,
          error: { kind: 'refused', reason: 'evidence-mismatch' },
        }),
      ).toBe(false);
      expect(await contentsOf(work)).toBe('other work\n');
      expect(await readWorkspaceWorktrees(PROJECT)).toEqual(rows);
      await expectUntouched(row, other);

      await expectDiscarded(separate, ['live-checkout', checkoutOf(separate)]);
      await expectKept(row, other);
    },
  );

  it('says which repositories still hold uncommitted changes when the source of another one is gone', async () => {
    const { api } = await addMembers({ source: false });
    const row = await createWorktree('topic', MEMBERS);
    const web = path.join(checkoutOf(row, MEMBERS), 'repos', 'web');
    await writeFile(path.join(web, 'unsaved.txt'), 'work\n');
    await rm(api, { recursive: true });
    const described = {
      status: 'discardable',
      targets: [
        {
          kind: 'live-checkout',
          repositories: [
            { repoId: 'api', relativePath: path.join('repos', 'api') },
            {
              repoId: 'web',
              relativePath: path.join('repos', 'web'),
              uncommittedChanges: true,
            },
          ],
        },
      ],
    };
    expect(await describeWorktreeDiscard(MEMBERS, row.uuid)).toMatchObject(
      described,
    );
    expect(
      await inspector.describeWorktreeDiscard({
        workspaceId: MEMBERS,
        worktreeId: row.uuid,
      }),
    ).toMatchObject(described);
  });

  interface Claim {
    checkoutName?: string;
    storageKey?: string;
    target: string;
    saved?: string;
    kind?: 'files-only-recovery';
  }
  const containerOf = (worktreeId: string): string =>
    getArchivedContainerDir(PROJECT, worktreeId);
  const checkoutClaim = (other: WorktreeData): Claim => ({
    checkoutName: other.displayName,
    target: checkoutOf(other),
  });

  it.each<
    [
      string,
      string,
      (row: WorktreeData, other: WorktreeData) => Claim | Promise<Claim>,
    ]
  >([
    [
      "another worktree's checkout",
      'evidence-mismatch',
      (_, other): Claim => checkoutClaim(other),
    ],
    [
      "another worktree's storage key",
      'evidence-mismatch',
      (row, other): Claim => ({
        storageKey: other.uuid,
        target: checkoutOf(row),
      }),
    ],
    [
      'the archive of a worktree stored under an older key',
      'evidence-mismatch',
      async (_, other): Promise<Claim> => {
        await relistWorktree(other.uuid, { storageKey: 'legacy-owner' });
        return {
          storageKey: other.uuid,
          target: containerOf(other.uuid),
          kind: 'files-only-recovery',
        };
      },
    ],
    [
      'a checkout no listed worktree has',
      'evidence-mismatch',
      (row): Claim => ({
        checkoutName: 'unlisted-checkout',
        target: path.join(path.dirname(checkoutOf(row)), 'unlisted-checkout'),
      }),
    ],
    [
      'a storage key no listed worktree has',
      'evidence-mismatch',
      (): Claim => ({
        storageKey: 'unlisted-storage',
        target: containerOf('unlisted-storage'),
        kind: 'files-only-recovery',
      }),
    ],
    [
      'a checkout name in other capitals',
      'unverifiable-target',
      (_, other): Claim => ({
        ...checkoutClaim(other),
        checkoutName: other.displayName.toUpperCase(),
      }),
    ],
    [
      'a storage key with capitals',
      'unverifiable-target',
      (row): Claim => ({
        storageKey: 'Mixed-key',
        target: containerOf(row.uuid),
        kind: 'files-only-recovery',
      }),
    ],
    [
      'a checkout named like a quarantine',
      'unverifiable-target',
      async (_, other): Promise<Claim> => {
        const target = quarantineOf(other);
        await rename(checkoutOf(other), target);
        return { checkoutName: path.basename(target), target };
      },
    ],
    [
      "another worktree's checkout and an unsafe storage key",
      'unverifiable-target',
      (_, other): Claim => ({ ...checkoutClaim(other), storageKey: '..' }),
    ],
    [
      "another worktree's checkout through a malformed path",
      'evidence-unreadable',
      (_, other): Claim => ({
        ...checkoutClaim(other),
        saved: checkoutOf(other) + path.sep,
      }),
    ],
  ])(
    'refuses an interrupted discard whose record claims %s, removing nothing',
    async (_, reason, claim) => {
      const row = await createWorktree('removal/interrupted');
      const other = await createWorktree('removal/other');
      await interrupt('before the checkout moves aside', () => archive(row));
      const {
        target,
        saved = target,
        kind = 'live-checkout',
        checkoutName = row.displayName,
        storageKey = row.storageKey ?? row.uuid,
      } = await claim(row, other);
      await mkdir(target, { recursive: true });
      const identity = await readDirectoryStatIdentity(target);
      const file = journalFileOf(row.uuid);
      await writeJson(file, {
        ...(await readFields(file)),
        operation: 'worktree-delete',
        steps: [{ phase: `discard:target:${kind}`, state: 'pending' }],
        capturedKeys: { checkoutName, storageKey },
        ownedPaths: [{ path: saved, identity }],
      });
      const bytes = await contentsOf(file);

      await expectBothRefuse(row, reason);
      expect(await contentsOf(file)).toBe(bytes);
      expect(await readDirectoryStatIdentity(target)).toBe(identity);
      expect(existsSync(checkoutOf(row))).toBe(true);
      expect((await rowIds()).sort()).toEqual([row.uuid, other.uuid].sort());
    },
  );

  it('describes an interrupted discard whose worktree already left the list', async () => {
    const row = await createWorktree();
    const target = checkoutOf(row);
    await interrupt('before the checkout moves aside', () => archive(row));
    const identity = await readDirectoryStatIdentity(target);
    const file = journalFileOf(row.uuid);
    await writeJson(file, {
      ...(await readFields(file)),
      operation: 'worktree-delete',
      steps: [
        { phase: 'discard:target:live-checkout', state: 'pending' },
        { phase: 'canonical-row-removal', state: 'done' },
      ],
      capturedKeys: {
        checkoutName: row.displayName,
        storageKey: row.storageKey ?? row.uuid,
      },
      ownedPaths: [{ path: target, identity }],
    });
    const bytes = await contentsOf(file);
    await updateWorkspaceWorktrees(PROJECT, () => []);

    const params = { workspaceId: PROJECT, worktreeId: row.uuid };
    for (const described of [
      await inspector.describeWorktreeDiscard(params),
      await describeWorktreeDiscard(PROJECT, row.uuid),
    ])
      expect(described).toMatchObject({
        status: 'discardable',
        causes: ['interrupted-discard'],
        targets: [{ kind: 'live-checkout', identity }],
      });
    expect(await contentsOf(file)).toBe(bytes);
    expect(await readDirectoryStatIdentity(target)).toBe(identity);
  });

  it('refuses to finish the discard of an unlisted worktree whose ID is another one’s storage key', async () => {
    const owner = await createWorktree();
    const worktreeId = 'legacy-owner';
    await relistWorktree(owner.uuid, { storageKey: worktreeId });
    const target = containerOf(worktreeId);
    await mkdir(target, { recursive: true });
    const identity = await readDirectoryStatIdentity(target);
    const file = journalFileOf(worktreeId);
    await writeJson(file, {
      version: 1,
      operationId: '4a17df07-7333-4253-973c-c1e9026eb1a2',
      operation: 'worktree-delete',
      workspaceId: PROJECT,
      worktreeId,
      createdAt: owner.createdAt,
      directoryIdentity: await readDirectoryStatIdentity(
        getWorkspaceDir(PROJECT),
      ),
      state: 'recovery-required',
      steps: [
        { phase: 'discard:target:files-only-recovery', state: 'pending' },
        { phase: 'canonical-row-removal', state: 'done' },
      ],
      capturedKeys: {
        checkoutName: 'gone-checkout',
        storageKey: 'gone-storage',
      },
      ownedPaths: [{ path: target, identity }],
    });
    const bytes = await contentsOf(file);

    await expectBothRefuse(owner, 'evidence-mismatch', worktreeId);
    expect(await contentsOf(file)).toBe(bytes);
    expect(await readDirectoryStatIdentity(target)).toBe(identity);
    await expectUntouched(owner);
  });

  it('finishes an interrupted archive whose source is gone, but never through a recorded path outside its own folder', async () => {
    const row = await createWorktree();
    await interrupt('before the checkout moves aside', () => archive(row));
    expect(await describeDiscard(row)).toMatchObject({ status: 'discardable' });
    expect(await journalOf(row)).toMatchObject({ state: 'recovery-required' });
    await loseSource();
    const described = await describeDiscard(row);

    const file = journalFileOf(row.uuid);
    const original = await readFile(file, 'utf8');
    const journal = await readDestructiveJournal(file);
    const checkout = checkoutOf(row);
    const recordCheckoutAs = (target: string): Promise<void> =>
      writeJson(file, {
        ...journal,
        ownedPaths: journal.ownedPaths.map((owned) =>
          owned.path === checkout ? { ...owned, path: target } : owned,
        ),
      });
    const saved = await savedUnderAnotherRoot();
    await recordCheckoutAs(saved(checkout));
    expect(await describeDiscard(row)).toMatchObject({
      status: 'discardable',
      confirmation: described.confirmation,
    });

    const inWorkspace = path.relative(getWorkspaceDir(PROJECT), checkout);
    const linked = path.join(path.dirname(checkout), 'checkout-link');
    const outside = path.join(root, 'outside', inWorkspace);
    const elsewhere = path.join(getWorkspaceDir('other'), inWorkspace);
    await symlink(checkout, linked, 'junction');
    await mkdir(outside, { recursive: true });
    await mkdir(elsewhere, { recursive: true });
    for (const target of [
      linked,
      outside,
      elsewhere,
      throughParent(checkout),
    ]) {
      await recordCheckoutAs(target);
      await expectBothRefuse(row, 'evidence-unreadable');
      expect(existsSync(target)).toBe(true);
    }
    await recordCheckoutAs(path.join(root, 'missing-root', inWorkspace));
    expect(await describeWorktreeDiscard(PROJECT, row.uuid)).toMatchObject({
      status: 'refused',
      refusal: { reason: 'evidence-unreadable' },
    });

    await writeFile(file, original);
    await expectDiscarded(row, ['live-checkout', checkout]);
  });

  it.each(['moved aside', 'staged', 'staged by an older version'])(
    'finishes a checkout already %s that was recorded under another spelling of the data folder',
    async (state) => {
      const row = await createWorktree();
      const checkout = checkoutOf(row);
      const saved = await savedUnderAnotherRoot();
      const aside = state === 'moved aside';
      await interrupt(
        aside
          ? 'before the checkout moves aside'
          : 'after the checkout moved aside',
        () => archive(row),
      );
      const file = journalFileOf(row.uuid);
      const journal = await readDestructiveJournal(file);
      const ownedPaths = journal.ownedPaths.map((owned) => ({
        ...owned,
        path: saved(owned.path),
      }));
      if (!aside) {
        await saveTeardownUnder(row, saved);
        if (state === 'staged by an older version')
          await editStagedCapture(
            row,
            ({ pullRequestMetadata, ...capture }) => {
              expect(pullRequestMetadata).toBeDefined();
              expect(capture.status).toBe('ready');
              return capture;
            },
          );
        await writeJson(file, { ...journal, ownedPaths });
        return expectDiscarded(row, ['git-quarantine', quarantineOf(row)]);
      }
      const location = path.join(
        path.dirname(checkout),
        `.${path.basename(checkout)}.discard-aside-live-checkout`,
      );
      await rename(checkout, location);
      await writeJson(file, {
        ...journal,
        operation: 'worktree-delete',
        steps: [{ phase: 'discard:target:live-checkout', state: 'pending' }],
        ownedPaths: ownedPaths.filter(({ path: at }) => at === saved(checkout)),
      });
      return expectDiscarded(row, ['live-checkout', location]);
    },
  );

  it('keeps the moved checkout and a copy of its files when its Git capture stopped halfway', async () => {
    const row = await createWorktree();
    await interrupt('after the checkout moved aside', () => archive(row));
    await saveTeardownUnder(row, await savedUnderAnotherRoot());
    const { dev, ino, birthtimeMs } = await fs.lstat(quarantineOf(row));
    await editStagedCapture(row, ({ version, repositories }, teardown) => ({
      version,
      status: 'capturing',
      repositories,
      teardown: { ...teardown, quarantineIdentity: { dev, ino, birthtimeMs } },
    }));

    const recovery = await archiveRecovery.readArchivedContainerRecovery(
      PROJECT,
      row.uuid,
      row,
    );
    expect(recovery).toMatchObject({ kind: 'files-only', source: 'partial' });
    expect(
      await contentsOf(
        path.join(
          containerOf(row.uuid),
          'recovery-files',
          recovery?.payloadId ?? 'none',
          'README.md',
        ),
      ),
    ).toBe('base\n');
    expect(existsSync(quarantineOf(row))).toBe(true);
  });

  it('sends an archive that refused a late file back to the archive once the file is moved out', async () => {
    const row = await createWorktree();
    failCheckoutRemovalOnce();
    await rejectionOf(archive(row));
    const late = path.join(quarantineOf(row), 'late.txt');
    atRemovalLock(() => writeFile(late, 'late edit\n'));
    await rejectionOf(archive(row));
    expect(await contentsOf(late)).toBe('late edit\n');
    const saved = path.join(root, 'saved.txt');
    await rename(late, saved);

    const { confirmation } = await describeDiscard(row);
    expect(await discard(row, confirmation)).toMatchObject({
      status: 'refused',
      reason: 'retry-available',
      description: {
        refusal: { reason: 'retry-available', retry: 'remove-worktree' },
      },
    });
    expect(existsSync(quarantineOf(row))).toBe(true);
    await archive(row);
    expect(existsSync(quarantineOf(row))).toBe(false);
    expect(await contentsOf(saved)).toBe('late edit\n');
  });

  describe('when the data folder is reached through a link', () => {
    beforeAll(() => {
      aliasDataRoot = true;
    });
    afterAll(() => {
      aliasDataRoot = false;
    });

    it('removes a checkout in place', async () => {
      const row = await createWorktree();
      await loseSource();
      await expectDiscarded(row, ['live-checkout', checkoutOf(row)]);
    });

    it('removes a checkout that was moved aside, unless its record climbs out of its folder', async () => {
      const row = await createWorktree();
      await interrupt('after the checkout moved aside', () => archive(row));
      expect(await describeDiscard(row)).toMatchObject({
        causes: including('pending-checkout-quarantine'),
      });
      for (const key of ['canonicalPath', 'quarantinePath']) {
        let recorded = '';
        const record = (change: (at: string) => string): Promise<void> =>
          editStagedCapture(row, (capture, teardown) => {
            recorded ||= String(teardown[key]);
            return {
              ...capture,
              teardown: { ...teardown, [key]: change(recorded) },
            };
          });
        await record(throughParent);
        expect(await describeDiscard(row)).toMatchObject({
          status: 'refused',
          refusal: { reason: 'evidence-mismatch' },
        });
        expect(existsSync(quarantineOf(row))).toBe(true);
        await record((at) => at);
      }
      await expectDiscarded(row, ['git-quarantine', quarantineOf(row)]);
    });
  });

  it.each(['worktree', 'kept archive'])(
    'refuses a %s when the data folder cannot be resolved, deleting nothing',
    async (kind) => {
      const row = await createWorktree();
      const kept = kind === 'kept archive';
      if (kept) await archive(row);
      effects.length = 0;
      await loseSource();
      const file = kept
        ? getArchivedContainerManifestPath(PROJECT, row.uuid)
        : path.join(checkoutOf(row), 'README.md');
      const original = await readFile(file, 'utf8');
      const inspect = (): ReturnType<typeof describeWorktreeDiscard> =>
        describeWorktreeDiscard(PROJECT, row.uuid, { retainedArchives: kept });
      expect(await inspect()).toMatchObject({ status: 'discardable' });

      const resolve = fs.realpath;
      jest
        .spyOn(fs, 'realpath')
        .mockImplementation((at, options) =>
          at === getDataDir()
            ? Promise.reject(new Error('unreadable'))
            : resolve(at, options),
        );
      expect(await inspect()).toMatchObject({
        status: 'refused',
        refusal: { reason: 'evidence-unreadable' },
        targets: [],
      });
      expect(effects).toEqual([]);
      expect(await readFile(file, 'utf8')).toBe(original);
    },
  );

  it('removes a kept archive only when asked for it and unchanged since, and nothing else', async () => {
    const row = await createWorktree();
    const separate = await createWorktree('removal/separate');
    await archive(row);
    effects.length = 0;
    await loseSource();
    expect(await describeDiscard(row)).toMatchObject({ status: 'refused' });

    const asked = { retainedArchives: true };
    const described = await describeDiscard(row, asked);
    expect(described).toMatchObject({
      status: 'discardable',
      targets: [{ kind: 'retained-archive' }],
    });
    const file = getArchivedContainerManifestPath(PROJECT, row.uuid);
    const kept = await readFields(file);
    const { uuid: id, createdAt } = separate;
    await writeJson(file, {
      ...kept,
      restoredTo: { kind: 'worktree', id, createdAt },
    });
    expect(await discard(row, described.confirmation, asked)).toMatchObject({
      status: 'refused',
      reason: 'changed',
    });
    expect(existsSync(file)).toBe(true);
    await writeJson(file, kept);
    expect(await discard(row, described.confirmation, asked)).toMatchObject({
      status: 'discarded',
      removed: ['retained-archive'],
    });
    expect(await archivedIds()).toEqual([]);
    await expectUntouched(separate);
  });

  it.each<[string, string, Fields, string]>([
    [
      'describing one through a read-only share',
      IPC_CHANNELS.worktreeDiscardDescribe,
      { projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
      READ_ONLY_SCOPE_ERROR,
    ],
    [
      'discarding one through a read-only share',
      IPC_CHANNELS.worktreeDiscard,
      { projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
      READ_ONLY_SCOPE_ERROR,
    ],
    [
      'a discard without its confirmation',
      IPC_CHANNELS.worktreeDiscard,
      { confirmation: '' },
      'A worktree discard requires its confirmation.',
    ],
    [
      'an ID that is a path',
      IPC_CHANNELS.worktreeDiscard,
      { worktreeId: '../one' },
      'worktreeId',
    ],
  ])(
    'refuses %s before touching anything',
    async (_, channel, bad, refusal) => {
      const row = await createWorktree();
      await loseSource();
      expect(
        await rejectionOf(
          invoke(channel, {
            projectId: PROJECT,
            worktreeId: row.uuid,
            confirmation: 'any',
            ...bad,
          }),
        ),
      ).toContain(refusal);
      await expectUntouched(row);
    },
  );
});

describe('deleting a project', () => {
  const retryDeletion = {
    reason: 'retry-available',
    retry: 'delete-project',
  };

  async function expectDeleted(): Promise<void> {
    await deleteProject();
    expect(existsSync(getWorkspaceDir(PROJECT))).toBe(false);
    expect(await isWorkspaceIndexed(PROJECT)).toBe(false);
  }

  it.each<
    [
      string,
      RegExp | undefined,
      ((record: string) => Promise<void> | void) | undefined,
      () => Promise<unknown>,
    ]
  >([
    [
      'goes when a person deletes it and the record is missing',
      undefined,
      undefined,
      deleteProject,
    ],
    [
      'stays when no person deletes it and the record is missing',
      /no such file.*container\.json/,
      undefined,
      (): Promise<void> =>
        deleteWorkspaceById(PROJECT, 'shared_container_fork'),
    ],
    [
      'stays when the record is damaged',
      /JSON/,
      (record): Promise<void> => writeFile(record, '{'),
      deleteProject,
    ],
    [
      'stays when the record is a link to nothing',
      /no such file.*container\.json/,
      (record): Promise<void> => symlink(`${record}.gone`, record),
      deleteProject,
    ],
    [
      'stays when nobody can look whether the record is there',
      /EACCES/,
      (record): void => {
        const { lstat } = fs;
        jest
          .spyOn(fs, 'lstat')
          .mockImplementation((entry, options) =>
            entry === record
              ? Promise.reject(
                  Object.assign(new Error('EACCES'), { code: 'EACCES' }),
                )
              : lstat(entry, options),
          );
      },
      deleteProject,
    ],
  ])(
    'with an archive that lost its record %s, with the archive and its Git references',
    async (_, refusal, replace, remove) => {
      const row = await createWorktree('removal/record');
      await writeFile(path.join(checkoutOf(row), 'unsaved.txt'), 'work\n');
      await archive(row);
      const record = getArchivedContainerManifestPath(PROJECT, row.uuid);
      await rm(record);
      await replace?.(record);
      if (!refusal) return expectDeleted();
      const folder = getArchivedContainerDir(PROJECT, row.uuid);
      const saved = async (): Promise<unknown[]> => [
        git(repo, [
          'for-each-ref',
          `refs/app/archived-containers/${PROJECT}/${row.uuid}/`,
        ]),
        (await readdir(folder, { recursive: true })).sort(),
        await filesIn(folder),
      ];
      const before = await saved();
      expect(before[0]).not.toBe('');
      await expect(remove()).rejects.toThrow(refusal);
      expect(await saved()).toEqual(before);
      expect(await isWorkspaceIndexed(PROJECT)).toBe(true);
    },
  );

  it('refuses before any teardown while a worktree is being split or two share a checkout', async () => {
    const row = await createWorktree('removal/shared');
    const separate = await createWorktree('removal/separate');
    expect(
      await rejectionOf(whileSplitting(row, () => deleteProject())),
    ).toContain(
      'Cannot delete a project while one of its worktrees is being split.',
    );
    await expectUntouched(row, separate);

    const { other, work } = await shareCheckout(row);
    expect(await rejectionOf(deleteProject())).toMatch(/uses? the same folder/);
    expect(await contentsOf(work)).toBe('other work\n');
    await expectUntouched(row, separate, other);
  });

  it('removes nothing after a failed teardown and owes no recovery, so trying again deletes it', async () => {
    const row = await createWorktree();
    failing.add('teardown');
    expect(await rejectionOf(deleteProject())).toContain(
      'Project deletion teardown failed: teardown exploded',
    );
    expect(effects).toEqual(['cancel setup', 'run teardown']);
    await expectKept(row);

    failing.clear();
    effects.length = 0;
    await expectDeleted();
    expect(effects).toEqual([
      'cancel setup',
      'run teardown',
      'drain live state',
    ]);
  });

  it('runs the other repositories’ teardowns after one fails, then stops before the project’s own', async () => {
    await addMembers({ source: false });
    const row = await createWorktree('topic', MEMBERS);
    failing.add('teardown api');
    expect(await rejectionOf(deleteMembers())).toContain(
      'Project deletion teardown failed: teardown api exploded',
    );
    expect(effects.slice(0, 2)).toEqual([
      'cancel setup',
      'run before-teardown',
    ]);
    expect(effects.slice(2).sort()).toEqual([
      'run teardown api',
      'run teardown web',
    ]);
    expect(existsSync(checkoutOf(row, MEMBERS))).toBe(true);
    expect(await rowIds(MEMBERS)).toEqual([row.uuid]);
  });

  it.each(['unchanged', 'changed', 'unreadable'])(
    'stopped right after a checkout moved aside, a discard first compares it with its snapshots: %s',
    async (snapshots) => {
      const row = await createWorktree();
      if (snapshots === 'unreadable')
        await writeFile(path.join(checkoutOf(row), 'README.md'), 'edited\n');
      await interrupt('after the checkout moved aside', () => deleteProject());
      await saveTeardownUnder(row, await savedUnderAnotherRoot());
      if (snapshots === 'changed')
        await writeFile(path.join(quarantineOf(row), 'README.md'), 'changed\n');
      if (snapshots === 'unreadable') {
        loseArchivedSnapshots();
      }
      const described = await describeDiscard(row);
      expect(described).toMatchObject({
        status: 'discardable',
        verifyAtDiscard: 'quarantine-against-snapshots',
      });
      if (snapshots === 'changed')
        return expectDiscarded(row, ['git-quarantine', quarantineOf(row)]);

      const journal = await journalOf(row);
      expect(await discard(row, described.confirmation)).toMatchObject(
        snapshots === 'unchanged'
          ? {
              status: 'refused',
              reason: 'retry-available',
              description: { refusal: retryDeletion },
            }
          : { status: 'refused', reason: 'source-unverified' },
      );
      expect(effects).toEqual([]);
      expect(await journalOf(row)).toEqual(journal);
      expect(existsSync(quarantineOf(row))).toBe(true);
      if (snapshots === 'unchanged') await expectDeleted();
    },
  );

  async function stoppedWhileRemoving(
    prepare?: (pkg: string) => Promise<void>,
  ): Promise<{
    row: WorktreeData;
    store: string;
    inQuarantine: (name: string) => string;
  }> {
    const row = await createWorktree();
    const checkout = checkoutOf(row);
    await writeFile(path.join(checkout, 'notes.txt'), 'captured work\n');
    await writeFile(
      path.join(checkout, '.gitignore'),
      'ignored.txt\nnode_modules/\n',
    );
    const store = path.join(root, 'store');
    await mkdir(path.join(store, 'moved'), { recursive: true });
    await writeFile(path.join(store, 'index.js'), 'package\n');
    await writeFile(path.join(store, 'moved', 'old.txt'), 'late edit\n');
    const pkg = path.join(checkout, 'node_modules', 'pkg');
    await mkdir(pkg, { recursive: true });
    await link(path.join(store, 'index.js'), path.join(pkg, 'index.js'));
    await writeFile(path.join(pkg, '.gitattributes'), '* text=auto\n');
    await prepare?.(pkg);
    failCheckoutRemovalOnce();
    await rejectionOf(deleteProject());
    effects.length = 0;
    const inQuarantine = (name: string): string =>
      path.join(quarantineOf(row), name);
    expect(await contentsOf(inQuarantine('notes.txt'))).toBe('captured work\n');
    return { row, store, inQuarantine };
  }

  it.each([
    ['stopped', 'recovery-required'],
    ['crashed', 'active'],
  ])(
    'that %s while removing a checkout is finished only by deleting the project again',
    async (_, state) => {
      const { row } = await stoppedWhileRemoving();
      const file = journalFileOf(row.uuid);
      await writeJson(file, { ...(await readFields(file)), state });
      expect(await describeDiscard(row)).toMatchObject({
        status: 'refused',
        refusal: retryDeletion,
      });
      expect(await archive(row, { typedRefusal: true })).toMatchObject({
        success: false,
        refusal: {
          reason: 'recovery-required',
          discard: { refusal: retryDeletion },
        },
      });
      expect(await rowIds()).toContain(row.uuid);
      await expectDeleted();
    },
  );

  it.each(['README.md', '.gitignore'])(
    'finishes a checkout it had partly removed (%s gone) and leaves files linked from elsewhere',
    async (removed) => {
      const { store, inQuarantine } = await stoppedWhileRemoving();
      await rm(inQuarantine(removed));
      expect(await contentsOf(inQuarantine('node_modules/pkg/index.js'))).toBe(
        'package\n',
      );
      await expectDeleted();
      expect(await contentsOf(path.join(store, 'index.js'))).toBe('package\n');
    },
  );

  const OLD = new Date(1_000_000_000_000);
  const linkOldPair = async (pkg: string): Promise<void> => {
    const artifact = path.join(pkg, 'artifact');
    await writeFile(artifact, 'old bytes\n');
    await utimes(artifact, OLD, OLD);
    await link(artifact, path.join(pkg, 'alias'));
  };
  const sealOldDirectory = async (pkg: string): Promise<void> => {
    const sealed = path.join(pkg, 'sealed');
    await mkdir(sealed);
    await writeFile(path.join(sealed, 'old.txt'), 'old bytes\n');
    await utimes(sealed, OLD, OLD);
    await chmod(sealed, 0o555);
  };
  const removeArtifact = (pkg: string): Promise<void> =>
    rm(path.join(pkg, 'artifact'));
  const unseal = (pkg: string): Promise<void> =>
    chmod(path.join(pkg, 'sealed'), 0o755);
  const saveAsOld = async (file: string): Promise<void> => {
    await writeFile(file, 'late edit\n');
    await utimes(file, OLD, OLD);
  };
  const saveWhileOpening = (
    opens: (opened: unknown) => boolean,
    file: string,
  ): (() => boolean) => {
    const { open } = fs;
    let saved = false;
    jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!saved && opens(args[0])) {
        saved = true;
        await writeFile(file, 'late edit\n');
      }
      return open(...args);
    });
    return () => saved;
  };
  const saveWhileHashing = (pkg: string, file: string): (() => boolean) =>
    saveWhileOpening(
      (opened) =>
        opened === path.join(pkg, 'artifact') ||
        opened === path.join(pkg, 'alias'),
      file,
    );

  it.each([
    ['removed one of two old hard links', linkOldPair, removeArtifact],
    ['made an old folder writable', sealOldDirectory, unseal],
  ])('finishes a checkout after it %s', async (_, prepare, stop) => {
    const { inQuarantine } = await stoppedWhileRemoving(prepare);
    await stop(inQuarantine('node_modules/pkg'));
    await expectDeleted();
  });

  it.each<
    [
      string,
      string,
      (pkg: string) => Promise<void>,
      (pkg: string) => Promise<void>,
    ]
  >([
    [
      'the removed one of two old hard links',
      'alias',
      linkOldPair,
      async (pkg): Promise<void> => {
        await writeFile(path.join(pkg, 'artifact'), 'late edit\n');
        await removeArtifact(pkg);
        await utimes(path.join(pkg, 'alias'), OLD, OLD);
      },
    ],
    [
      'the remaining one of two old hard links',
      'alias',
      linkOldPair,
      async (pkg): Promise<void> => {
        await removeArtifact(pkg);
        await saveAsOld(path.join(pkg, 'alias'));
      },
    ],
    [
      'a file beside a hard link while that is hashed',
      'package.json',
      linkOldPair,
      async (pkg): Promise<void> => {
        await removeArtifact(pkg);
        atRemovalLock(() => {
          saveWhileHashing(pkg, path.join(pkg, 'package.json'));
        });
      },
    ],
    [
      'a file in a folder it had made writable',
      'sealed/old.txt',
      sealOldDirectory,
      async (pkg): Promise<void> => {
        await unseal(pkg);
        await saveAsOld(path.join(pkg, 'sealed', 'old.txt'));
      },
    ],
  ])(
    'keeps a late write to %s, whatever its modification time says',
    async (_, name, prepare, save) => {
      const { inQuarantine } = await stoppedWhileRemoving(prepare);
      const pkg = inQuarantine('node_modules/pkg');
      await save(pkg);
      expect(await rejectionOf(deleteProject())).toContain(
        'An interrupted archive needs manual recovery',
      );
      expect(await contentsOf(path.join(pkg, name))).toBe('late edit\n');
    },
  );

  it('keeps a tracked file saved while its first try hashes old hard links', async () => {
    const row = await createWorktree();
    const pkg = path.join('node_modules', 'pkg');
    await writeFile(
      path.join(checkoutOf(row), '.gitignore'),
      'node_modules/\n',
    );
    await mkdir(path.join(checkoutOf(row), pkg), { recursive: true });
    await linkOldPair(path.join(checkoutOf(row), pkg));
    const file = path.join(quarantineOf(row), 'README.md');
    const saved = saveWhileHashing(path.join(quarantineOf(row), pkg), file);
    await rejectionOf(deleteProject());
    expect(saved()).toBe(true);
    expect(await contentsOf(file)).toBe('late edit\n');
    expect(await rowIds()).toContain(row.uuid);
  });

  async function membersWithOldFiles(): Promise<{
    dir: string;
    quarantine: string;
  }> {
    await addMembers({ source: false });
    const row = await createWorktree('topic', MEMBERS);
    const dir = checkoutOf(row, MEMBERS);
    for (const member of ['api', 'web']) {
      const checkout = path.join(dir, 'repos', member);
      await writeFile(path.join(checkout, '.gitignore'), 'ignored.txt\n');
      await writeFile(path.join(checkout, 'ignored.txt'), 'old\n');
    }
    await writeFile(path.join(dir, 'root-notes.txt'), 'old\n');
    return { dir, quarantine: quarantineOf(row, MEMBERS) };
  }
  async function stopMembersWhileRemoving(quarantine: string): Promise<void> {
    failCheckoutRemovalOnce();
    expect(await rejectionOf(deleteMembers())).not.toContain(
      'An interrupted archive needs manual recovery',
    );
    expect(await contentsOf(path.join(quarantine, 'root-notes.txt'))).toBe(
      'old\n',
    );
  }

  it.each([
    ['repos/api/README.md', 'the first try'],
    ['root-notes.txt', 'the first try'],
    ['root-notes.txt', 'a retry'],
  ])(
    'keeps a save to %s made while %s compares a clone beside the repositories with its copy',
    async (name, when) => {
      const { dir, quarantine } = await membersWithOldFiles();
      const clone = path.join(dir, 'repos', 'scratch');
      git(root, ['clone', '-q', path.join(root, 'api', 'app'), clone]);
      await writeFile(path.join(dir, 'zz-last.txt'), 'old\n');
      if (when === 'a retry') await stopMembersWhileRemoving(quarantine);
      const file = path.join(quarantine, name);
      const saved = saveWhileOpening(
        (opened) =>
          opened === path.join(quarantine, 'zz-last.txt') &&
          (when === 'the first try' ||
            !existsSync(path.join(quarantine, 'repos', 'web'))),
        file,
      );
      await rejectionOf(deleteMembers());
      expect(saved()).toBe(true);
      expect(await contentsOf(file)).toBe('late edit\n');
      expect(await isWorkspaceIndexed(MEMBERS)).toBe(true);

      await rm(file);
      await deleteMembers();
      expect(existsSync(quarantine)).toBe(false);
      expect(await isWorkspaceIndexed(MEMBERS)).toBe(false);
    },
  );

  it('keeps the checkouts of all repositories when one of them has a late edit', async () => {
    const { quarantine } = await membersWithOldFiles();
    await stopMembersWhileRemoving(quarantine);
    const ignoredIn = (member: string): string =>
      path.join(quarantine, 'repos', member, 'ignored.txt');
    await writeFile(ignoredIn('web'), 'late edit\n');
    await rejectionOf(deleteMembers());
    expect(await contentsOf(ignoredIn('web'))).toBe('late edit\n');
    expect(await contentsOf(ignoredIn('api'))).toBe('old\n');
  });

  it('finishes a multi-repo project despite ignored files and project root files from before it stopped', async () => {
    const { quarantine } = await membersWithOldFiles();
    await stopMembersWhileRemoving(quarantine);
    await deleteMembers();
    expect(existsSync(quarantine)).toBe(false);
    expect(await isWorkspaceIndexed(MEMBERS)).toBe(false);
  });

  it.each([
    ['README.md', 'before the retry'],
    ['new.txt', 'before the retry'],
    ['ignored.txt', 'before the retry'],
    ['moved/old.txt', 'before the retry'],
    ['notes.txt', 'as the retry starts removing'],
    ['README.md', 'after Git compared it'],
  ])(
    'keeps work written to %s in the moved checkout %s',
    async (name, when) => {
      const { row, store, inQuarantine } = await stoppedWhileRemoving();
      const file = inQuarantine(name);
      const edit = (): Promise<void> =>
        name === 'moved/old.txt'
          ? rename(path.join(store, 'moved'), path.dirname(file))
          : writeFile(file, 'late edit\n');
      if (when === 'before the retry') {
        if (name === 'new.txt') await rm(inQuarantine('README.md'));
        await edit();
      } else if (when === 'as the retry starts removing') atRemovalLock(edit);
      else
        atRemovalLock(() => {
          const { lstat } = fs;
          let saved = false;
          jest.spyOn(fs, 'lstat').mockImplementation(async (at, options) => {
            if (at === file && !saved) {
              saved = true;
              await edit();
            }
            return lstat(at, options);
          });
        });

      expect(await rejectionOf(deleteProject())).toContain(
        'An interrupted archive needs manual recovery',
      );
      expect(await contentsOf(file)).toBe('late edit\n');
      expect(await rowIds()).toContain(row.uuid);
      expect(await journalOf(row)).toMatchObject({
        state: 'recovery-required',
      });
      expect(await describeDiscard(row)).toMatchObject({
        status: 'discardable',
        verifyAtDiscard: 'quarantine-against-snapshots',
      });
    },
  );

  it.each(['confirms its discard', 'moves it out'])(
    'keeps a late ignored file until the user %s, then deletes the project',
    async (choice) => {
      const { row, inQuarantine } = await stoppedWhileRemoving();
      const late = inQuarantine('node_modules/pkg/late.js');
      await writeFile(late, 'late edit\n');
      await rejectionOf(deleteProject());
      expect(await discard(row, 'another-description')).toMatchObject({
        status: 'refused',
        reason: 'changed',
      });
      expect(await contentsOf(late)).toBe('late edit\n');

      const saved = path.join(root, 'saved.js');
      if (choice === 'moves it out') {
        await rename(late, saved);
        const { confirmation } = await describeDiscard(row);
        expect(await discard(row, confirmation)).toMatchObject({
          status: 'refused',
          reason: 'retry-available',
          description: { refusal: retryDeletion },
        });
        expect(existsSync(quarantineOf(row))).toBe(true);
      } else await expectDiscarded(row, ['git-quarantine', quarantineOf(row)]);
      await expectDeleted();
      expect(await contentsOf(saved)).toBe(
        choice === 'moves it out' ? 'late edit\n' : null,
      );
    },
  );
});

function pairedOnArrivalOnly(): void {
  let asked = false;
  jest.spyOn(bridgeWindow, 'remoteBridgeCommitGuard').mockReturnValue(() => {
    const paired = !asked;
    asked = true;
    return paired;
  });
}

describe('a removal asked for by a paired device', () => {
  const REFUSED = 'input.remote_sidebar_change_refused';
  const TEARDOWN = { typedRefusal: true, runTeardown: true };

  function whilePaired(paired: () => boolean): void {
    jest.spyOn(bridgeWindow, 'remoteBridgeCommitGuard').mockReturnValue(paired);
  }
  async function stateOf(workspaceId: string): Promise<unknown> {
    const journals = await readdir(getW5DestructiveLifecycleDir()).catch(
      (error: unknown): string[] => missingFile(error) ?? [],
    );
    return {
      indexed: await isWorkspaceIndexed(workspaceId),
      rows: await contentsOf(getWorkspaceWorktreesFilePath(workspaceId)),
      tasks: await contentsOf(getWorkspaceWorkEntriesFilePath(workspaceId)),
      files: (await readdir(getWorkspaceDir(workspaceId)))
        .filter((name) => name !== INCARNATION_MARKER)
        .sort(),
      archives: await archivedIds(workspaceId),
      recoveries: await readWorkspaceDestructiveRecoveries(workspaceId),
      journals: journals.sort(),
    };
  }

  interface Removal {
    workspaceId: string;
    remove: () => Promise<unknown>;
    left: string[];
  }
  const ofWorktree = async (
    remove: (row: WorktreeData) => () => Promise<unknown>,
    workspaceId = PROJECT,
  ): Promise<Removal> => {
    if (workspaceId === MEMBERS) await addMembers({ source: false });
    const row = await createWorktree('removal/paired', workspaceId);
    return {
      workspaceId,
      remove: remove(row),
      left: [checkoutOf(row, workspaceId)],
    };
  };
  const archiving = (): Promise<Removal> =>
    ofWorktree((row) => () => archive(row, TEARDOWN));
  const deletingCowork = async (): Promise<Removal> => {
    const tasks = await writeNotes();
    return {
      workspaceId: NOTES,
      remove: () =>
        invoke(IPC_CHANNELS.chatProjectDelete, {
          projectId: NOTES,
          chatDisposition: 'delete',
        }),
      left: [tasks],
    };
  };

  it.each<[string, string, () => Promise<Removal>]>([
    ['an archive', 'run teardown', archiving],
    ['an archive', 'drain live state', archiving],
    [
      'an archive of several repositories',
      'drain live state',
      (): Promise<Removal> =>
        ofWorktree((row) => () => archiveMembers(row, TEARDOWN), MEMBERS),
    ],
    [
      'deleting a project',
      'drain live state',
      (): Promise<Removal> => ofWorktree(() => deleteProject),
    ],
    [
      'deleting a project of several repositories',
      'run after-teardown',
      (): Promise<Removal> => ofWorktree(() => deleteMembers, MEMBERS),
    ],
    ['deleting a Cowork project', 'stop task', deletingCowork],
    [
      'finishing an interrupted archive by a discard',
      'drain live state',
      async (): Promise<Removal> => {
        const row = await createWorktree();
        await interrupt('before the checkout moves aside', () => archive(row));
        await loseSource();
        return {
          workspaceId: PROJECT,
          remove: async () => {
            const { confirmation } = await describeDiscard(row);
            const answer = await discard(row, confirmation);
            expect(answer.status).toBe('discarded');
          },
          left: [checkoutOf(row)],
        };
      },
    ],
  ])(
    '%s is refused, changing nothing, when it is unpaired at "%s", and works while it stays paired',
    async (_, lostAt, arrange) => {
      const { workspaceId, remove, left } = await arrange();
      const before = await stateOf(workspaceId);
      effects.length = 0;
      whilePaired(() => !effects.includes(lostAt));
      expect(await rejectionOf(remove())).toContain(REFUSED);
      expect(effects).toContain(lostAt);
      expect(await stateOf(workspaceId)).toEqual(before);
      expect(left.every(existsSync)).toBe(true);

      whilePaired(() => true);
      await remove();
      expect(left.some(existsSync)).toBe(false);
    },
  );

  it.each<[string, (lose: () => void) => Promise<() => Promise<unknown>>]>([
    [
      'an archive already unpaired when it starts',
      async (): Promise<() => Promise<unknown>> => {
        const row = await createWorktree();
        jest.mocked(bridgeWindow.remoteBridgeCommitGuard).mockRestore();
        Object.assign(event.sender, { id: 7 });
        jest
          .spyOn(bridgeWindow, 'listGoneRemoteBridgeIds')
          .mockReturnValue([7]);
        return () => archive(row, TEARDOWN);
      },
    ],
    [
      'an archive unpaired before its teardown',
      async (lose): Promise<() => Promise<unknown>> => {
        const row = await createWorktree();
        const prepare = browserLifecycle.prepareTaskBrowserRetirement;
        jest
          .spyOn(browserLifecycle, 'prepareTaskBrowserRetirement')
          .mockImplementation((...args) => {
            lose();
            return prepare(...args);
          });
        return () => archive(row, TEARDOWN);
      },
    ],
    [
      'deleting a Cowork project already unpaired when it starts',
      async (lose): Promise<() => Promise<unknown>> => {
        const { remove } = await deletingCowork();
        lose();
        return remove;
      },
    ],
    [
      'deleting a project without worktrees',
      (lose): Promise<() => Promise<unknown>> => {
        jest
          .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
          .mockImplementation(() => {
            lose();
            return Promise.resolve([]);
          });
        return Promise.resolve(deleteProject);
      },
    ],
    [
      'discarding a kept archive',
      async (lose): Promise<() => Promise<unknown>> => {
        const row = await createWorktree();
        await archive(row);
        await loseSource();
        const asked = { retainedArchives: true };
        const { confirmation } = await describeDiscard(row, asked);
        jest
          .spyOn(discardRoute, 'discardWorktreeThroughDaemon')
          .mockImplementation((request, execute) =>
            inspector.discardWorktree(request, () => {
              lose();
              return execute();
            }),
          );
        return () => discard(row, confirmation, asked);
      },
    ],
  ])('%s is refused before any effect', async (_, arrange) => {
    let paired = true;
    whilePaired(() => paired);
    const remove = await arrange(() => {
      paired = false;
    });
    const before = await stateOf(PROJECT);
    effects.length = 0;
    try {
      expect(await rejectionOf(remove())).toContain(REFUSED);
    } finally {
      Reflect.deleteProperty(event.sender, 'id');
    }
    expect(effects).toEqual([]);
    expect(await stateOf(PROJECT)).toEqual(before);
  });

  it('of an archive is refused when it is unpaired before the archive is touched, and finished after', async () => {
    registerArchivedContainerHandlers({
      dispatcher: runtime,
      resolveCaller: () => USER,
    });
    const refs = (): string =>
      git(repo, [
        'for-each-ref',
        '--format=%(refname) %(objectname)',
        `refs/app/archived-containers/${PROJECT}/`,
      ]);
    const row = await createWorktree();
    await archive(row);
    const deleteArchive = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.archivedContainersDelete, {
        projectId: PROJECT,
        containerId: row.uuid,
      });
    const before = { state: await stateOf(PROJECT), refs: refs() };
    expect(before.refs).not.toBe('');
    let paired = true;
    whilePaired(() => paired);
    const storage = jest.requireMock<typeof ArchiveStorage>(
      '../daemon-archive-storage-route',
    );
    const prepare = storage.prepareArchiveStorageTarget;
    const prepared = jest
      .spyOn(storage, 'prepareArchiveStorageTarget')
      .mockImplementation((manifest) => {
        paired = false;
        return prepare(manifest);
      });
    expect(await rejectionOf(deleteArchive())).toContain(REFUSED);
    expect(paired).toBe(false);
    expect({ state: await stateOf(PROJECT), refs: refs() }).toEqual(before);

    prepared.mockRestore();
    whilePaired(() => refs() !== '');
    expect(await deleteArchive()).toEqual({ deleted: true });
    expect(refs()).toBe('');
    expect(await archivedIds()).toEqual([]);
  });

  it('of a repository, or of a whole project type, is refused before the project is saved', async () => {
    const settingsOf = (workspaceId: string): Promise<Fields> =>
      readFields(getWorkspaceConfigPath(workspaceId));
    async function expectRefusedThenDone(
      workspaceId: string,
      change: () => Promise<unknown>,
    ): Promise<Fields> {
      const before = await settingsOf(workspaceId);
      const shared = await contentsOf(getCanopyJsonPath(repo));
      pairedOnArrivalOnly();
      expect(await rejectionOf(change())).toContain(REFUSED);
      expect(await settingsOf(workspaceId)).toEqual(before);
      expect(await contentsOf(getCanopyJsonPath(repo))).toBe(shared);
      whilePaired(() => true);
      await change();
      return settingsOf(workspaceId);
    }
    const convert = (targetType: string) => (): Promise<unknown> =>
      invoke(IPC_CHANNELS.workspaceConvertType, {
        workspaceId: PROJECT,
        targetType,
        claudeMdMode: 'unchanged',
      });
    for (const type of ['multi-repo', 'single-repo'])
      expect(await expectRefusedThenDone(PROJECT, convert(type))).toMatchObject(
        { type },
      );

    await addMembers({ source: false });
    const removeRepo = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.workspaceRemoveRepo, {
        workspaceId: MEMBERS,
        repoId: 'api',
      });
    expect(await expectRefusedThenDone(MEMBERS, removeRepo)).toMatchObject({
      repos: [{ id: 'web' }],
    });
  });

  it('of a Cowork project keeps every repository in it that the user did not confirm, also one found late', async () => {
    await deletingCowork();
    const home = path.join(getWorkspaceDir(NOTES), 'home');
    await mkdir(home);
    const add = (name: string): void => {
      cpSync(repo, path.join(home, name), { recursive: true });
      writeFileSync(path.join(home, name, 'draft.txt'), name);
    };
    const chatsStopped = (): boolean => effects.includes(`stop ${NOTES}`);
    async function expectRefused(
      confirmed: string[] | undefined,
      said: string,
      present: string[],
    ): Promise<void> {
      const answer = await rejectionOf(
        invoke(IPC_CHANNELS.chatProjectDelete, {
          projectId: NOTES,
          chatDisposition: 'delete',
          ...(confirmed && { confirmedRepositories: { paths: confirmed } }),
        }),
      );
      expect(answer).toContain(said);
      if (confirmed) expect(answer).not.toContain('Update the app');
      expect(await isWorkspaceIndexed(NOTES)).toBe(true);
      expect(await readWorkspaceDestructiveRecoveries(NOTES)).toEqual([]);
      for (const name of present)
        expect(await contentsOf(path.join(home, name, 'draft.txt'))).toBe(name);
    }
    add('api');
    await expectRefused(undefined, 'api', ['api']);
    expect(effects).toEqual([]);

    whilePaired(() => {
      if (effects.includes('stop task') && !existsSync(path.join(home, 'late')))
        add('late');
      return true;
    });
    await expectRefused(['api'], 'late', ['api', 'late']);
    expect(effects).toContain('stop task');

    const both = ['api', 'late'];
    effects.length = 0;
    let checks = 0;
    whilePaired(() => !chatsStopped() || ++checks < 2);
    await expectRefused(both, REFUSED, both);
    expect(checks).toBe(2);

    const unavailable = 'configuration is unavailable';
    const settings = getWorkspaceConfigPath(NOTES);
    const saved = await readFile(settings, 'utf8');
    whilePaired(() => true);
    effects.length = 0;
    await writeFile(settings, '{');
    await expectRefused(both, unavailable, both);
    expect(effects).toEqual([]);
    await writeFile(settings, saved);

    whilePaired(() => {
      if (chatsStopped()) {
        add('unseen');
        writeFileSync(settings, '{');
      }
      return true;
    });
    await expectRefused(both, unavailable, [...both, 'unseen']);
    expect(chatsStopped()).toBe(true);
    await writeFile(settings, saved);

    const locked = path.join(home, 'locked');
    await mkdir(locked);
    effects.length = 0;
    whilePaired(() => {
      if (chatsStopped()) chmodSync(locked, 0o000);
      return true;
    });
    const all = [...both, 'unseen'];
    try {
      await expectRefused(all, "couldn't be fully checked", all);
    } finally {
      chmodSync(locked, 0o755);
    }
    expect(chatsStopped()).toBe(true);
  });

  describe('that goes back to an earlier message of a chat', () => {
    const target = {
      projectId: PROJECT,
      chatId: 'chat-a',
      userMessageId: 'message-a',
    };
    const LOST = {
      name: 'ChatSendAuthorizationRevokedError',
      message: 'The paired session no longer authorizes this change.',
    };

    it('restores no checkout when it is unpaired while the current files are read', async () => {
      const row = await createWorktree();
      const tree = git(checkoutOf(row), ['rev-parse', 'HEAD^{tree}']);
      jest.spyOn(chatTabsReader, 'readChatTabsFile').mockResolvedValue({
        version: 1,
        activeTabId: target.chatId,
        tabs: [
          {
            id: target.chatId,
            title: 'Reset',
            createdAt: row.createdAt,
            messages: [
              {
                id: target.userMessageId,
                role: 'user',
                timestamp: 1,
                blocks: [{ type: 'text', text: 'Change it' }],
              },
            ],
            turnDiffs: {
              [target.userMessageId]: {
                files: [],
                totalInsertions: 0,
                totalDeletions: 0,
                capturedAt: 1,
                treeRefs: [{ startTree: tree, endTree: tree }],
              },
            },
          },
        ],
      });
      let paired = true;
      whilePaired(() => paired);
      jest
        .spyOn(gitTreeSnapshot, 'captureWorkingTreeSha')
        .mockImplementation(() => {
          paired = false;
          return Promise.resolve(tree);
        });
      const restored = jest
        .spyOn(checkoutWrites, 'routeCoreSnapshotRestore')
        .mockRejectedValue(new Error('stop after the restore'));
      const reset = { ...target, worktreeId: row.uuid };
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      expect(assertCanRemove).toBeDefined();
      await expect(
        resetChatToPoint({
          ...reset,
          ...(assertCanRemove && { assertCanRemove }),
        }),
      ).rejects.toMatchObject(LOST);
      expect(paired).toBe(false);
      expect(restored).not.toHaveBeenCalled();

      await expect(resetChatToPoint(reset)).rejects.toThrow(
        'stop after the restore',
      );
      expect(restored).toHaveBeenCalledTimes(1);
    });

    it('asks the background service for nothing when it is unpaired while the app connects', async () => {
      let paired = true;
      whilePaired(() => paired);
      const instruction = jest.fn(() => Promise.resolve({ tab: {} }));
      const options = {
        route: () => 'daemon' as const,
        session: jest.fn().mockImplementation(() => {
          paired = false;
          return Promise.resolve({ instruction });
        }),
      };
      const reset = { ...target, worktreeId: 'task' };
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      await expect(
        resetDaemonChatToPoint(reset, {
          ...options,
          ...(assertCanRemove && { assertCanRemove }),
        }),
      ).rejects.toMatchObject(LOST);
      expect(paired).toBe(false);
      expect(instruction).not.toHaveBeenCalled();

      await resetDaemonChatToPoint(reset, options);
      expect(instruction).toHaveBeenCalledTimes(1);
    });
  });

  it('is finished when the device is unpaired after the first write', async () => {
    let paired = true;
    whilePaired(() => paired);
    const row = await createWorktree();
    setArchivedContainerGitIoExecutorForTests((request, signal) => {
      if (request.type === 'prepare-teardown') paired = false;
      return runArchiveIo(request, signal ?? new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      });
    });
    expect(await archive(row, TEARDOWN)).toMatchObject({ success: true });
    expect(paired).toBe(false);
    expect(existsSync(checkoutOf(row))).toBe(false);
    expect(await archivedIds()).toEqual([row.uuid]);

    setArchivedContainerGitIoExecutorForTests();
    await createWorktree('removal/first');
    await createWorktree('removal/second');
    const drained = (): number =>
      effects.filter((effect) => effect === 'drain live state').length;
    whilePaired(() => drained() < 2);
    await deleteProject();
    expect(drained()).toBe(2);
    expect(await isWorkspaceIndexed(PROJECT)).toBe(false);
  });
});

registerPairedDeviceSmallDeletesSuite({
  caller: USER,
  runtime: () => runtime,
  invoke,
});

registerAutoDeleteDaemonChatsSuite({
  projectId: PROJECT,
  timeoutMs: 60_000,
  createWorktree,
  archiveFromApp: (row) => archive(row, { lockAfterArchive: undefined }),
  checkoutOf,
  rowIds,
  rowOf: async (row) =>
    (await readWorkspaceWorktrees(PROJECT)).find(
      ({ uuid }) => uuid === row.uuid,
    ),
  archivedIds,
});

describe('archiving and deleting a worktree', () => {
  const APP_TEARDOWN = { typedRefusal: true, runTeardown: true };
  const entryPoints: [string, (row: WorktreeData) => Promise<unknown>][] = [
    ['an archive in the app', (row) => archive(row, APP_TEARDOWN)],
    [
      'a Delete in the app',
      (row) => archive(row, { ...APP_TEARDOWN, lockAfterArchive: false }),
    ],
    ['an archive by an agent', (row) => archiveOnTheWire(row)],
    ['a delete by an agent', (row) => deleteOnTheWire(row)],
    ['Auto Delete', (row) => autoDelete(row, 'error')],
  ];

  const refusalOf = async (answer: Promise<unknown>): Promise<string> => {
    const told = await answer.catch((error: unknown) => error);
    const { message } =
      told instanceof Error ? told : fieldsOf(fieldsOf(told).refusal);
    return String(message);
  };

  it.each(entryPoints)(
    '%s is refused before any effect while the worktree is being split or another one uses its checkout',
    async (_, remove) => {
      const row = await createWorktree();
      expect(
        await rejectionOf(whileSplitting(row, () => remove(row))),
      ).toContain('reserved by an active project split');
      await expectUntouched(row);

      const { other, work } = await shareCheckout(row);
      const rows = await readWorkspaceWorktrees(PROJECT);
      expect(await refusalOf(remove(row))).toMatch(/uses? the same folder/);
      expect(await contentsOf(work)).toBe('other work\n');
      expect(await readWorkspaceWorktrees(PROJECT)).toEqual(rows);
      await expectUntouched(row, other);
    },
  );

  it('of several repositories is refused while another worktree uses its checkout', async () => {
    await addMembers({ source: false });
    const row = await createWorktree('topic', MEMBERS);
    const { work } = await shareCheckout(row, MEMBERS);
    const member = path.join(path.dirname(work), 'repos', 'api', 'new.txt');
    await writeFile(member, 'member work\n');
    const rows = await readWorkspaceWorktrees(MEMBERS);

    expect(await rejectionOf(archiveMembers(row))).toMatch(
      /uses? the same folder/,
    );
    expect(await contentsOf(work)).toBe('other work\n');
    expect(await contentsOf(member)).toBe('member work\n');
    expect(await readWorkspaceWorktrees(MEMBERS)).toEqual(rows);
    expect(effects).toEqual([]);
  });

  it('is checked for a shared checkout before the user confirms, and otherwise by the background service', async () => {
    const checked = jest
      .spyOn(removalAdmission, 'checkWorktreeRemovalAdmissionInDaemon')
      .mockResolvedValue({ status: 'admitted' });
    const separate = await createWorktree('removal/separate');
    const row = await createWorktree();
    await shareCheckout(row);
    const check = (...worktreeIds: string[]): Promise<unknown> =>
      invoke(IPC_CHANNELS.worktreeCheckRemovalAdmission, {
        workspaceId: PROJECT,
        worktreeIds,
        expectedKind: 'single-repo',
      });

    expect(await check(separate.uuid, row.uuid)).toMatchObject({
      status: 'refused',
      worktreeId: row.uuid,
      reason: 'checkout-shared',
      message: containing('uses the same folder'),
    });
    expect(checked).not.toHaveBeenCalled();
    expect(await check(separate.uuid)).toEqual({ status: 'admitted' });
  });

  it('still takes a worktree off the list once the checkout it shared is gone', async () => {
    const row = await createWorktree();
    const { other } = await shareCheckout(row);
    await rm(checkoutOf(row), { recursive: true });
    git(repo, ['worktree', 'prune']);
    await deleteOnTheWire(row);
    expect(await rowIds()).toEqual([other.uuid]);
  });

  it('keeps a worktree whose checkout is named like the old storage key of the archived one', async () => {
    const row = await createWorktree();
    const other = await createWorktree('removal/other');
    const data = getWorktreeDataDir(PROJECT, row.uuid);
    await mkdir(data, { recursive: true });
    await relistWorktree(row.uuid, { storageKey: other.displayName });
    const legacy = getWorktreeDataDir(PROJECT, row.uuid);
    expect(path.basename(legacy)).toBe(other.displayName);
    await rename(data, legacy);

    await archive(row);
    expect(existsSync(checkoutOf(row))).toBe(false);
    expect(await rowIds()).toEqual([other.uuid]);
    await expectKept(other);
  });

  it('is refused for a worktree since replaced by a new one, or with a malformed teardown choice, running no teardown', async () => {
    const row = await createWorktree();
    const expectedCreatedAt = '2000-01-01T00:00:00.000Z';
    expect(
      await archive(row, { ...APP_TEARDOWN, expectedCreatedAt }),
    ).toMatchObject({ success: false, refusal: { reason: 'not-found' } });
    expect(
      await rejectionOf(archive(row, { ...APP_TEARDOWN, runTeardown: 'yes' })),
    ).toContain('Invalid runTeardown');
    await expectUntouched(row);
  });

  it('is refused before its teardown while its source repository is missing', async () => {
    const row = await createWorktree();
    const away = path.join(root, 'away');
    await rename(repo, away);
    expect(await archive(row, APP_TEARDOWN)).toMatchObject({
      success: false,
      refusal: {
        reason: 'source-unavailable',
        discard: { status: 'discardable', causes: ['source-gone'] },
      },
    });
    await expectUntouched(row);
    await rename(away, repo);
    expect(await archive(row, APP_TEARDOWN)).toMatchObject({ success: true });
  });

  it('can be tried again at once after its teardown failed', async () => {
    const row = await createWorktree();
    failing.add('teardown');
    await rejectionOf(archive(row, APP_TEARDOWN));
    await expectKept(row);
    failing.clear();
    expect(await archive(row, APP_TEARDOWN)).toMatchObject({ success: true });
    expect(existsSync(checkoutOf(row))).toBe(false);
    expect(await archivedIds()).toEqual([row.uuid]);
  });

  it('by an agent is refused when the worktree changed since it was read, but may be repeated once done', async () => {
    const row = await createWorktree();
    const read = await readForWire(row);
    await expect(
      archiveOnTheWire(row, PROJECT, {
        ...read,
        expectedRevision: read.expectedRevision + 1,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
    await expectUntouched(row);

    await archiveOnTheWire(row, PROJECT, read);
    effects.length = 0;
    await expect(archiveOnTheWire(row, PROJECT, read)).resolves.toBeDefined();
    expect(effects).toEqual([]);
    expect(await archivedIds()).toEqual([row.uuid]);
  });

  it.each([
    ['archived', archiveOnTheWire],
    ['deleted', deleteOnTheWire],
  ])(
    'by an agent leaves a worktree not %s while its list was changed outside the commit log or never logged',
    async (verb, remove) => {
      const row = await createWorktree();
      const refusal = `This worktree's revision can't be verified yet, so it wasn't ${verb}.`;
      const list = getWorkspaceWorktreesFilePath(PROJECT);
      await writeFile(list, `${await readFile(list, 'utf8')}\n`);
      expect(await rejectionOf(remove(row))).toContain(refusal);

      await closeW5Store();
      for (const suffix of ['', '-wal', '-shm'])
        await rm(path.join(getDataDir(), 'w5', `commit-log.sqlite${suffix}`), {
          force: true,
        });
      closeW5Store = await installRoutedW5GoldenStore();
      expect(await rejectionOf(remove(row))).toContain(refusal);
      await expectUntouched(row);
    },
  );

  it('stores one archive when the background service’s answer to storing it is lost', async () => {
    const row = await createWorktree('removal/archived');
    const deleted = await createWorktree('removal/deleted');
    const storage = jest.requireMock<typeof ArchiveStorage>(
      '../daemon-archive-storage-route',
    );
    const publish = storage.publishArchiveInDaemon;
    const published = jest
      .spyOn(storage, 'publishArchiveInDaemon')
      .mockImplementationOnce(async (request) => {
        await publish(request);
        throw new Error('Lost reply after archive publication');
      });
    await archive(row);
    await deleteOnTheWire(deleted);
    expect(published.mock.calls.map(([{ operation }]) => operation)).toEqual([
      'core.worktree.archive',
      'core.worktree.delete',
    ]);
    expect((await archivedIds()).sort()).toEqual(
      [row.uuid, deleted.uuid].sort(),
    );
  });

  it('that moved its checkout aside but could not remove it is resumed, not discarded, also once its name is taken', async () => {
    const row = await createWorktree();
    const other = await createWorktree('removal/other');
    failCheckoutRemovalOnce();
    await rejectionOf(archive(row));
    effects.length = 0;
    const journal = await journalOf(row);
    expect(journal).toMatchObject({ state: 'recovery-required' });
    expect(await describeDiscard(row)).toMatchObject({
      refusal: { reason: 'retry-available', retry: 'remove-worktree' },
    });
    await expectBothRefuse(row, 'retry-available');
    expect(await journalOf(row)).toEqual(journal);
    expect(existsSync(quarantineOf(row))).toBe(true);

    await relistWorktree(other.uuid, { displayName: row.displayName });
    const read = await readForWire(row);
    await archiveOnTheWire(row, PROJECT, {
      ...read,
      expectedRevision: read.expectedRevision + 1,
    });
    expect(existsSync(quarantineOf(row))).toBe(false);
    expect(await rowIds()).toEqual([other.uuid]);
    expect(await archivedIds()).toEqual([row.uuid]);
  });

  it('owes a cleanup, without a warning, when the browser profile times out after the archive is stored', async () => {
    const row = await createWorktree();
    jest
      .spyOn(browserLifecycle, 'prepareTaskBrowserRetirement')
      .mockRejectedValue(new Error('profile metadata unavailable'));
    jest
      .spyOn(browserLifecycle, 'retireRemovedBrowserTask')
      .mockRejectedValue(new BrowserRetirementTimeoutError());
    const { success, warnings } = fieldsOf(await archive(row));
    expect(success).toBe(true);
    const shown = Array.isArray(warnings) ? warnings.map(String) : [];
    expect(shown).not.toContain(
      'Browser data for this worktree will be cleared the next time the app starts.',
    );
    expect(shown.filter(warningRequiresDestructiveCleanup)).toEqual([]);
    expect(await archivedIds()).toEqual([row.uuid]);
    expect(await journalOf(row)).toMatchObject({
      state: 'completed',
      cleanupRequired: true,
    });
  });

  it('leaves a browser profile that the next start clears once the worktree is off the list', async () => {
    const row = await createWorktree();
    const start = async (): Promise<BrowserProfileService> => {
      const service = new BrowserProfileService(
        getDataDir(),
        path.join(root, 'sessions'),
      );
      await service.ensureReady();
      await service.purgeRetired();
      return service;
    };
    const lifecycle = async (): Promise<string | undefined> => {
      const { repository } = await start();
      const task = await repository.getTask({
        kind: 'worktree',
        projectId: PROJECT,
        worktreeId: row.uuid,
      });
      return task?.lifecycle;
    };
    await (await start()).resolve(PROJECT, row.uuid);
    expect(await lifecycle()).toBe('active');
    await writeJson(getWorkspaceWorktreesFilePath(PROJECT), {
      version: 2,
      worktrees: [],
    });
    expect(await lifecycle()).toBe('retired');
  });

  it('refuses to purge the items of an unsafe worktree ID', async () => {
    const kept = path.join(getWorkspaceDir(PROJECT), 'worktree-data', 'a.json');
    await writeJson(kept, {});
    await expect(
      getWorktreeItemStore().purge({
        scope: 'worktree',
        workspaceId: PROJECT,
        worktreeId: '..',
      }),
    ).rejects.toThrow();
    expect(existsSync(kept)).toBe(true);
  });
});

describe('what a removal does, answers and leaves', () => {
  const usageRecords = (): string =>
    getAgentObservabilityAuditDayFilePath('2026-01-01');

  async function outcomeOf(
    removal: () => Promise<unknown>,
    rows: WorktreeData[],
    repos: Record<string, string>,
    arrange?: () => Promise<void> | void,
  ): Promise<{
    answer: unknown;
    rejected: boolean;
    ran: string;
    told: string;
    left: string[];
    stoppedAt?: string;
  }> {
    const workspaceId = 'app' in repos ? PROJECT : MEMBERS;
    await mkdir(path.dirname(usageRecords()), { recursive: true });
    await writeFile(
      usageRecords(),
      rows
        .map(
          ({ uuid }) =>
            `${JSON.stringify({ id: `audit-${uuid}`, eventType: 'worktree_chat', startedAt: '2026-01-01T00:00:00.000Z', projectId: workspaceId, worktreeId: uuid })}\n`,
        )
        .join(''),
    );
    await arrange?.();
    effects.length = 0;
    const told: string[] = [];
    jest
      .spyOn(windowSend, 'sendToAllWindows')
      .mockImplementation((channel: string) => {
        told.push(channel);
      });
    const [result] = await Promise.allSettled([removal()]);
    const rejected = result.status === 'rejected';
    const answer: unknown = rejected
      ? result.reason instanceof Error
        ? result.reason.message
        : result.reason
      : result.value;
    await settleDetachedWork();

    const left: string[] = [];
    for (const row of rows) {
      const dir = checkoutOf(row, workspaceId);
      const members = Object.keys(repos).filter((id) =>
        existsSync(path.join(dir, 'repos', id)),
      );
      const branches = Object.keys(repos).filter((id) =>
        hasBranch(repos[id], row.branchName),
      );
      const parts: [string, boolean][] = [
        [['checkout', ...members].join(' '), existsSync(dir)],
        ['row', (await rowIds(workspaceId)).includes(row.uuid)],
        ['archive', (await archivedIds(workspaceId)).includes(row.uuid)],
        [['branch', ...branches].join(' '), branches.length > 0],
        ['journal', (await journalOf(row, workspaceId)) !== undefined],
        [
          'usage',
          ((await contentsOf(usageRecords())) ?? '').includes(row.uuid),
        ],
      ];
      left.push(
        parts
          .filter(([, kept]) => kept)
          .map(([name]) => name)
          .join(', '),
      );
    }
    const steps = (await journalOf(rows[0], workspaceId))?.steps ?? [];
    const stoppedAt = steps.find(({ state }) => state !== 'done')?.phase;
    if (
      stoppedAt === 'live-state-teardown' ||
      stoppedAt === 'git-worktree-removal'
    ) {
      const prefix = PHASES.split(' ').slice(1);
      expect(steps.map(({ phase, state }) => [phase, state])).toEqual(
        prefix
          .slice(0, prefix.indexOf(stoppedAt) + 1)
          .map((phase): string[] => [
            phase,
            phase === stoppedAt ? 'pending' : 'done',
          ]),
      );
    }
    const channel = IPC_CHANNELS.archivedContainersChanged;
    const published = told.indexOf(channel);
    if (published >= 0) {
      const deadline = Date.now() + 5_000;
      while (
        told.filter((name) => name === channel).length < rows.length * 2 &&
        Date.now() < deadline
      )
        await new Promise((resolve) => setTimeout(resolve, 10));
      const later = told.splice(published + 1);
      told.push(
        ...later.filter((name) => name === channel),
        ...later.filter((name) => name !== channel),
      );
    }
    return {
      answer,
      rejected,
      ran: effects
        .join(', ')
        .replaceAll(
          'run teardown web, run teardown api',
          'run teardown api, run teardown web',
        ),
      told: [...told].join(', '),
      left,
      ...(stoppedAt ? { stoppedAt } : {}),
    };
  }

  const ARCHIVED = { status: 'archived', success: true, warnings: [] };
  const ROLLED_BACK = { success: true, warnings: [] };
  const FILES_ONLY =
    'Recovered remaining files without Git history or staging. Branches were preserved.';
  const DRAIN = 'drain live state';
  const APP = 'archived-containers:changed, archived-containers:changed';
  const AGENT = `${APP}, workspace:worktrees-updated`;
  const typed = { typedRefusal: true };
  const agentArchive = {
    name: 'removal/topic',
    branch: 'removal/topic',
    state: 'archived',
  };
  const agentDelete = { kind: 'core.worktree.delete', status: 'completed' };
  const BRANCH_CHANGED =
    'Cannot safely archive the worktree because its branch changed after deletion was confirmed for "removal/topic".';
  const unknownFact = { presence: 'unknown', verification: 'unknown' };
  const unknownEvidence = {
    checkout: unknownFact,
    stagedCopy: unknownFact,
    gitSnapshot: unknownFact,
    committedArchive: unknownFact,
    chats: unknownFact,
  };
  const unavailable = { eligible: false, reason: 'unavailable' };
  const notAdmitted = { eligible: false, reason: 'not-admitted' };
  const future = { eligible: false, reason: 'future-capability' };
  const stopped = (phase: string, keepWorktree: boolean): Fields => ({
    success: false,
    refusal: {
      reason: 'recovery-required',
      discard: {
        refusal: { reason: 'retry-available', retry: 'remove-worktree' },
      },
      recovery: {
        code: 'external.worktree_recovery_retryable',
        stoppingPoint: { phase, state: 'pending' },
        retained: {
          ...unknownEvidence,
          checkout: keepWorktree
            ? { presence: 'present', verification: 'verified' }
            : { presence: 'present', verification: 'unverified' },
        },
        diagnosis: {
          copies: 1,
          slot: 'same-operation',
          rawState: 'recovery-required',
          verdict: keepWorktree ? 'keep-worktree' : 'retry',
          check: keepWorktree
            ? 'pre-quarantine-listed-live'
            : 'existing-retry-admission',
        },
        actions: {
          retry: { eligible: true },
          discard: notAdmitted,
          finishArchive: notAdmitted,
          keepWorktree: keepWorktree ? { eligible: true } : future,
          setAside: { eligible: true },
        },
      },
    },
  });
  const needsAttention = {
    status: 'attention',
    recovery: {
      code: 'external.worktree_recovery_required',
      intent: 'delete',
      stoppingPoint: { phase: 'teardown-script', state: 'pending' },
      check: 'unknown',
      retained: unknownEvidence,
      actions: {
        retry: unavailable,
        finishArchive: unavailable,
        discard: unavailable,
        keepWorktree: future,
      },
    },
  };
  const failTeardown = (name: string) => (): void => {
    failing.add(name);
  };
  const refuseSnapshot = async (checkout: string): Promise<void> => {
    await writeFile(path.join(checkout, 'pending.txt'), 'new\n');
    git(checkout, ['add', '-N', 'pending.txt']);
  };

  interface Case {
    remove: (row: WorktreeData, dir: string) => Promise<unknown>;
    arrange?: (
      dir: string,
      repos: Record<string, string>,
    ) => Promise<void> | void;
    answer: Fields | string;
    ran?: string;
    told?: string;
    left: string;
    stoppedAt?: string;
  }

  function expectOutcome(
    actual: Awaited<ReturnType<typeof outcomeOf>>,
    { answer, ran = '', told = '', left, stoppedAt }: Case,
  ): void {
    if (typeof answer === 'string') expect(actual.answer).toContain(answer);
    else expect(actual.answer).toMatchObject(answer);
    expect(actual).toEqual({
      answer: actual.answer,
      rejected: typeof answer === 'string',
      ran,
      told,
      left: [left],
      ...(stoppedAt ? { stoppedAt } : {}),
    });
  }

  const KEPT = 'checkout, row, branch app, usage';
  const TEARDOWN = 'cancel setup, run teardown';
  const service = (
    row: WorktreeData,
    options: Partial<Parameters<typeof archiveSingleRepoWorktree>[0]>,
  ): Promise<unknown> =>
    archiveSingleRepoWorktree({
      workspaceId: PROJECT,
      worktreeId: row.uuid,
      expectedCreatedAt: row.createdAt,
      ...options,
    });
  const switchesBranchMeanwhile = (
    dir: string,
  ): Pick<
    Parameters<typeof archiveSingleRepoWorktree>[0],
    'observabilityMode' | 'liveServices'
  > => ({
    observabilityMode: 'live-service',
    liveServices: {
      cleanupLiveState: (): Promise<void> => {
        git(dir, ['checkout', '-q', '-b', 'removal/switched']);
        return Promise.resolve();
      },
    },
  });

  it.each<[string, Case]>([
    [
      'an archive with its teardown',
      {
        remove: (row): Promise<unknown> =>
          archive(row, { ...typed, runTeardown: true }),
        answer: ARCHIVED,
        ran: `${TEARDOWN}, ${DRAIN}`,
        told: APP,
        left: 'archive, journal, usage',
      },
    ],
    [
      'a Delete that keeps the branch',
      {
        remove: (row): Promise<unknown> =>
          archive(row, { lockAfterArchive: false, deleteBranch: false }),
        answer: ARCHIVED,
        ran: DRAIN,
        told: APP,
        left: 'archive, branch app, journal, usage',
      },
    ],
    [
      'a Delete with its branch and its teardown',
      {
        remove: (row): Promise<unknown> =>
          archive(row, {
            lockAfterArchive: false,
            deleteBranch: true,
            runTeardown: true,
          }),
        answer: ARCHIVED,
        ran: `${TEARDOWN}, ${DRAIN}`,
        told: APP,
        left: 'archive, journal, usage',
      },
    ],
    [
      'an archive by an agent',
      {
        remove: (row): Promise<unknown> => archiveOnTheWire(row),
        answer: agentArchive,
        ran: DRAIN,
        told: AGENT,
        left: 'archive, journal, usage',
      },
    ],
    [
      'a delete by an agent',
      {
        remove: (row): Promise<unknown> => deleteOnTheWire(row),
        answer: agentDelete,
        ran: DRAIN,
        told: AGENT,
        left: 'archive, journal, usage',
      },
    ],
    [
      'a delete by an agent after the checkout is gone',
      {
        remove: (row): Promise<unknown> => deleteOnTheWire(row),
        arrange: async (dir): Promise<void> => {
          await rm(dir, { recursive: true });
          git(repo, ['worktree', 'prune']);
        },
        answer: agentDelete,
        ran: DRAIN,
        told: AGENT,
        left: 'archive, branch app, journal, usage',
      },
    ],
    [
      'Auto Delete that tolerates a failed teardown',
      {
        remove: (row): Promise<autoArchive.WorkspaceTargetRemovalOutcome> =>
          autoDelete(row, 'force'),
        arrange: failTeardown('teardown'),
        answer: {
          status: 'success',
          warnings: ['Auto Delete teardown failed: teardown exploded'],
        },
        ran: `${TEARDOWN}, ${DRAIN}`,
        told: APP,
        left: 'archive, branch app, journal, usage',
      },
    ],
    [
      'Auto Delete that does not tolerate a failed teardown',
      {
        remove: (row): Promise<autoArchive.WorkspaceTargetRemovalOutcome> =>
          autoDelete(row, 'error'),
        arrange: failTeardown('teardown'),
        answer: needsAttention,
        ran: TEARDOWN,
        left: KEPT,
      },
    ],
    [
      'Auto Delete of a worktree used since it was chosen',
      {
        remove: async (
          row,
        ): Promise<autoArchive.WorkspaceTargetRemovalOutcome> => {
          await recordWorktreeActivity({
            source: 'activity_watermark',
            workspaceId: PROJECT,
            worktreeId: row.uuid,
            touchedAt: new Date(Date.now() + 60_000).toISOString(),
          });
          return autoDelete(row, 'error', PROJECT, () => Promise.resolve({}));
        },
        answer: 'Auto Delete eligibility changed before deletion',
        left: KEPT,
      },
    ],
    [
      'an archive whose teardown fails',
      {
        remove: (row): Promise<unknown> =>
          archive(row, { ...typed, runTeardown: true }),
        arrange: failTeardown('teardown'),
        answer: 'Archive teardown failed: teardown exploded',
        ran: TEARDOWN,
        left: KEPT,
      },
    ],
    [
      'an archive that cannot stop what is running',
      {
        remove: (row): Promise<unknown> => archive(row, typed),
        arrange: (): void => {
          const error = new Error('drain exploded');
          jest
            .spyOn(liveCleanup, 'cleanupLiveWorktreeState')
            .mockRejectedValueOnce(error);
          jest
            .spyOn(liveCleanup.electronLiveResourcePort, 'drainWorktree')
            .mockRejectedValueOnce(error);
        },
        answer: stopped('live-state-teardown', true),
        left: 'checkout, row, branch app, journal, usage',
        stoppedAt: 'live-state-teardown',
      },
    ],
    [
      'an archive that cannot remove the checkout',
      {
        remove: (row): Promise<unknown> => archive(row, typed),
        arrange: failCheckoutRemovalOnce,
        answer: stopped('git-worktree-removal', false),
        ran: DRAIN,
        left: 'row, branch app, journal, usage',
        stoppedAt: 'git-worktree-removal',
      },
    ],
    [
      'an archive whose files Git cannot snapshot',
      {
        remove: (row): Promise<unknown> => archive(row, typed),
        arrange: refuseSnapshot,
        answer: { ...ARCHIVED, warnings: [FILES_ONLY] },
        ran: DRAIN,
        told: APP,
        left: 'archive, branch app, journal, usage',
        stoppedAt: 'git-capture',
      },
    ],
    [
      'an archive whose branch is switched while it runs',
      {
        remove: (row, dir): Promise<unknown> =>
          service(row, {
            expectedBranchName: row.branchName,
            retainAsArchivedContainer: true,
            ...switchesBranchMeanwhile(dir),
          }),
        answer: BRANCH_CHANGED,
        left: 'checkout, row, branch app, journal, usage',
      },
    ],
    [
      'a removal without an archive whose branch is switched while it runs',
      {
        remove: (row, dir): Promise<unknown> =>
          service(row, {
            expectedBranchName: row.branchName,
            retainAsArchivedContainer: false,
            ...switchesBranchMeanwhile(dir),
          }),
        answer: BRANCH_CHANGED,
        left: 'checkout, row, branch app, journal, usage',
      },
    ],
    [
      'undoing a failed creation',
      {
        remove: (row): Promise<unknown> =>
          service(row, {
            archiveTrigger: 'internal-rollback',
            retainAsArchivedContainer: false,
          }),
        answer: ROLLED_BACK,
        left: 'journal',
      },
    ],
    [
      'undoing an import with its branch',
      {
        remove: (row): Promise<unknown> =>
          service(row, {
            archiveTrigger: 'import',
            retainAsArchivedContainer: false,
            deleteBranch: true,
          }),
        answer: ROLLED_BACK,
        left: 'journal',
      },
    ],
  ])('%s', async (_, row) => {
    const worktree = await createWorktree();
    const dir = checkoutOf(worktree);
    const repos = { app: repo };
    expectOutcome(
      await outcomeOf(
        () => row.remove(worktree, dir),
        [worktree],
        repos,
        () => row.arrange?.(dir, repos),
      ),
      row,
    );
  });

  const PHASES =
    'teardown-script live-state-teardown retained-payload-capture git-capture provider-capture checkout-quarantine git-worktree-removal quarantine-directory-removal branch-deletion pipeline-cleanup turn-diff-cleanup retained-manifest-commit browser-retirement git-capture-completion sidecar-cleanup compatibility-symlinks canonical-row-removal deferred-browser-retirement watcher-commit temporary-workspace-cleanup';
  const SIDECARS =
    'chat state, chat search index, worktree summary, entry cost, attachments, workflow assistant scopes, browser tab state, legacy review chats, tracked plans, detected plans, script run logs, split map, hook run logs, chat plugin state, agent observability records, worktree metadata';

  it.each([
    ['one repository', PROJECT],
    ['several repositories', MEMBERS],
  ])(
    'an archive of %s records its steps in order, its teardown under the operation’s own ID',
    async (_, workspaceId) => {
      if (workspaceId === MEMBERS) await addMembers();
      const row = await createWorktree('removal/topic', workspaceId);
      const teardowns = jest.spyOn(electronTeardownPort, 'runTeardown');
      await (workspaceId === MEMBERS ? archiveMembers : archive)(row, {
        runTeardown: true,
      });
      await settleDetachedWork();

      const journal = await journalOf(row, workspaceId);
      expect(journal?.steps.map(({ state }) => state)).toEqual(
        Array.from(
          { length: journal?.steps.length ?? 0 },
          (): string => 'done',
        ),
      );
      const steps = (journal?.steps ?? []).filter(
        ({ phase }) => !phase.startsWith('sidecar:'),
      );
      const perCheckout = workspaceId === MEMBERS ? 3 : 1;
      expect(steps.map(({ phase }) => phase)).toEqual(
        PHASES.split(' ').flatMap((phase) =>
          ['git-worktree-removal', 'turn-diff-cleanup'].includes(phase)
            ? Array.from({ length: perCheckout }, () => phase)
            : [phase],
        ),
      );
      expect(
        (journal?.steps ?? [])
          .flatMap(({ phase }) => /^sidecar:(.*)$/.exec(phase)?.[1] ?? [])
          .join(', '),
      ).toBe(SIDECARS);
      const executionId = `${journal?.operationId}:teardown-script`;
      expect(steps[0]).toMatchObject({ executionId });
      expect(
        teardowns.mock.calls.map(([request]) => request.executionId),
      ).toEqual([executionId]);
    },
  );

  describe('in a project of several repositories', () => {
    const removed: string[] = [];

    function recordRemovals(rows: WorktreeData[]): void {
      removed.length = 0;
      const names = new Map<string, string>();
      for (const [index, row] of rows.entries()) {
        const dir = checkoutOf(row, MEMBERS);
        const nth = index === 0 ? '' : '2nd ';
        names.set(dir, `${nth}root`);
        names.set(quarantineOf(row, MEMBERS), `${nth}quarantine`);
        for (const member of ['api', 'api-alias', 'web', 'old'])
          names.set(path.join(dir, 'repos', member), `${nth}${member}`);
      }
      const record = (target: string): void => {
        const name = names.get(target);
        if (name) removed.push(name);
      };
      jest
        .spyOn(engine, 'executeArchiveIoRequest')
        .mockImplementation((request, signal, hooks) => {
          if (request.type === 'remove-worktree')
            record(
              request.input.preMoveWorktreePath ?? request.input.worktreePath,
            );
          else if (request.type === 'remove-directory')
            record(request.input.path);
          return runArchiveIo(request, signal, hooks);
        });
      const lock = gitModule.withWorktreeRemovalLock;
      jest
        .spyOn(gitModule, 'withWorktreeRemovalLock')
        .mockImplementation((repoPath, operation) =>
          lock(repoPath, (remove) =>
            operation((target) => {
              record(target);
              return remove(target);
            }),
          ),
        );
      const removeTree = removeTreeModule.removeTreeWithoutAsar;
      jest
        .spyOn(removeTreeModule, 'removeTreeWithoutAsar')
        .mockImplementation((target, options) => {
          record(target);
          return removeTree(target, options);
        });
    }

    const members = (
      row: WorktreeData,
      options: Partial<Parameters<typeof archiveMultiRepoWorktree>[0]>,
    ): Promise<unknown> =>
      archiveMultiRepoWorktree({
        workspaceId: MEMBERS,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        ...options,
      });
    const undo = (
      row: WorktreeData,
      options: { deleteBranch?: boolean } = {},
    ): Promise<unknown> =>
      members(row, {
        archiveTrigger: 'internal-rollback',
        sourceAdmission: 'required',
        retainAsArchivedContainer: false,
        ...options,
      });
    const MEMBER_TEARDOWNS =
      'cancel setup, run before-teardown, run teardown api, run teardown web';
    const ALL_KEPT = 'checkout api web, row, branch api web root, usage';
    const ALL = 'api, web, root, quarantine';
    const pruneAll = (repos: Record<string, string>): void => {
      for (const repoPath of Object.values(repos))
        git(repoPath, ['worktree', 'prune']);
    };

    it.each<
      [
        string,
        Case & {
          project?: Parameters<typeof addMembers>[0];
          only?: string[];
          removed?: string;
        },
      ]
    >([
      [
        'an archive with every teardown',
        {
          remove: (row): Promise<unknown> =>
            archiveMembers(row, { ...typed, runTeardown: true }),
          answer: ARCHIVED,
          ran: `${MEMBER_TEARDOWNS}, run after-teardown, ${DRAIN}`,
          told: APP,
          left: 'archive, journal, usage',
          removed: ALL,
        },
      ],
      [
        'a Delete that keeps the branches',
        {
          remove: (row): Promise<unknown> =>
            archiveMembers(row, {
              lockAfterArchive: false,
              deleteBranch: false,
            }),
          answer: ARCHIVED,
          ran: DRAIN,
          told: APP,
          left: 'archive, branch api web root, journal, usage',
          removed: ALL,
        },
      ],
      [
        'a Delete with its branches',
        {
          remove: (row): Promise<unknown> =>
            archiveMembers(row, {
              lockAfterArchive: false,
              deleteBranch: true,
            }),
          answer: ARCHIVED,
          ran: DRAIN,
          told: APP,
          left: 'archive, journal, usage',
          removed: ALL,
        },
      ],
      [
        'a Delete with its branches after the worktree is gone',
        {
          remove: (row): Promise<unknown> =>
            archiveMembers(row, {
              lockAfterArchive: false,
              deleteBranch: true,
              deleteWithoutRetentionIfMissing: true,
            }),
          arrange: async (dir, repos): Promise<void> => {
            await rm(dir, { recursive: true });
            pruneAll(repos);
          },
          answer: {
            ...ARCHIVED,
            warnings: [
              'Its chats, plans and attachments are archived. Its files were missing. Branches were preserved.',
            ],
          },
          ran: DRAIN,
          told: APP,
          left: 'archive, branch api web root, journal, usage',
          removed: 'quarantine',
        },
      ],
      [
        'an archive by an agent',
        {
          remove: (row): Promise<unknown> => archiveOnTheWire(row, MEMBERS),
          answer: agentArchive,
          ran: DRAIN,
          told: AGENT,
          left: 'archive, journal, usage',
          removed: ALL,
        },
      ],
      [
        'a delete by an agent',
        {
          remove: (row): Promise<unknown> => deleteOnTheWire(row, MEMBERS),
          answer: agentDelete,
          ran: DRAIN,
          told: AGENT,
          left: 'archive, journal, usage',
          removed: ALL,
        },
      ],
      [
        'Auto Delete that tolerates a failed repository teardown',
        {
          remove: (row): Promise<autoArchive.WorkspaceTargetRemovalOutcome> =>
            autoDelete(row, 'force', MEMBERS),
          arrange: failTeardown('teardown api'),
          answer: {
            status: 'success',
            warnings: [
              'AutoArchiveTeardownFailedError: Auto Delete teardown failed: teardown api exploded',
            ],
          },
          ran: `${MEMBER_TEARDOWNS}, ${DRAIN}`,
          told: APP,
          left: 'archive, branch api web root, journal, usage',
          removed: ALL,
        },
      ],
      [
        'Auto Delete that does not tolerate a failed repository teardown',
        {
          remove: (row): Promise<autoArchive.WorkspaceTargetRemovalOutcome> =>
            autoDelete(row, 'error', MEMBERS),
          arrange: failTeardown('teardown api'),
          answer: needsAttention,
          ran: MEMBER_TEARDOWNS,
          left: ALL_KEPT,
        },
      ],
      [
        'an archive with a failed repository teardown',
        {
          remove: (row): Promise<unknown> =>
            archiveMembers(row, { ...typed, runTeardown: true }),
          arrange: failTeardown('teardown api'),
          answer: 'Archive teardown failed: teardown api exploded',
          ran: MEMBER_TEARDOWNS,
          left: ALL_KEPT,
        },
      ],
      [
        'an archive whose project branch is switched while it runs',
        {
          remove: (row, dir): Promise<unknown> =>
            members(row, {
              expectedBranchName: row.branchName,
              retainAsArchivedContainer: true,
              ...switchesBranchMeanwhile(dir),
            }),
          answer:
            'Cannot safely archive the worktree because repository __workspace_root__ no longer matches confirmed branch "removal/topic".',
          left: 'checkout api web, row, branch api web root, journal, usage',
        },
      ],
      [
        'an archive with a repository whose files Git cannot snapshot',
        {
          remove: (row): Promise<unknown> => archiveMembers(row, typed),
          arrange: (dir): Promise<void> =>
            refuseSnapshot(path.join(dir, 'repos', 'api')),
          answer: { ...ARCHIVED, warnings: [FILES_ONLY] },
          ran: DRAIN,
          told: APP,
          left: 'archive, branch api web root, journal, usage',
          stoppedAt: 'git-capture',
          removed: 'quarantine',
        },
      ],
      [
        'the archive a split makes of the project files alone',
        {
          remove: (row): Promise<unknown> =>
            members(row, {
              archiveTrigger: 'split',
              observabilityMode: 'persisted-only',
              retainAsArchivedContainer: true,
              requireArchivedContainer: true,
              lockAfterArchive: true,
              captureWorkspaceRootFiles: true,
              restoreScope: 'workspace-root-only',
            }),
          answer: ROLLED_BACK,
          told: APP,
          left: 'archive, journal',
          removed: ALL,
        },
      ],
      [
        'undoing a restore, which keeps the branches',
        {
          remove: (row): Promise<unknown> =>
            members(row, {
              archiveTrigger: 'restore',
              retainAsArchivedContainer: false,
              deleteBranch: false,
            }),
          answer: ROLLED_BACK,
          left: 'branch api web root, journal',
          removed: 'api, web, root',
        },
      ],
      [
        'undoing an import with its branches',
        {
          remove: (row): Promise<unknown> =>
            members(row, {
              archiveTrigger: 'import',
              retainAsArchivedContainer: false,
              deleteBranch: true,
            }),
          answer: ROLLED_BACK,
          left: 'journal',
          removed: 'api, web, root',
        },
      ],
      [
        'undoing a creation whose repository checkout is gone, which keeps that branch',
        {
          remove: (row): Promise<unknown> => undo(row, { deleteBranch: true }),
          arrange: async (dir, repos): Promise<void> => {
            await rm(path.join(dir, 'repos', 'api'), { recursive: true });
            pruneAll(repos);
          },
          answer: ROLLED_BACK,
          left: 'branch api, journal',
          removed: 'api, web, root',
        },
      ],
      [
        'undoing a creation with one repository used twice',
        {
          project: { sharedMember: true },
          remove: (row): Promise<unknown> => undo(row),
          answer: ROLLED_BACK,
          left: 'journal',
          removed: 'api, api-alias, web, root',
        },
      ],
      [
        'undoing a creation that left an unknown folder beside its repositories',
        {
          remove: (row): Promise<unknown> => undo(row),
          arrange: async (dir): Promise<void> => {
            await mkdir(path.join(dir, 'repos', 'old'));
            await writeFile(path.join(dir, 'repos', 'old', 'left.txt'), 'x\n');
          },
          answer: ROLLED_BACK,
          left: 'journal',
          removed: 'api, web, old, root',
        },
      ],
      [
        'undoing a creation that left out a repository',
        {
          only: ['api'],
          remove: (row): Promise<unknown> => undo(row),
          answer: ROLLED_BACK,
          left: 'journal',
          removed: 'api, root',
        },
      ],
      [
        'undoing a creation in a project without its own repository',
        {
          project: { source: false },
          remove: (row): Promise<unknown> => undo(row),
          answer: ROLLED_BACK,
          left: 'journal',
          removed: 'api, web, root',
        },
      ],
    ])('%s', async (_, row) => {
      const repos = await addMembers(row.project);
      if (row.only) {
        const metadata = { idempotencyKey: 'members-create' };
        await runtime.instruction(
          'core.worktree.create',
          CoreWorktreeCreateParamsSchema.parse({
            workspaceId: MEMBERS,
            branch: 'removal/topic',
            includedRepositoryIds: row.only,
            _meta: metadata,
          }),
          { caller: WIRE, metadata },
        );
        await settleDetachedWork();
        await refreshWorkspaceRegistries();
      } else await createWorktree('removal/topic', MEMBERS);
      const [worktree] = await readWorkspaceWorktrees(MEMBERS);
      const dir = checkoutOf(worktree, MEMBERS);
      expect(existsSync(path.join(dir, 'repos', 'api', 'README.md'))).toBe(
        true,
      );
      const outcome = await outcomeOf(
        () => row.remove(worktree, dir),
        [worktree],
        repos,
        async () => {
          await row.arrange?.(dir, repos);
          recordRemovals([worktree]);
        },
      );
      expectOutcome(outcome, row);
      expect(removed.join(', ')).toBe(row.removed ?? '');
    });

    it.each([
      ['deletes the branches it recorded', false],
      ['deletes none of them once one has moved', true],
    ])(
      'an undo that stopped partway is not repeated, and without its journal %s',
      async (_, moved) => {
        const { api, web } = await addMembers({ source: false });
        const row = await createWorktree('removal/topic', MEMBERS);
        const busy = path.join(checkoutOf(row, MEMBERS), 'repos', 'web');
        let failed = false;
        const lock = gitModule.withWorktreeRemovalLock;
        jest
          .spyOn(gitModule, 'withWorktreeRemovalLock')
          .mockImplementation((repoPath, operation) =>
            lock(repoPath, (remove) =>
              operation((target) => {
                if (target !== busy || failed) return remove(target);
                failed = true;
                return Promise.reject(new Error('checkout is busy'));
              }),
            ),
          );
        expect(await rejectionOf(undo(row, { deleteBranch: true }))).toContain(
          'checkout is busy',
        );
        expect(existsSync(busy)).toBe(true);
        expect(hasBranch(api, row.branchName)).toBe(true);

        expect(String(await undo(row).catch(String))).toContain(
          'An interrupted archive needs manual recovery',
        );
        const journals = getW5DestructiveLifecycleDir();
        for (const name of await readdir(journals))
          await rm(path.join(journals, name), { recursive: true });

        if (moved) {
          const { branchName } = row;
          const late = ['commit-tree', '-m', 'late', '-p', branchName];
          const commit = git(api, [...late, `${branchName}^{tree}`]);
          git(api, ['update-ref', `refs/heads/${branchName}`, commit]);
        }
        const answer = await undo(row).catch(String);
        expect({
          answer,
          api: hasBranch(api, row.branchName),
          web: hasBranch(web, row.branchName),
        }).toEqual({
          answer: moved ? containing('cannot lock ref') : ROLLED_BACK,
          api: moved,
          web: moved,
        });
      },
    );

    it('deleting the project removes its worktrees one after another, each after its teardowns, with their archives', async () => {
      const repos = await addMembers();
      const rows = [
        await createWorktree('removal/first', MEMBERS),
        await createWorktree('removal/second', MEMBERS),
      ];
      const each = `${MEMBER_TEARDOWNS}, run after-teardown, ${DRAIN}`;
      expect(
        await outcomeOf(deleteMembers, rows, repos, () => recordRemovals(rows)),
      ).toMatchObject({
        ran: `${each}, ${each}`,
        told: `${APP}, ${APP}`,
        rejected: false,
        left: ['journal, usage', 'journal, usage'],
      });
      expect(removed.join(', ')).toBe(
        `2nd api, 2nd web, 2nd root, 2nd quarantine, ${ALL}`,
      );
    });
  });
});

describe('an archive confirmed for a branch', () => {
  const service = useServiceChats();

  it('is refused before any step when the checkout is on another branch now, and names that branch for the next confirmation', async () => {
    const row = await createWorktree('archive/asked');
    const checkout = checkoutOf(row);
    git(checkout, ['branch', '-m', 'archive/now']);
    await writeFile(path.join(checkout, 'uncommitted.txt'), 'work\n');
    const scope = { projectId: PROJECT, worktreeId: row.uuid };
    await service().repository.transact(
      scope,
      [{ type: 'tab.created', tab: chat('chat-kept') }],
      { source: 'renderer-command', mutationId: 'kept' },
    );
    const appState = async (): Promise<unknown> => [
      (await service().repository.getState(scope, { chatIds: ['chat-kept'] }))
        .tabsFile,
      (
        await readdir(getWorktreeDataDir(PROJECT, row.uuid), {
          recursive: true,
        }).catch((error: unknown): string[] => missingFile(error) ?? [])
      ).sort(),
    ];
    const before = await appState();
    jest
      .spyOn(branchCheck, 'readCheckoutBranch')
      .mockResolvedValueOnce({ kind: 'branch', name: 'archive/older' });

    for (const typedRefusal of [undefined, true])
      expect(
        fieldsOf(
          JSON.parse(
            await rejectionOf(
              archive(row, {
                expectedBranchName: 'archive/asked',
                deleteBranch: true,
                runTeardown: true,
                ...(typedRefusal ? { typedRefusal } : {}),
              }),
            ),
          ),
        ).appError,
      ).toMatchObject({
        code: 'external.worktree_branch_changed',
        kind: 'external',
        copy: {
          title: "Couldn't remove this worktree.",
          description:
            'Its branch changed after you confirmed. Check the branch, then confirm again.',
        },
      });
    await expectUntouched(row);
    expect(await appState()).toEqual(before);
    expect(await contentsOf(path.join(checkout, 'uncommitted.txt'))).toBe(
      'work\n',
    );
    expect(
      (await listWorktreeRecovery({ workspaceId: PROJECT })).entries,
    ).toEqual([]);
    expect(
      await readdir(getArchivedContainersRootDir(PROJECT)).catch(
        (error: unknown): string[] => missingFile(error) ?? [],
      ),
    ).toEqual([]);
    expect(git(checkout, ['branch', '--show-current'])).toBe('archive/now');

    const { branchName, createdAt } = await rowOf(row.uuid);
    expect({ branchName, createdAt }).toEqual({
      branchName: 'archive/now',
      createdAt: row.createdAt,
    });
    expect(
      await archive(row, {
        expectedBranchName: branchName,
        deleteBranch: false,
      }),
    ).toMatchObject({ success: true });
    expect(await rowIds()).toEqual([]);
    expect(hasBranch(repo, 'archive/now')).toBe(true);
  });
});

describe('the old review and plan chats of an archive', () => {
  useServiceChats();

  it.each<[string, (id: string, expiresAt: string) => Promise<unknown>]>([
    [
      'a person deletes it',
      (id): Promise<boolean> =>
        archivedContainers.purgeArchivedContainer(PROJECT, id, {
          operation: 'core.archive.container.delete',
        }),
    ],
    [
      'it expires',
      (_id, expiresAt): Promise<number> =>
        purgeExpiredArchivedContainersForWorkspace(
          PROJECT,
          Date.parse(expiresAt) + 1,
        ),
    ],
  ])(
    'stay with the restored worktree that has the same ID when %s',
    async (_way, purge) => {
      const row = await createWorktree('old-chats/restored');
      const scope = { projectId: PROJECT, worktreeId: row.uuid };
      const review = buildCodeReviewScopeKey(PROJECT, row.uuid);
      await registerCodeReviewTarget(review, scope);
      const plans = getPlanExploreRegistryFilePath();
      await writeJson(plans, { version: 1, targets: { 'plan-old': scope } });
      const files = [
        getWorktreeAttachmentsDir(CODE_REVIEW_CHAT_PROJECT_ID, review),
        getWorktreeAttachmentsDir(PLAN_EXPLORE_CHAT_PROJECT_ID, 'plan-old'),
      ].map((folder) => path.join(folder, 'old.txt'));
      for (const file of files) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, 'Old words');
      }
      const oldChats = async (): Promise<unknown> => ({
        reviews: await listCodeReviewTargets(),
        plans: await readFields(plans),
        words: await Promise.all(files.map(contentsOf)),
      });
      const before = await oldChats();
      expect(before).toMatchObject({ words: ['Old words', 'Old words'] });

      const recorded = jest.spyOn(ledger, 'recordLedgerRestoreIntent');
      expect(
        await archive(row, {
          lockAfterArchive: false,
          deleteWithoutRetentionIfMissing: true,
        }),
      ).toMatchObject({ success: true });
      await settleDetachedWork();
      recorded.mockResolvedValue('not_durable');
      const { restoredWorktreeId } = await restoreArchivedContainer(
        PROJECT,
        row.uuid,
      );
      await settleDetachedWork();
      const [kept] = await listArchivedContainerManifests(PROJECT);
      expect([restoredWorktreeId, kept.id, kept.restoredTo?.id]).toEqual([
        row.uuid,
        row.uuid,
        row.uuid,
      ]);

      recorded.mockResolvedValue('recorded');
      expect(Number(await purge(row.uuid, kept.expiresAt))).toBe(1);
      await settleDetachedWork();
      recorded.mockRestore();
      expect(await archivedIds()).toEqual([]);
      expect(await oldChats()).toEqual(before);
    },
  );
});

describe('chats that cannot be deleted', () => {
  const chats = useServiceChats();
  const KINDS = ['own', 'review', 'plan', 'gone'] as const;
  type Kind = (typeof KINDS)[number];
  interface Filled {
    readonly row: WorktreeData;
    readonly scopes: Readonly<Record<Kind, Scope>>;
  }
  async function whileRefused(
    scope: Scope,
    stop: (typeof WIPE_STOPS)[number],
    remove: () => Promise<unknown>,
  ): Promise<string> {
    const folder = chats().directoryOf(scope);
    const allow = refuseWipes(
      { repository: chats().repository, directoryOf: () => folder },
      stop,
      () => [scope],
    );
    try {
      return await rejectionOf(remove());
    } finally {
      allow();
      await settleDetachedWork();
    }
  }
  const CHATS_KEPT = 'Some of its chats could not be deleted';
  const said = (): Promise<string[]> => saidOnDisk(getDataDir());
  const chatsOf = (...names: string[]): string[] =>
    names.flatMap((name) => KINDS.map((kind) => `${kind}-of-${name}`)).sort();

  async function register(planId: string, owner: Scope): Promise<void> {
    const registry = getPlanExploreRegistryFilePath();
    const targets = existsSync(registry)
      ? fieldsOf((await readFields(registry)).targets)
      : {};
    await writeJson(registry, {
      version: 1,
      targets: { ...targets, [planId]: owner },
    });
  }

  async function seedChat(scope: Scope, id: string): Promise<void> {
    await mkdir(chats().directoryOf(scope), { recursive: true });
    await chats().repository.transact(
      scope,
      [{ type: 'tab.created', tab: chat(id) }],
      { source: 'renderer-command', mutationId: `seed-${id}` },
    );
  }

  async function seedAside(
    name: string,
    owner: Scope,
    planId: string,
  ): Promise<Omit<Filled['scopes'], 'own'>> {
    const review = buildCodeReviewScopeKey(owner.projectId, owner.worktreeId);
    await registerCodeReviewTarget(review, owner);
    const gone = `gone-${name}`;
    await register(planId, owner);
    await register(gone, owner);
    const scopes = {
      review: { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: review },
      plan: { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: planId },
      gone: { projectId: PLAN_EXPLORE_CHAT_PROJECT_ID, worktreeId: gone },
    };
    for (const kind of ['review', 'plan', 'gone'] as const)
      await seedChat(scopes[kind], `${kind}-of-${name}`);
    return scopes;
  }

  async function filled(name: string): Promise<Filled> {
    const row = await createWorktree(`stuck/${name}`);
    const own = { projectId: PROJECT, worktreeId: row.uuid };
    const plan = await createTrackedPlan({
      ...own,
      source: 'claude',
      content: `# ${name}`,
    });
    await seedChat(own, `own-of-${name}`);
    return { row, scopes: { own, ...(await seedAside(name, own, plan.id)) } };
  }

  const isListed = async (projectId = PROJECT): Promise<boolean> =>
    (await readAllSidebarItems()).items.some(({ id }) => id === projectId);
  const unfinishedDeletions = async (
    projectId: string,
  ): Promise<DestructiveRecoveryRecord[]> =>
    (await readWorkspaceDestructiveRecoveries(projectId)).filter(
      ({ operation, state }) =>
        operation === 'workspace-delete' && state !== 'completed',
    );

  async function removeProjectAsOffered(): Promise<void> {
    const offer = await inspector.describeProjectDeletionDiscard({
      workspaceId: PROJECT,
      retainedArchives: true,
    });
    expect(offer).toMatchObject({ status: 'refused', items: [] });
    expect(offer.interruptedDeletion).toBeUndefined();
    expect(await readInFlightWorktreeDestructiveOperations(PROJECT)).toEqual(
      [],
    );
    expect(await hasUnfinishedWorkspaceDeletion(PROJECT)).toBe(false);
    expect(
      (await reportDestructiveRecovery()).filter(
        ({ operation }) => operation === 'workspace-delete',
      ),
    ).toEqual([]);
    await deleteProject();
    await settleDetachedWork();
    expect(await isListed()).toBe(false);
  }

  const removeWithoutArchive = (row: WorktreeData): Promise<unknown> =>
    archiveSingleRepoWorktree({
      archiveTrigger: 'internal-rollback',
      workspaceId: PROJECT,
      worktreeId: row.uuid,
      retainAsArchivedContainer: false,
    });

  async function startAgain(...kept: Scope[]): Promise<void> {
    await chats.restart();
    await reconcileGitPendingWorktrees();
    await settleDetachedWork();
    const pending = await pendingWorktreeDataPurges();
    for (const { projectId, worktreeId } of kept)
      expect(
        pending.filter(
          (purge) =>
            purge.projectId === projectId && purge.worktreeId === worktreeId,
        ),
      ).toEqual([]);
  }

  it.each([
    ['an old code review chat', 'at the start', 'review'],
    ['an old code review chat', 'partway', 'review'],
    ["a plan's chat", 'at the start', 'plan'],
    ["a plan's chat", 'partway', 'plan'],
    ['the chat of a plan deleted earlier', 'at the start', 'gone'],
  ] as const)(
    'a worktree removed without an archive stays when the deletion of %s stops %s, and discarding it removes every chat',
    async (_what, stop, kind) => {
      const first = await filled('first');
      const second = await filled('second');
      expect(await said()).toEqual(chatsOf('first', 'second'));
      const stuck = chats().directoryOf(first.scopes[kind]);
      const expectKept = async (): Promise<void> => {
        expect((await rowIds()).sort()).toEqual(
          [first.row.uuid, second.row.uuid].sort(),
        );
        expect(await isStored(stuck)).toBe(true);
        expect((await said()).filter((id) => id.endsWith('second'))).toEqual(
          chatsOf('second'),
        );
        expect(
          (await listTrackedPlans(PROJECT, first.row.uuid)).map(({ id }) => id),
        ).toEqual(kind === 'review' ? [] : [first.scopes.plan.worktreeId]);
      };

      await whileRefused(first.scopes[kind], stop, () =>
        removeWithoutArchive(first.row),
      );
      await expectKept();
      await startAgain(first.scopes.own, first.scopes[kind]);
      await expectKept();

      const description = await describeDiscard(first.row);
      expect(description).toMatchObject({ status: 'discardable' });
      expect(await discard(first.row, description.confirmation)).toMatchObject({
        status: 'discarded',
      });
      expect(await rowIds()).toEqual([second.row.uuid]);
      expect(await isStored(stuck)).toBe(false);
      expect(await said()).toEqual(chatsOf('second'));

      await removeWithoutArchive(second.row);
      expect(await rowIds()).toEqual([]);
      expect(await said()).toEqual([]);
    },
  );

  it.each(WIPE_STOPS)(
    'a plan stays when the deletion of its chat stops %s, and deleting it again removes both',
    async (stop) => {
      const { row, scopes } = await filled('first');
      const planId = scopes.plan.worktreeId;
      const remove = (): Promise<void> =>
        deleteTrackedPlanForIpc(runtime, USER, {
          projectId: PROJECT,
          worktreeId: row.uuid,
          planId,
        });
      const plans = async (): Promise<string[]> =>
        (await listTrackedPlans(PROJECT, row.uuid)).map(({ id }) => id);
      const stuck = chats().directoryOf(scopes.plan);
      expect(await whileRefused(scopes.plan, stop, remove)).toContain(
        "Couldn't delete this plan's chat, so the plan was kept. Delete the plan again.",
      );
      expect(await plans()).toEqual([planId]);
      expect(await isStored(stuck)).toBe(true);
      await startAgain(scopes.own, scopes.plan);
      expect(await plans()).toEqual([planId]);
      expect(await isStored(stuck)).toBe(true);

      await remove();
      expect(await plans()).toEqual([]);
      expect(await isStored(stuck)).toBe(false);
      expect(await said()).toEqual(
        chatsOf('first').filter((id) => id !== 'plan-of-first'),
      );
    },
  );

  it('an archive stays while the chat of a plan deleted earlier cannot be deleted, and deleting the archive again removes every chat', async () => {
    const { row, scopes } = await filled('first');
    await archive(row);
    expect(await rowIds()).toEqual([]);
    registerArchivedContainerHandlers({
      dispatcher: runtime,
      resolveCaller: () => USER,
    });
    const [{ id: containerId }] = await listArchivedContainerManifests(PROJECT);
    const remove = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.archivedContainersDelete, {
        projectId: PROJECT,
        containerId,
      });
    await whileRefused(scopes.gone, 'at the start', remove);
    expect(await archivedIds()).toEqual([row.uuid]);
    expect(await said()).toContain('gone-of-first');
    await startAgain(scopes.gone);
    expect(await archivedIds()).toEqual([row.uuid]);
    expect(await said()).toContain('gone-of-first');

    expect(await remove()).toEqual({ deleted: true });
    expect(await archivedIds()).toEqual([]);
    expect(await said()).toEqual([]);
  });

  it.each([
    ['removes', 'nothing', 'at the start', 'live', 'plan'],
    ['stays for', 'a live worktree', 'at the start', 'live', 'plan'],
    ['stays for', 'a live worktree', 'partway', 'live', 'review'],
    ['stays for', 'an archived worktree', 'at the start', 'old', 'review'],
    ['stays for', 'an archived worktree', 'partway', 'old', 'plan'],
  ] as const)(
    'a project deletion %s the plan and review chats of its live and archived worktrees when %s stops it %s (%s, %s), and never touches those of another project',
    async (result, _what, stop, name, kind) => {
      const live = await filled('live');
      const old = await filled('old');
      await archive(old.row);
      await seedAside(
        'other',
        { projectId: 'another-project', worktreeId: live.row.uuid },
        'plan-of-another-project',
      );
      const others = ['gone-of-other', 'plan-of-other', 'review-of-other'];
      expect(await said()).toEqual(
        [...chatsOf('live', 'old'), ...others].sort(),
      );

      if (result === 'stays for') {
        const scope = { live, old }[name].scopes[kind];
        const stuck = chats().directoryOf(scope);
        expect(await whileRefused(scope, stop, deleteProject)).toContain(
          CHATS_KEPT,
        );
        expect(await isListed()).toBe(true);
        expect(await isStored(stuck)).toBe(true);
        await startAgain(scope);
        expect(await isListed()).toBe(true);
        expect(await isStored(stuck)).toBe(true);
      }
      await removeProjectAsOffered();
      expect(await said()).toEqual(others);
    },
  );

  it.each([
    ['the list of code review chats', getCodeReviewRegistryFilePath],
    ['the list of plan chats', getPlanExploreRegistryFilePath],
    [
      'the plans of an archived worktree',
      async (): Promise<string> =>
        getArchivedContainerTrackedPlansPath(
          PROJECT,
          (await listArchivedContainerManifests(PROJECT))[0].id,
        ),
    ],
  ])(
    'a project stays with its chats while %s cannot be read, and goes with them once it can',
    async (_what, fileOf) => {
      const { row } = await filled('old');
      await archive(row);
      const file = await fileOf();
      const saved = await readFile(file, 'utf8');
      await writeFile(file, '{ damaged');

      expect(await rejectionOf(deleteProject())).toContain(CHATS_KEPT);
      await settleDetachedWork();
      expect(await isListed()).toBe(true);
      expect(await said()).toEqual(chatsOf('old'));

      await writeFile(file, saved);
      await removeProjectAsOffered();
      expect(await said()).toEqual([]);
    },
  );

  interface Fault {
    readonly repair: () => Promise<void>;
  }
  async function damage(file: string): Promise<Fault> {
    const saved = await contentsOf(file);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{ damaged');
    return {
      repair: () =>
        saved === null ? rm(file, { force: true }) : writeFile(file, saved),
    };
  }

  it.each([
    [
      'its running review cannot be stopped',
      'review-of-first',
      (): Promise<Fault> => {
        const drain = jest
          .spyOn(reviewScheduler, 'drainCodeReviewForDeletion')
          .mockRejectedValue(new Error('The review is still running'));
        return Promise.resolve({
          repair: () => Promise.resolve(drain.mockRestore()),
        });
      },
    ],
    [
      'its plans cannot be read',
      'gone-of-first',
      (row: WorktreeData): Promise<Fault> =>
        damage(resolveTrackedPlansFilePath(PROJECT, row.uuid)),
    ],
    [
      'the list of plan chats cannot be read',
      'gone-of-first',
      (): Promise<Fault> => damage(getPlanExploreRegistryFilePath()),
    ],
  ])(
    'a worktree removed without an archive stays with its chats while %s, one without such chats goes, and discarding the first later removes them',
    async (_what, keptChat, fail) => {
      const empty = await createWorktree('stuck/empty');
      const without = await fail(empty);
      await removeWithoutArchive(empty);
      await without.repair();
      expect(await rowIds()).toEqual([]);

      const { row, scopes } = await filled('first');
      const folders = Object.values(scopes).map((scope) =>
        chats().directoryOf(scope),
      );
      const fault = await fail(row);
      try {
        expect(await rejectionOf(removeWithoutArchive(row))).toContain(
          CHATS_KEPT,
        );
        await settleDetachedWork();
      } finally {
        await fault.repair();
      }
      await startAgain(scopes.own);
      expect(await rowIds()).toEqual([row.uuid]);
      expect(await said()).toContain(keptChat);

      const description = await describeDiscard(row);
      expect(await discard(row, description.confirmation)).toMatchObject({
        status: 'discarded',
      });
      expect(await rowIds()).toEqual([]);
      for (const folder of folders) expect(await isStored(folder)).toBe(false);
      expect(await said()).toEqual([]);
    },
  );

  describe('while a list cannot be read', () => {
    const OTHERS = ['gone-of-other', 'plan-of-other', 'review-of-other'];

    async function withoutChats(name: string): Promise<WorktreeData> {
      const row = await createWorktree(`empty/${name}`);
      await createTrackedPlan({
        projectId: PROJECT,
        worktreeId: row.uuid,
        source: 'claude',
        content: `# ${name}`,
      });
      return row;
    }

    const lists = (): Promise<(string | null)[]> =>
      Promise.all(
        [getCodeReviewRegistryFilePath(), getPlanExploreRegistryFilePath()].map(
          contentsOf,
        ),
      );

    async function seedOther(worktreeId: string): Promise<void> {
      await seedAside(
        'other',
        { projectId: 'another-project', worktreeId },
        'plan-of-another-project',
      );
      expect(await said()).toEqual(OTHERS);
    }

    it.each([
      ['the list of code review chats', getCodeReviewRegistryFilePath],
      ['the list of plan chats', getPlanExploreRegistryFilePath],
      [
        'the plans of a live worktree',
        (live: string): string => resolveTrackedPlansFilePath(PROJECT, live),
      ],
      [
        'the plans of an archived worktree',
        (_live: string, old: string): string =>
          getArchivedContainerTrackedPlansPath(PROJECT, old),
      ],
    ])(
      'a project without plan or review chats is deleted although %s cannot be read, and those of another project stay',
      async (_what, fileOf) => {
        const live = await withoutChats('live');
        const old = await withoutChats('old');
        await archive(old);
        await seedOther(live.uuid);
        await damage(fileOf(live.uuid, old.uuid));
        const before = await lists();

        await removeProjectAsOffered();
        expect(await said()).toEqual(OTHERS);
        expect(await lists()).toEqual(before);
      },
    );

    it.each([
      ['code review chats', getCodeReviewRegistryFilePath],
      ['plan chats', getPlanExploreRegistryFilePath],
    ])(
      'a worktree without plan or review chats is removed without an archive although the list of %s cannot be read, and those of another project stay',
      async (_what, fileOf) => {
        const row = await withoutChats('live');
        await seedOther(row.uuid);
        await damage(fileOf());
        const before = await lists();

        await removeWithoutArchive(row);
        expect(await rowIds()).toEqual([]);
        expect(await said()).toEqual(OTHERS);
        expect(await lists()).toEqual(before);
      },
    );

    it('a project stays for the code review chat of a worktree that is already gone, and removes it once the list can be read', async () => {
      const scopes = await seedAside(
        'first',
        { projectId: PROJECT, worktreeId: 'a-gone-worktree' },
        'plan-of-a-gone-worktree',
      );
      const stored = chats().directoryOf(scopes.review);
      const fault = await damage(getCodeReviewRegistryFilePath());
      expect(await rejectionOf(deleteProject())).toContain(CHATS_KEPT);
      expect(await isListed()).toBe(true);
      expect(await isStored(stored)).toBe(true);

      await fault.repair();
      await removeProjectAsOffered();
      expect(await said()).toEqual([]);
    });

    it('a project stays while its plans cannot be read and a plan chat has no known owner, and never deletes that chat', async () => {
      const old = await withoutChats('old');
      await archive(old);
      const scope = {
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        worktreeId: 'plan-of-nobody',
      };
      await register(scope.worktreeId, {
        projectId: 'another-project',
        worktreeId: 'another-worktree',
      });
      await seedChat(scope, 'nobody');
      await rm(getPlanExploreRegistryFilePath());
      const fault = await damage(
        getArchivedContainerTrackedPlansPath(PROJECT, old.uuid),
      );
      expect(await rejectionOf(deleteProject())).toContain(CHATS_KEPT);
      expect(await isListed()).toBe(true);
      expect(await said()).toEqual(['nobody']);

      await fault.repair();
      await removeProjectAsOffered();
      expect(await said()).toEqual(['nobody']);
    });

    it('a plan without a chat is deleted although the list of plan chats cannot be read', async () => {
      const row = await withoutChats('live');
      await seedOther(row.uuid);
      await damage(getPlanExploreRegistryFilePath());
      const before = await lists();
      const [plan] = await listTrackedPlans(PROJECT, row.uuid);

      await deleteTrackedPlanForIpc(runtime, USER, {
        projectId: PROJECT,
        worktreeId: row.uuid,
        planId: plan.id,
      });
      expect(await listTrackedPlans(PROJECT, row.uuid)).toEqual([]);
      expect(await said()).toEqual(OTHERS);
      expect(await lists()).toEqual(before);
    });
  });

  describe('with a malformed plan ID', () => {
    async function malform(file: string, id: unknown): Promise<string> {
      const saved = await readFile(file, 'utf8');
      const list = fieldsOf(JSON.parse(saved));
      const [plan] = z.array(z.looseObject({})).parse(list.plans);
      await writeJson(file, { ...list, plans: [{ ...plan, id }, plan] });
      return saved;
    }

    it.each(['Not_A_Plan_ID', 7])(
      'a project is deleted with the chats of its other plans (%p)',
      async (id) => {
        const old = await filled('old');
        await archive(old.row);
        await malform(
          getArchivedContainerTrackedPlansPath(PROJECT, old.row.uuid),
          id,
        );
        await removeProjectAsOffered();
        expect(await said()).toEqual([]);
      },
    );

    it('a project is deleted although the list of plan chats holds one for it', async () => {
      const { row, scopes } = await filled('old');
      await archive(row);
      await register('Not_A_Plan_ID', scopes.own);
      await removeProjectAsOffered();
      expect(await said()).toEqual([]);
    });

    it('a worktree is removed without an archive with the chats of its other plans', async () => {
      const { row } = await filled('first');
      await malform(
        resolveTrackedPlansFilePath(PROJECT, row.uuid),
        'Not_A_Plan_ID',
      );
      await removeWithoutArchive(row);
      expect(await rowIds()).toEqual([]);
      expect(await said()).toEqual([]);
    });

    it('a project stays while the ID may stand for a stored plan chat with no known owner', async () => {
      const { row } = await filled('old');
      await archive(row);
      const scope = {
        projectId: PLAN_EXPLORE_CHAT_PROJECT_ID,
        worktreeId: 'plan-of-nobody',
      };
      const registry = getPlanExploreRegistryFilePath();
      const owners = await readFile(registry, 'utf8');
      await register(scope.worktreeId, scope);
      await seedChat(scope, 'nobody');
      await writeFile(registry, owners);
      const file = getArchivedContainerTrackedPlansPath(PROJECT, row.uuid);
      const saved = await malform(file, 'Plan-Of-Nobody');
      expect(await rejectionOf(deleteProject())).toContain(CHATS_KEPT);
      expect(await isListed()).toBe(true);
      expect(await said()).toEqual([...chatsOf('old'), 'nobody'].sort());

      await writeFile(file, saved);
      await removeProjectAsOffered();
      expect(await said()).toEqual(['nobody']);
    });
  });

  describe('a Cowork project', () => {
    const removeNotes = (projectId = NOTES): Promise<unknown> =>
      invoke(IPC_CHANNELS.chatProjectDelete, {
        projectId,
        chatDisposition: 'delete',
      });

    async function filledNotes(): Promise<Scope> {
      await writeNotes();
      await refreshWorkspaceRegistries();
      await activateWorkEntryWorkspace(NOTES);
      const { entry } = await createWorkEntry(NOTES, {
        title: 'Second task',
        seedPanelLayoutMode: false,
      });
      const second = { projectId: NOTES, worktreeId: entry.id };
      await seedChat({ projectId: NOTES, worktreeId: 'task' }, 'first');
      await seedChat(second, 'second');
      expect(await said()).toEqual(['first', 'second']);
      return second;
    }

    const writeTaskArchive = (
      projectId: string,
      id: string,
      expiresAt: string,
    ): Promise<void> =>
      writeJson(getArchivedContainerManifestPath(projectId, id), {
        version: 1,
        kind: 'work-entry',
        projectId,
        id,
        name: 'Archived task',
        createdAt: CREATED_AT,
        archivedAt: '2026-09-02T00:00:00.000Z',
        expiresAt,
        retentionDays: 7,
        chatCount: 0,
        archivedChatCount: 0,
        executionCount: 0,
      });

    async function expectKept(stuck: Scope): Promise<void> {
      expect(await isListed(NOTES)).toBe(true);
      expect(await isStored(chats().directoryOf(stuck))).toBe(true);
      const [record, ...others] = await unfinishedDeletions(NOTES);
      expect(others).toEqual([]);
      expect(record.state).toBe('recovery-required');
      expect(record.steps.at(-1)).toMatchObject({
        phase: 'sidecar:chat state',
        state: 'pending',
      });
    }

    it.each([
      ['at the start', 'at once'],
      ['partway', 'at once'],
      ['at the start', 'after the recovery code is loaded again'],
    ] as const)(
      "stays when the deletion of a Task's chats stops %s, and deleting it again %s removes it with every chat",
      async (stop, when) => {
        const second = await filledNotes();
        await whileRefused(second, stop, removeNotes);
        await expectKept(second);

        if (when !== 'at once') {
          await startAgain(second);
          expect(await reportDestructiveRecovery()).toMatchObject([
            {
              operation: 'workspace-delete',
              state: 'recovery-required',
              workspaceId: NOTES,
            },
          ]);
          await expectKept(second);
          await jest.isolateModulesAsync(async () => {
            const { readInFlightWorktreeDestructiveOperations: inFlight } =
              await import('../w5-destructive-recovery');
            const listed = (answer: boolean) => (): Promise<boolean> =>
              Promise.resolve(answer);
            expect(
              await inFlight(NOTES, 'workspace-delete', listed(true)),
            ).toEqual([]);
            for (const refused of [
              inFlight(NOTES),
              inFlight(NOTES, 'workspace-delete'),
              inFlight(NOTES, 'workspace-delete', listed(false)),
            ])
              expect(await rejectionOf(refused)).toContain(
                'needs manual recovery',
              );
          });
        }

        await removeNotes();
        await settleDetachedWork();
        expect(await isListed(NOTES)).toBe(false);
        expect(await unfinishedDeletions(NOTES)).toEqual([]);
        expect(existsSync(getWorkspaceDir(NOTES))).toBe(false);
        expect(await said()).toEqual([]);
      },
    );

    it('keeps the record of its stopped deletion when a second one is refused, and a third removes it', async () => {
      const second = await filledNotes();
      await whileRefused(second, 'at the start', removeNotes);
      const [record] = await unfinishedDeletions(NOTES);
      effects.length = 0;
      const guard = jest
        .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
        .mockReturnValue(() => !effects.includes(`stop ${NOTES}`));
      expect(await rejectionOf(removeNotes())).toContain(
        'input.remote_sidebar_change_refused',
      );
      guard.mockRestore();
      await expectKept(second);
      expect(await unfinishedDeletions(NOTES)).toEqual([record]);

      await removeNotes();
      expect(await isListed(NOTES)).toBe(false);
      expect(await said()).toEqual([]);
    });

    it('is deleted when an earlier deletion stopped while it removed the files of the project', async () => {
      await filledNotes();
      const store = getWorktreeItemStore();
      const purgeNow = store.purge.bind(store);
      const purge = jest
        .spyOn(store, 'purge')
        .mockImplementation((target) =>
          target.scope === 'workspace' && target.stage === 'items'
            ? Promise.reject(new Error('A file is in use'))
            : purgeNow(target),
        );
      expect(await rejectionOf(removeNotes())).toContain('A file is in use');
      purge.mockRestore();
      const [record] = await unfinishedDeletions(NOTES);
      expect(record.steps.at(-1)).toMatchObject({
        phase: 'workspace-non-w5-children-removal',
        state: 'pending',
      });
      expect(await isListed(NOTES)).toBe(true);

      await removeNotes();
      expect(await isListed(NOTES)).toBe(false);
      expect(existsSync(getWorkspaceDir(NOTES))).toBe(false);
    });

    it('stays when its deletion is asked for by its older ID', async () => {
      await filledNotes();
      await writeCoworkMigrationMap({ 'older-notes': NOTES });
      try {
        expect(await rejectionOf(removeNotes('older-notes'))).toContain(
          'Chat project not found',
        );
        expect(await isListed(NOTES)).toBe(true);
        expect(await said()).toEqual(['first', 'second']);
      } finally {
        coworkMigrationMapTestExports.resetCache();
      }
    });

    it.each(['finished', 'stopped after the project had left the list'])(
      'is the only project that goes when its deletion %s and is asked for again, also when its ID is the older ID of another project',
      async (first) => {
        const other = `${NOTES}-2`;
        await writeNotes();
        await writeCoworkProjects([NOTES, 'Notes'], [other, 'Notes']);
        for (const [projectId, id] of [
          [NOTES, 'chosen'],
          [other, 'other'],
        ]) {
          await activateWorkEntryWorkspace(projectId);
          await seedChat({ projectId, worktreeId: 'home' }, id);
        }
        expect(await said()).toEqual(['chosen', 'other']);
        const saved = await filesIn(getWorkspaceDir(other));
        expect(Object.keys(saved)).toContain('workspace.json');
        await writeCoworkMigrationMap({ [NOTES]: other });
        try {
          if (first === 'finished') await removeNotes();
          else {
            const store = getWorktreeItemStore();
            const purgeNow = store.purge.bind(store);
            const purge = jest
              .spyOn(store, 'purge')
              .mockImplementation((target) =>
                target.scope === 'workspace' && target.stage === 'folder'
                  ? Promise.reject(new Error('A file is in use'))
                  : purgeNow(target),
              );
            expect(await rejectionOf(removeNotes())).toContain(
              'A file is in use',
            );
            purge.mockRestore();
          }
          await settleDetachedWork();
          expect(await isListed(NOTES)).toBe(false);
          expect(await said()).toEqual(['other']);

          await expect(removeNotes()).rejects.toThrow();
          await settleDetachedWork();
          expect(await filesIn(getWorkspaceDir(other))).toEqual(saved);
          expect(await isListed(other)).toBe(true);
        } finally {
          coworkMigrationMapTestExports.resetCache();
        }
      },
    );

    it.each<[string, string | undefined]>([
      ['is deleted', undefined],
      [
        "has a Task and can't be deleted",
        JSON.stringify({
          version: 1,
          entries: [{ id: 'home', createdAt: CREATED_AT }],
        }),
      ],
      ["has a Task list that can't be read", 'damaged'],
    ])(
      'leaves the old chats of "Home", open and archived, when "Standalone chat" has the ID of the old single chats and %s',
      async (_what, tasks) => {
        const deleted = 'standalone-chat';
        const home = { projectId: 'home', worktreeId: 'home' };
        await writeNotes();
        await writeCoworkProjects(
          [deleted, 'Standalone chat'],
          ['home', 'Home'],
        );
        await activateWorkEntryWorkspace(deleted);
        await seedChat(home, 'open');
        await chats().repository.transact(
          home,
          [
            {
              type: 'archive.upserted',
              entry: {
                tab: chat('put-away'),
                archivedAt: CREATED_AT,
                turnCount: 1,
              },
            },
          ],
          { source: 'renderer-command', mutationId: 'seed-put-away' },
        );
        const list = getWorkspaceWorkEntriesFilePath(deleted);
        if (tasks) await writeFile(list, tasks);

        const deletion = removeNotes(deleted);
        if (tasks) await rejectionOf(deletion);
        else await deletion;
        await settleDetachedWork();
        const { tabsFile, archivesFile } =
          await chats().repository.getState(home);
        expect({
          words: await said(),
          open: tabsFile.tabs.map(({ id }) => id),
          archived: archivesFile.archived.map(({ tab }) => tab.id),
          inTrash: await listArchivedContainerManifests('home'),
          homeIsListed: await isListed('home'),
        }).toEqual({
          words: ['open', 'put-away'],
          open: ['open'],
          archived: ['put-away'],
          inTrash: [],
          homeIsListed: true,
        });
        expect({
          isListed: await isListed(deleted),
          hasFolder: existsSync(getWorkspaceDir(deleted)),
          tasks: await contentsOf(list),
        }).toEqual({
          isListed: tasks !== undefined,
          hasFolder: tasks !== undefined,
          tasks: tasks ?? null,
        });
      },
    );

    it('with the ID of the old single chats has its old chats, its Task and its expired archive after two starts, its opening and the clean-up by age', async () => {
      const older = 'standalone-chat';
      const archivedAt = '2026-09-02T00:00:00.000Z';
      const expired = 'task-in-the-trash';
      await writeNotes();
      await writeCoworkProjects([older, 'Standalone chat'], [NOTES, 'Notes']);
      await writeJson(getWorkspaceWorkEntriesFilePath(older), {
        version: 1,
        entries: [
          { id: 'task', title: 'Plan the trip', createdAt: CREATED_AT },
        ],
      });
      const saveChat = (file: string, id: string): Promise<void> =>
        writeJson(file, { version: 1, activeTabId: id, tabs: [chat(id)] });
      for (const worktreeId of ['task', 'home'])
        await saveChat(
          getWorkspaceChatTabsFilePath(older, worktreeId),
          `in-${worktreeId}`,
        );
      const singleChat = (projectId: string): string =>
        path.join(getWorkspaceDir(projectId), 'chat-history', 'single');
      const addSingleChat = (projectId: string): Promise<void> =>
        writeJson(path.join(singleChat(projectId), 'conversation.json'), {
          version: 1,
          projectId,
          chatId: 'single',
          archivedAt,
          tab: chat('single'),
        });
      const addExpired = async (projectId: string): Promise<void> => {
        await writeTaskArchive(projectId, expired, '2026-09-09T00:00:00.000Z');
        await saveChat(
          getArchivedContainerChatsPath(projectId, expired),
          'in-the-archive',
        );
      };
      await addSingleChat(older);
      await writeJson(
        path.join(getWorkspaceDir(older), 'chat-archives', 'home.json'),
        {
          version: 1,
          archived: [{ tab: chat('put-away'), archivedAt, turnCount: 1 }],
        },
      );
      await addExpired(older);
      await refreshWorkspaceRegistries();
      await activateWorkEntryWorkspace(older);

      const refusedSplits: string[] = [];
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      jest
        .spyOn(terminalDrivenChat, 'claudeTerminalTurnStates')
        .mockResolvedValue(() => undefined);
      jest
        .spyOn(flatSplitRoute, 'createFlatSplitRoute')
        .mockImplementation(() => ({
          isDaemon: (): boolean => true,
          copy: async (projectId): Promise<never> => {
            await chats()
              .copyOldBotChats(projectId)
              .catch(() => refusedSplits.push(projectId));
            throw new Error('Not copied');
          },
          retire: (): Promise<never> =>
            Promise.reject(new Error('Nothing was copied')),
        }));
      const start = async (): Promise<void> => {
        await chats.restart();
        await refreshWorkspaceRegistries();
        await migrateStandaloneChatToCowork();
        await migrateCoworkChatsToWorkEntries();
        await flatChatSplitTestExports.settled();
        for (const worktreeId of ['task', 'home'])
          await Promise.allSettled([
            chats().snapshot({ projectId: older, worktreeId }),
          ]);
      };
      const open = async (): Promise<void> => {
        await addSingleChat(NOTES);
        await chats().openProject(NOTES);
        expect(existsSync(singleChat(NOTES))).toBe(false);
        await chats().openProject(older);
      };
      const cleanUpInApp = async (): Promise<void> => {
        await addExpired(NOTES);
        await applyArchivedContainerRetention();
        await settleDetachedWork();
        expect(await archivedIds(NOTES)).toEqual([]);
      };
      const cleanUpInService = async (): Promise<void> => {
        await addExpired(NOTES);
        await sweepExpiredWorkEntryArchives(
          {
            dataRoot: await realpath(getDataDir()),
            platform: hostPlatformOperatingSystem(),
            locks: new KeyedAsyncLock(),
          },
          new AbortController().signal,
        );
        expect(await archivedIds(NOTES)).toEqual([]);
      };
      const steps = [start, open, cleanUpInApp, cleanUpInService];
      const kept = async (): Promise<Record<string, string>> =>
        Object.fromEntries(
          Object.entries(await filesIn(getWorkspaceDir(older))).filter(
            ([file]) => /^(chats|chat-|archived-containers)/.test(file),
          ),
        );
      const saved = await kept();
      expect(Object.keys(saved)).toHaveLength(6);

      const retryDelaysMs = flatChatSplitTestExports.retryDelaysMs.splice(0);
      try {
        for (const step of [...steps, ...steps]) {
          await step();
          await settleDetachedWork();
          expect([step.name, await kept(), await taskIds(older)]).toEqual([
            step.name,
            expect.objectContaining(saved),
            ['task'],
          ]);
        }
        expect(refusedSplits).toEqual([older, older]);
      } finally {
        flatChatSplitTestExports.retryDelaysMs.push(...retryDelaysMs);
        coworkMigrationMapTestExports.resetCache();
      }
    });

    it('leaves another project as it is when a window still shows the deleted project with its older ID', async () => {
      const REFUSED = 'because it belongs to another project';
      const other = `${NOTES}-2`;
      const home = path.join(getWorkspaceDir(other), 'home');
      const note = path.join(getCoworkManagedSubdir(home, 'notes'), 'plan.md');
      await writeNotes();
      await writeCoworkProjects([NOTES, 'Notes'], [other, 'Notes']);
      for (const file of [
        note,
        path.join(getCoworkManagedSubdir(home, 'prompts'), 'plan.md'),
        path.join(getCoworkManagedSubdir(home, 'attachments'), 'plan.txt'),
        path.join(home, 'CLAUDE.md'),
      ]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, '# Plan\nWords of the other project');
      }
      await activateWorkEntryWorkspace(NOTES);
      registerWorkspaceItemHandlers({
        dispatcher: runtime,
        resolveCaller: () => USER,
      });
      await writeCoworkMigrationMap({ [NOTES]: other });
      try {
        await removeNotes();
        await settleDetachedWork();
        expect(await isListed(NOTES)).toBe(false);
        const filesOfOther = (): Promise<Record<string, string>> =>
          filesIn(getWorkspaceDir(other));
        const before = await filesOfOther();
        expect(Object.keys(before)).toEqual(
          including(
            'workspace.json',
            path.relative(getWorkspaceDir(other), note),
          ),
        );

        const attachment = {
          projectId: NOTES,
          worktreeId: 'task',
          filename: 'plan.txt',
        };
        const change = {
          ...attachment,
          noteId: 'plan',
          promptId: 'plan',
          title: 'Plan',
          name: 'Changed',
          content: 'changed',
          revision: 'loaded',
        };
        for (const channel of [
          IPC_CHANNELS.workspaceNotesSave,
          IPC_CHANNELS.workspacePromptsSave,
          IPC_CHANNELS.workspaceNotesDelete,
          IPC_CHANNELS.workspacePromptsDelete,
          IPC_CHANNELS.workspaceAttachmentsDelete,
          IPC_CHANNELS.chatProjectUpdate,
          IPC_CHANNELS.chatProjectSaveClaudeMd,
          IPC_CHANNELS.chatProjectTemplateShareRevoke,
        ])
          expect([channel, await rejectionOf(invoke(channel, change))]).toEqual(
            [channel, containing(REFUSED)],
          );
        await settleDetachedWork();
        expect(await filesOfOther()).toEqual(before);

        const itemId = encodeWorkspaceItemId({
          kind: 'note',
          workspaceId: NOTES,
          worktreeId: null,
          name: 'plan',
        });
        if (itemId === null) throw new Error('The note has no item ID');
        const { read, write } = CORE_WORKSPACE_ITEM_GRANTS;
        const { revision } = await runtime.query(
          'core.workspace.item.get',
          { itemId },
          { caller: { ...USER, grants: [read] } },
        );
        await expect(
          runtime.instruction(
            'core.workspace.item.delete',
            { itemId, expectedRevision: revision },
            {
              caller: { ...USER, grants: [write] },
              metadata: { idempotencyKey: 'delete-the-plan' },
            },
          ),
        ).rejects.toMatchObject({
          payload: { code: 'core.workspace.item.readOnlyScope' },
        });

        coworkMigrationMapTestExports.resetCache();
        for (const known of [[], [[NOTES, 'single-repo']]] as const) {
          registerWorkspaceTypes(new Map(known));
          expect(
            await rejectionOf(
              invoke(IPC_CHANNELS.workspaceAttachmentsDelete, attachment),
            ),
          ).toContain(REFUSED);
        }
        expect(await filesOfOther()).toEqual(before);

        await refreshWorkspaceRegistries();
        await writeCoworkMigrationMap({ [NOTES]: other });
        await invoke(IPC_CHANNELS.workspaceNotesDelete, {
          projectId: other,
          noteId: 'plan',
        });
        delete before[path.relative(getWorkspaceDir(other), note)];
        expect(await filesOfOther()).toEqual(before);
      } finally {
        coworkMigrationMapTestExports.resetCache();
      }
    });

    it('takes the old review and plan chats of a Task along when an archive of that Task is there too', async () => {
      const task = await filledNotes();
      await seedAside('task', task, 'plan-of-the-task');
      await writeTaskArchive(
        NOTES,
        task.worktreeId,
        '2099-01-01T00:00:00.000Z',
      );
      expect(await listArchivedContainerManifests(NOTES)).toMatchObject([
        { id: task.worktreeId, kind: 'work-entry' },
      ]);
      await removeNotes();
      await settleDetachedWork();
      expect(await isListed(NOTES)).toBe(false);
      expect(await said()).toEqual([]);
    });

    it('is still refused once an earlier deletion had begun to remove it from the list of projects', async () => {
      await filledNotes();
      const removal = jest
        .spyOn(workspaceRecords, 'applyWorkspaceIndexRemoval')
        .mockRejectedValueOnce(new Error('The index was not written'));
      await rejectionOf(removeNotes());
      const [record] = await unfinishedDeletions(NOTES);
      expect(record.steps.at(-1)).toMatchObject({
        phase: 'canonical-index-removal',
        state: 'pending',
      });

      expect(await rejectionOf(removeNotes())).toContain(
        'needs manual recovery',
      );
      expect(removal).toHaveBeenCalledTimes(1);
      expect(await isListed(NOTES)).toBe(true);
      expect(await unfinishedDeletions(NOTES)).toEqual([record]);
    });
  });
});

const unreadPlans = (archiveId: string, copy = ''): string =>
  `unread-plans-${archiveId.slice(0, 8)}${copy}.json`;
const noteOf = (name: string): string =>
  `Couldn't bring back the saved plans. See ${name} and any later-plans files in the attachments.`;

async function filesOf(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const name of await readdir(folder))
    files[name] = await readFile(path.join(folder, name), 'utf8');
  return files;
}

const taskIds = async (projectId: string): Promise<string[]> =>
  (await listWorkEntries(projectId)).map(({ id }) => id);

async function restoreNow(
  archiveId: string,
  projectId = PROJECT,
): Promise<{
  id: string;
  plans: { id: string; content: string }[];
  attachments: Record<string, string>;
  notes: string[];
}> {
  const { restoredWorktreeId, restoredEntryId, warnings } =
    await restoreArchivedContainer(projectId, archiveId);
  await settleDetachedWork();
  const id = restoredWorktreeId ?? restoredEntryId ?? '';
  expect(
    await (projectId === PROJECT ? rowIds() : taskIds(projectId)),
  ).toContain(id);
  return {
    id,
    plans: (await listTrackedPlans(projectId, id))
      .map((plan) => ({ id: plan.id, content: plan.content }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    attachments: await filesOf(getWorktreeAttachmentsDir(projectId, id)),
    notes: warnings.filter((warning) => warning.includes('plan')),
  };
}

function refuseWholeReadOf(name: string): jest.SpyInstance {
  const { readFile: read } = fs;
  return jest
    .spyOn(fs, 'readFile')
    .mockImplementation(async (...args: Parameters<typeof read>) => {
      const [target] = args;
      if (typeof target === 'string' && target.endsWith(name))
        throw Object.assign(new RangeError('File size is over 2 GiB'), {
          code: 'ERR_FS_FILE_TOO_LARGE',
        });
      return read(...args);
    });
}

describe('an archive whose saved plans cannot all be read', () => {
  useServiceChats();
  beforeEach(() => {
    jest
      .spyOn(ledger, 'recordLedgerRestoreIntent')
      .mockResolvedValue('recorded');
  });

  const FIRST = { id: 'plan-1-first', content: '# First\n\nOne step.\n' };
  const NEWER = { id: 'plan-2-newer', content: '# Newer\n\nA later step.\n' };
  const LAST = { id: 'plan-3-last', content: '# Last\n\nAnother step.\n' };
  const ATTACHMENT = { 'attached.txt': 'An attached text\n' };
  const sourceOfNewerVersion = (text: string): string =>
    text.split('"cursor"').join('"a-later-source"');

  async function worktreeWith(
    plans: readonly (typeof FIRST)[],
    attached?: Record<string, string>,
  ): Promise<WorktreeData> {
    const row = await createWorktree('kept/worktree');
    await fill(PROJECT, row.uuid, plans, attached);
    return row;
  }
  async function fill(
    projectId: string,
    worktreeId: string,
    plans: readonly (typeof FIRST)[],
    attached: Record<string, string> = ATTACHMENT,
  ): Promise<void> {
    for (const plan of plans)
      await createTrackedPlan({
        projectId,
        worktreeId,
        source: plan === NEWER ? 'cursor' : 'claude',
        ...plan,
      });
    const attachments = getWorktreeAttachmentsDir(projectId, worktreeId);
    for (const [name, text] of Object.entries(attached)) {
      await mkdir(attachments, { recursive: true });
      await writeFile(path.join(attachments, name), text);
    }
  }
  async function archiveWithPlanFile(
    row: WorktreeData,
    change: (text: string) => string,
  ): Promise<string> {
    const file = getWorkspaceTrackedPlansFilePath(PROJECT, row.uuid);
    const text = await readFile(file, 'utf8');
    const saved = change(text);
    expect(saved).not.toBe(text);
    await writeFile(file, saved);
    await archiveNow(row);
    return saved;
  }
  it.each<[string, (text: string) => string, Record<string, string>]>([
    [
      'a newer version of the app wrote one of them',
      sourceOfNewerVersion,
      ATTACHMENT,
    ],
    [
      'the plan file has a newer form',
      (text): string => text.replace(/"version": *1/, '"version": 2'),
      {},
    ],
    [
      'the plan file ends in the middle',
      (text): string => text.slice(0, -20),
      ATTACHMENT,
    ],
  ])(
    'the restore puts the whole plan file into the attachments and installs no plan when %s',
    async (_, change, attached) => {
      const row = await worktreeWith([FIRST, NEWER, LAST], attached);
      const saved = await archiveWithPlanFile(row, change);
      const restored = await restoreNow(row.uuid);
      expect(restored.attachments).toEqual({
        ...attached,
        [unreadPlans(row.uuid)]: saved,
      });
      expect(restored).toMatchObject({
        plans: [],
        notes: [noteOf(unreadPlans(row.uuid))],
      });
      expect(await archivedIds()).toEqual([]);
    },
  );

  const archiveOf = async (
    { uuid }: Pick<WorktreeData, 'uuid'>,
    projectId = PROJECT,
  ): Promise<Record<string, unknown>> => ({
    record: JSON.parse(
      await readFile(getArchivedContainerManifestPath(projectId, uuid), 'utf8'),
      (key, value: unknown) => (key === 'diskUsage' ? undefined : value),
    ),
    plans: await readFile(
      getArchivedContainerTrackedPlansPath(projectId, uuid),
      'utf8',
    ),
    attachments: await filesOf(
      getArchivedContainerAttachmentsDir(projectId, uuid),
    ),
  });

  function failPlanCopy(): jest.SpyInstance {
    const copy = fs.copyFile;
    return jest
      .spyOn(fs, 'copyFile')
      .mockImplementation((from, to, mode) =>
        String(to).includes('unread-plans')
          ? Promise.reject(new Error('The disk is full'))
          : copy(from, to, mode),
      );
  }

  it('no worktree is made and the archive stays as it is when the plan file cannot be copied, and the next restore ends well', async () => {
    const row = await worktreeWith([FIRST, NEWER, LAST]);
    const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
    const before = await archiveOf(row);
    const full = failPlanCopy();
    await expect(restoreArchivedContainer(PROJECT, row.uuid)).rejects.toThrow(
      'The disk is full',
    );
    full.mockRestore();
    await settleDetachedWork();
    expect(await readWorkspaceWorktrees(PROJECT)).toEqual([]);
    expect(await archiveOf(row)).toEqual(before);
    expect((await restoreNow(row.uuid)).attachments).toEqual({
      ...ATTACHMENT,
      [unreadPlans(row.uuid)]: saved,
    });
  });

  it('a restore that fails after the copy only adds the file to the archive, and the next restore ends well with one copy', async () => {
    const row = await worktreeWith([FIRST, NEWER, LAST]);
    const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
    const before = await archiveOf(row);
    const attachments = { ...ATTACHMENT, [unreadPlans(row.uuid)]: saved };
    const failing = jest
      .spyOn(planPersistence, 'installRestoredTrackedPlans')
      .mockRejectedValueOnce(new Error('A later step failed'));
    await expect(restoreArchivedContainer(PROJECT, row.uuid)).rejects.toThrow(
      'A later step failed',
    );
    failing.mockRestore();
    await settleDetachedWork();
    expect(await archiveOf(row)).toEqual({ ...before, attachments });
    const restored = await restoreNow(row.uuid);
    expect(restored.attachments).toEqual(attachments);
    expect(restored.notes).toEqual([noteOf(unreadPlans(row.uuid))]);
  });

  it('half of a copy, other content of the same size, a link and a large file under the names stay, and the whole plan file gets the next free name', async () => {
    const row = await worktreeWith([FIRST, NEWER, LAST]);
    const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
    const [half, other] = [saved.slice(0, 40), saved.replace('later', 'other')];
    expect(other).toHaveLength(saved.length);
    const kept = getArchivedContainerAttachmentsDir(PROJECT, row.uuid);
    const names = ['', '-2', '-3', '-4', '-5'].map((copy) =>
      unreadPlans(row.uuid, copy),
    );
    const plans = getArchivedContainerTrackedPlansPath(PROJECT, row.uuid);
    await writeFile(path.join(kept, names[0]), half);
    await writeFile(path.join(kept, names[1]), other);
    await symlink(plans, path.join(kept, names[2]));
    await writeFile(path.join(kept, names[3]), 'LARGE FILE');
    const whole = refuseWholeReadOf(names[3]);
    const { restoredWorktreeId, warnings } = await restoreArchivedContainer(
      PROJECT,
      row.uuid,
    );
    await settleDetachedWork();
    whole.mockRestore();
    const restored = (name: string): string =>
      path.join(
        getWorktreeAttachmentsDir(PROJECT, restoredWorktreeId ?? ''),
        name,
      );
    expect(await fs.readlink(restored(names[2]))).toBe(plans);
    await rm(restored(names[2]));
    expect(await filesOf(restored(''))).toEqual({
      ...ATTACHMENT,
      [names[0]]: half,
      [names[1]]: other,
      [names[3]]: 'LARGE FILE',
      [names[4]]: saved,
    });
    expect(warnings).toContain(noteOf(names[4]));
  });

  it('the plan file goes along into the next archive, and a second one gets a name of its own beside it', async () => {
    const row = await worktreeWith([FIRST, NEWER, LAST]);
    const first = await archiveWithPlanFile(row, sourceOfNewerVersion);
    expect((await restoreNow(row.uuid)).id).toBe(row.uuid);
    const restored = await rowOf(row.uuid);
    await createTrackedPlan({
      projectId: PROJECT,
      worktreeId: restored.uuid,
      source: 'cursor',
      ...NEWER,
    });
    const second = await archiveWithPlanFile(restored, sourceOfNewerVersion);
    expect(second).not.toBe(first);
    const again = await restoreNow(restored.uuid);
    expect(again.attachments).toEqual({
      ...ATTACHMENT,
      [unreadPlans(row.uuid)]: first,
      [unreadPlans(row.uuid, '-2')]: second,
    });
    expect(again.notes).toEqual([noteOf(unreadPlans(row.uuid, '-2'))]);
  });

  it('a plan that a person saved after a stopped restore stays, and the next restore has one copy of the plan file', async () => {
    const row = await worktreeWith([FIRST, NEWER, LAST]);
    await writeFile(path.join(checkoutOf(row), 'new.txt'), 'New work\n');
    git(checkoutOf(row), ['add', '-N', 'new.txt']);
    const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
    const stopped = [
      jest
        .spyOn(archiveRecovery, 'restoreArchivedRecoveryFiles')
        .mockRejectedValue(new Error('The app stopped')),
      jest
        .spyOn(restoreRecords, 'removeRestoredWorktreeRecord')
        .mockResolvedValue({ status: 'not-found' }),
    ];
    await expect(restoreArchivedContainer(PROJECT, row.uuid)).rejects.toThrow(
      'The app stopped',
    );
    for (const spy of stopped) spy.mockRestore();
    await settleDetachedWork();
    const [listed] = await readWorkspaceWorktrees(PROJECT);
    const mine = { id: 'plan-4-mine', content: '# Mine\n\nA new step.\n' };
    await createTrackedPlan({
      projectId: PROJECT,
      worktreeId: listed.uuid,
      source: 'claude',
      ...mine,
    });
    const restored = await restoreNow(row.uuid);
    expect(restored.id).not.toBe(listed.uuid);
    expect(restored.plans).toEqual([]);
    expect(await listTrackedPlans(PROJECT, listed.uuid)).toEqual([
      expect.objectContaining(mine),
    ]);
    expect(restored.attachments).toEqual({
      ...ATTACHMENT,
      [unreadPlans(row.uuid)]: saved,
    });
    expect(restored.notes).toContain(noteOf(unreadPlans(row.uuid)));
  });

  it('a permanent deletion takes no plan ID from a plan file that cannot all be read', async () => {
    const row = await worktreeWith([FIRST, NEWER, LAST]);
    await archiveWithPlanFile(row, (text) =>
      sourceOfNewerVersion(text).split(FIRST.id).join('bad/id'),
    );
    expect(
      await archivedContainers.purgeArchivedContainer(PROJECT, row.uuid),
    ).toBe(true);
    expect(await archivedIds()).toEqual([]);
  });

  it('every plan is back, without a file or a note, when the plan file has a field that is not known', async () => {
    const row = await worktreeWith([FIRST, LAST]);
    await archiveWithPlanFile(row, (text) =>
      text.replace('{', '{ "readable": [],'),
    );
    const restored = await restoreNow(row.uuid);
    expect(restored).toMatchObject({ plans: [FIRST, LAST], notes: [] });
    expect(restored.attachments).toEqual(ATTACHMENT);
  });

  it.each<[string, (typeof FIRST)[]]>([
    ['every plan can be read', [FIRST, NEWER, LAST]],
    ['the worktree has no plan', []],
  ])('the restore adds no file and no note when %s', async (_, plans) => {
    const row = await worktreeWith(plans);
    await archiveNow(row);
    const restored = await restoreNow(row.uuid);
    expect(restored).toMatchObject({ plans, notes: [] });
    expect(restored.attachments).toEqual(ATTACHMENT);
  });

  describe('of a Bot task', () => {
    const BOT = APP_ADVISOR_PROJECT_ID;

    async function archivedTask(
      change: (text: string) => string,
    ): Promise<{ uuid: string; saved: string }> {
      const { entry } = await createWorkEntry(BOT, {
        title: 'Task',
        seedPanelLayoutMode: false,
      });
      await fill(BOT, entry.id, [FIRST, NEWER]);
      const file = getWorkspaceTrackedPlansFilePath(BOT, entry.id);
      const saved = change(await readFile(file, 'utf8'));
      await writeFile(file, saved);
      await chatScopeRoute
        .createChatScopeRoute()
        .archiveWorkEntry(
          { projectId: BOT, worktreeId: entry.id },
          (captureChats) =>
            captureWorkEntryArchivedContainer({
              workspaceId: BOT,
              entryId: entry.id,
              entryTitle: 'Task',
              entryCreatedAt: entry.createdAt,
              retentionDays: 7,
              captureChats,
            }),
        );
      await removeWorkEntryRow(BOT, entry.id);
      await settleDetachedWork();
      expect(await taskIds(BOT)).toEqual([]);
      return { uuid: entry.id, saved };
    }

    it.each([
      ['whole plan file into the attachments and says so', 'cannot'],
      ['plans back, without a file or a note,', 'can'],
    ])(
      'the restore brings the %s when the plans %s all be read',
      async (_, can) => {
        const unread = can === 'cannot';
        const { uuid, saved } = await archivedTask(
          unread ? sourceOfNewerVersion : String,
        );
        const name = unreadPlans(uuid);
        const { id, ...restored } = await restoreNow(uuid, BOT);
        expect(restored).toEqual({
          plans: unread ? [] : [FIRST, NEWER],
          attachments: { ...ATTACHMENT, ...(unread && { [name]: saved }) },
          notes: unread ? [noteOf(name)] : [],
        });
        expect(await taskIds(BOT)).toEqual([id]);
        expect(await archivedIds(BOT)).toEqual([]);
      },
    );

    it.each<[string, () => jest.SpyInstance]>([
      ['the plan file cannot be copied', failPlanCopy],
      [
        'the folder of the Bot is not available',
        (): jest.SpyInstance => {
          const guard = botEntryGuard.guardBotEntryPaths;
          return jest
            .spyOn(botEntryGuard, 'guardBotEntryPaths')
            .mockImplementation((projectId, paths) =>
              paths.some((target) => target.endsWith('tracked-plans.json'))
                ? Promise.reject(new Error('The disk is full'))
                : guard(projectId, paths),
            );
        },
      ],
    ])(
      'no task is made and the archive stays as it is when %s',
      async (_, fail) => {
        const task = await archivedTask(sourceOfNewerVersion);
        const before = await archiveOf(task, BOT);
        const failing = fail();
        await expect(restoreArchivedContainer(BOT, task.uuid)).rejects.toThrow(
          'The disk is full',
        );
        failing.mockRestore();
        await settleDetachedWork();
        expect(await taskIds(BOT)).toEqual([]);
        expect(await archiveOf(task, BOT)).toEqual(before);
      },
    );
  });

  it('the page of the archive lists each plan that can be read', async () => {
    const row = await worktreeWith([FIRST, NEWER, LAST]);
    await archiveWithPlanFile(row, sourceOfNewerVersion);
    const { createDaemonArchiveExecutionReadsModule } = jest.requireActual<
      typeof DaemonArchiveReads
    >('../../../../../core-daemon/src/archive-execution-reads');
    const { handlers } = createDaemonArchiveExecutionReadsModule({
      dataRoot: await realpath(getDataDir()),
    });
    const listed = await handlers.queries['core.archive.plan.list'](
      { workspaceId: PROJECT, archiveId: row.uuid, layout: 'workspace' },
      {
        requestId: 'archive-page',
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'archive-page',
          authorityId: 'archive-page',
          interfaceKind: 'desktop',
          grants: ['core.archive.read'],
        },
        metadata: {},
        signal: new AbortController().signal,
      },
    );
    expect(listed).toMatchObject({
      plans: including(
        expect.objectContaining(FIRST),
        expect.objectContaining(LAST),
      ),
    });
    expect(listed).toHaveProperty('plans.length', 2);
  });
});

describe('a worktree whose folder is missing', () => {
  const service = useServiceChats();
  const DELETE = {
    lockAfterArchive: false,
    deleteWithoutRetentionIfMissing: true,
  };
  const ARCHIVE = { lockAfterArchive: true };
  const PLAN = '# Plan\n\nThe first step.\n';
  const ATTACHED = Buffer.from([0, 255, 10, 13, 65, 128]);
  const CHAT = { chatIds: ['chat-kept'], fullTranscript: true };
  const CONTENT = {
    chats: [
      {
        id: 'chat-kept',
        title: 'chat-kept',
        messages: chat('chat-kept').messages,
      },
    ],
    plans: [{ id: 'plan-kept', content: PLAN }],
    attachments: { 'attached.txt': ATTACHED.toString('base64') },
  };
  const layouts = [
    ['one repository', PROJECT],
    ['several repositories', MEMBERS],
  ];

  const contentOf = async (
    chats: DaemonArchivedChats['tabs'],
    plans: readonly { id: string; content: string }[],
    attachments: string,
  ): Promise<typeof CONTENT> => ({
    chats: chats.map(({ id, title, messages }) => ({
      id,
      title,
      messages: messages.map(({ id: messageId, role, blocks, timestamp }) => ({
        id: messageId,
        role,
        blocks,
        timestamp,
      })),
    })),
    plans: plans.map(({ id, content }) => ({ id, content })),
    attachments: { 'attached.txt': '', ...(await filesIn(attachments)) },
  });
  async function keptByWorktree(workspaceId = PROJECT): Promise<unknown> {
    const [{ uuid: worktreeId }] = await readWorkspaceWorktrees(workspaceId);
    const scope = { projectId: workspaceId, worktreeId };
    return contentOf(
      (await service().repository.getState(scope, CHAT)).tabsFile.tabs,
      await listTrackedPlans(workspaceId, worktreeId),
      getWorktreeAttachmentsDir(workspaceId, worktreeId),
    );
  }
  async function keptByArchive(workspaceId = PROJECT): Promise<unknown> {
    const [kept, ...others] = await listArchivedContainerManifests(workspaceId);
    expect(others).toEqual([]);
    return contentOf(
      (await readArchivedContainerChats(workspaceId, kept.id, CHAT)).tabs,
      (await readArchivedContainerTrackedPlans(workspaceId, kept.id))?.plans ??
        [],
      getArchivedContainerAttachmentsDir(workspaceId, kept.id),
    );
  }

  async function worktreeWithContent(
    workspaceId = PROJECT,
  ): Promise<WorktreeData> {
    const row = await createWorktree('removal/topic', workspaceId);
    const scope = { projectId: workspaceId, worktreeId: row.uuid };
    await service().repository.transact(
      scope,
      [{ type: 'tab.created', tab: chat('chat-kept') }],
      { source: 'renderer-command', mutationId: `seed-${row.uuid}` },
    );
    await createTrackedPlan({
      ...scope,
      id: 'plan-kept',
      source: 'claude',
      content: PLAN,
    });
    const attachments = getWorktreeAttachmentsDir(workspaceId, row.uuid);
    await mkdir(attachments, { recursive: true });
    await writeFile(path.join(attachments, 'attached.txt'), ATTACHED);
    expect(await keptByWorktree(workspaceId)).toEqual(CONTENT);
    return row;
  }
  const loseFolder = (
    row: WorktreeData,
    workspaceId = PROJECT,
  ): Promise<void> =>
    rm(checkoutOf(row, workspaceId), { recursive: true, force: true });
  async function remove(
    row: WorktreeData,
    request: Fields = DELETE,
    workspaceId = PROJECT,
  ): Promise<unknown> {
    const answer = await (workspaceId === MEMBERS ? archiveMembers : archive)(
      row,
      {
        expectedBranchName: row.branchName,
        deleteBranch: true,
        typedRefusal: true,
        ...request,
      },
    );
    await settleDetachedWork();
    return answer;
  }
  async function expectArchivedWithoutFolder(
    answer: unknown,
    workspaceId = PROJECT,
  ): Promise<void> {
    expect(answer).toEqual({
      status: 'archived',
      success: true,
      warnings: [expect.stringContaining('files were missing')],
    });
    expect(await rowIds(workspaceId)).toEqual([]);
    expect(await keptByArchive(workspaceId)).toEqual(CONTENT);
  }
  async function expectNothingLost(workspaceId = PROJECT): Promise<void> {
    expect(await keptByWorktree(workspaceId)).toEqual(CONTENT);
    expect(await archivedIds(workspaceId)).toEqual([]);
  }
  async function setRecordAside(workspaceId = PROJECT): Promise<void> {
    const { entries } = await listWorktreeRecovery(
      { workspaceId },
      describeWorktreeDiscard,
    );
    const diagnosis = entries[0]?.diagnosis;
    if (!diagnosis) throw new Error('Expected a record to set aside');
    const { operationId, revision } = diagnosis;
    expect(
      await setAsideWorktreeRecovery({ workspaceId, operationId, revision }),
    ).toMatchObject({ status: 'set-aside' });
  }
  async function restoreOnly(workspaceId = PROJECT): Promise<string> {
    const [kept] = await listArchivedContainerManifests(workspaceId);
    await restoreArchivedContainer(workspaceId, kept.id);
    await settleDetachedWork();
    const [row, ...others] = await readWorkspaceWorktrees(workspaceId);
    expect(others).toEqual([]);
    expect(await keptByWorktree(workspaceId)).toEqual(CONTENT);
    return checkoutOf(row, workspaceId);
  }
  const creating = (
    row: WorktreeData,
    state: 'pending' | 'recovery-required',
    phase: 'reserved' | 'git-setup' = 'git-setup',
  ): Partial<WorktreeData> => ({
    setupPhase: 'git-pending',
    creation: {
      operationId: 'creation',
      state,
      phase,
      checkouts: [{ repositoryPath: repo, checkoutPath: checkoutOf(row) }],
    },
  });
  const changeRow = (change: Partial<WorktreeData>): Promise<unknown> =>
    updateWorkspaceWorktrees(PROJECT, (rows) =>
      rows.map((row) => ({ ...row, ...change })),
    );

  it.each<
    [string, Fields, 'pending' | 'recovery-required' | undefined, string]
  >([
    ['Delete', DELETE, undefined, PROJECT],
    ['Delete while its setup runs', DELETE, 'pending', PROJECT],
    ['Delete after its setup stopped', DELETE, 'recovery-required', PROJECT],
    ['Archive', ARCHIVE, undefined, PROJECT],
    ['Delete with several repositories', DELETE, undefined, MEMBERS],
  ])(
    'keeps its chat, plan and attachment in an archive, and its branches, after %s',
    async (_, request, setup, workspaceId) => {
      const repos =
        workspaceId === MEMBERS ? Object.values(await addMembers()) : [repo];
      const row = await worktreeWithContent(workspaceId);
      await loseFolder(row, workspaceId);
      if (setup) await changeRow(creating(row, setup));
      await expectArchivedWithoutFolder(
        await remove(row, request, workspaceId),
        workspaceId,
      );
      const [kept] = await listArchivedContainerManifests(workspaceId);
      expect(kept.lockedAt !== undefined).toBe(request === ARCHIVE);
      for (const repoPath of repos)
        expect(hasBranch(repoPath, row.branchName)).toBe(true);
    },
  );

  async function refusedSinceFolderAppears(
    request: Fields,
  ): Promise<{ row: WorktreeData; expectNothingRemoved: () => Promise<void> }> {
    const row = await worktreeWithContent();
    const checkout = checkoutOf(row);
    await loseFolder(row);
    await changeRow(creating(row, 'pending'));
    const capture = archiveRecovery.prepareArchivedContainerRecovery;
    const appears = jest
      .spyOn(archiveRecovery, 'prepareArchivedContainerRecovery')
      .mockImplementationOnce(async (args) => {
        const captured = await capture(args);
        git(repo, ['worktree', 'prune']);
        git(repo, ['worktree', 'add', checkout, row.branchName]);
        await writeFile(path.join(checkout, 'new.txt'), 'NEW-WORK');
        return captured;
      });
    const refused = await remove(row, request);
    appears.mockRestore();
    await changeRow({ setupPhase: undefined, creation: undefined });
    expect(refused).toMatchObject({
      success: false,
      refusal: {
        reason: 'recovery-required',
        recovery: { actions: { setAside: { eligible: true } } },
      },
    });
    const expectNothingRemoved = async (): Promise<void> => {
      expect(await contentsOf(path.join(checkout, 'new.txt'))).toBe('NEW-WORK');
      await expectNothingLost();
    };
    await expectNothingRemoved();
    await setRecordAside();
    return { row, expectNothingRemoved };
  }

  it.each<[string, Fields, boolean]>([
    ['Delete', DELETE, true],
    ['Archive', ARCHIVE, true],
    ['Delete of files that Git cannot capture', DELETE, false],
  ])(
    'refuses %s when the folder appears meanwhile, and archives its files once the record is set aside',
    async (_, request, captured) => {
      const { row } = await refusedSinceFolderAppears(request);
      if (!captured) git(checkoutOf(row), ['add', '-N', 'new.txt']);
      expect(await remove(row, request)).toMatchObject({ success: true });
      expect(await rowIds()).toEqual([]);
      expect(await listArchivedContainerManifests(PROJECT)).toMatchObject([
        { version: captured ? 2 : 3 },
      ]);
      expect(existsSync(checkoutOf(row))).toBe(false);
      expect(await contentsOf(path.join(await restoreOnly(), 'new.txt'))).toBe(
        'NEW-WORK',
      );
    },
  );

  it('is not removed unless the copy of the stopped removal says there was no folder, and is there, checked and empty', async () => {
    const { row, expectNothingRemoved } =
      await refusedSinceFolderAppears(DELETE);
    const folder = getArchivedContainerDir(PROJECT, row.uuid);
    const record = path.join(folder, 'recovery.staged.json');
    const empty = await readFile(record, 'utf8');
    const copies = path.join(folder, 'recovery-files');
    const [copy] = await readdir(copies);
    const payload = path.join(copies, copy);
    const expectBlocked = async (content = empty): Promise<void> => {
      await writeFile(record, content);
      const files = await filesIn(folder);
      expect([content, await remove(row)]).toMatchObject([
        content,
        { success: false },
      ]);
      await expectNothingRemoved();
      expect(await filesIn(folder)).toEqual(files);
    };
    const changed = (from: string, to: string): string => {
      expect(empty).toContain(from);
      return empty.replace(from, to);
    };
    const digestNow = async (): Promise<string> =>
      String(
        await archivedGit.workspaceRootPayloadDigest({ rootPath: payload }),
      );
    const captured = '"phase": "captured"';
    await expectBlocked('not a record');
    await expectBlocked(changed(captured, '"phase": "verified"'));
    await expectBlocked(changed('"source": "absent"', '"source": "retained"'));
    await expectBlocked(
      changed(
        captured,
        `${captured}, "identity": { "dev": 1, "ino": 1, "birthtimeMs": 1 }`,
      ),
    );
    const away = path.join(root, 'copy-away');
    await rename(payload, away);
    await expectBlocked();
    await rename(away, payload);
    const digest = await digestNow();
    await expectBlocked(
      changed(
        digest,
        digest.replace(/^./, (first) => (first === '0' ? '1' : '0')),
      ),
    );
    const kept = path.join(payload, 'kept.txt');
    await writeFile(kept, 'KEPT');
    await expectBlocked();
    await expectBlocked(changed(digest, await digestNow()));
    expect(await contentsOf(kept)).toBe('KEPT');
  });

  it('is not removed while files that a failed copy left are beside the empty one, and they stay', async () => {
    const { row, expectNothingRemoved } =
      await refusedSinceFolderAppears(DELETE);
    const copies = path.join(
      getArchivedContainerDir(PROJECT, row.uuid),
      'recovery-files',
    );
    const [empty] = await readdir(copies);
    const digestOf = archivedGit.workspaceRootPayloadDigest;
    const changes = jest
      .spyOn(archivedGit, 'workspaceRootPayloadDigest')
      .mockImplementation(async (args) =>
        path.resolve(args.rootPath) === path.resolve(checkoutOf(row)) &&
        (await readdir(copies)).length > 1
          ? 'changed while it was copied'
          : digestOf(args),
      );
    const copyAgain = (): Promise<unknown> =>
      archiveRecovery.prepareArchivedContainerRecovery({
        projectId: PROJECT,
        worktreeId: row.uuid,
        worktree: row,
      });
    await expect(copyAgain()).rejects.toThrow('changed during recovery');
    changes.mockRestore();
    await expectNothingRemoved();
    const left = (await readdir(copies)).filter((name) => name !== empty);
    expect(left).toHaveLength(1);
    const file = path.join(copies, left[0], 'new.txt');
    expect(await contentsOf(file)).toBe('NEW-WORK');

    await loseFolder(row);
    const journal = await journalOf(row);
    effects.length = 0;
    expect(await remove(row)).toMatchObject({ success: false });
    expect(effects).toEqual([]);
    expect(await journalOf(row)).toEqual(journal);
    await expect(copyAgain()).rejects.toThrow('Files of a stopped archive');
    expect(await contentsOf(file)).toBe('NEW-WORK');
    await expectNothingLost();
  });

  it.each(layouts)(
    'of %s is not deleted when its folder comes back after the chats were copied, and is archived with all its work once the record is set aside',
    async (_, workspaceId) => {
      const checkouts =
        workspaceId === MEMBERS
          ? Object.entries(await addMembers()).map(([id, repository]) => ({
              folder: id === 'root' ? '' : `repos/${id}`,
              repository,
            }))
          : [{ folder: '', repository: repo }];
      const row = await worktreeWithContent(workspaceId);
      const dir = checkoutOf(row, workspaceId);
      const work = {
        'README.md': 'changed work\n',
        'only-local.txt': 'work of a commit that is only here\n',
        'untracked.txt': 'untracked work\n',
      };
      for (const { folder } of checkouts) {
        const place = path.join(dir, folder);
        await writeFile(
          path.join(place, 'only-local.txt'),
          work['only-local.txt'],
        );
        git(place, ['add', 'only-local.txt']);
        git(place, ['commit', '-q', '-m', 'only on the local branch']);
        await writeFile(path.join(place, 'README.md'), work['README.md']);
        await writeFile(
          path.join(place, 'untracked.txt'),
          work['untracked.txt'],
        );
      }
      const heads = (at: string): string[] =>
        checkouts.map(({ folder }) =>
          git(path.join(at, folder), ['rev-parse', 'HEAD']),
        );
      const branches = (): string[] =>
        checkouts.map(({ repository }) =>
          git(repository, ['rev-parse', `refs/heads/${row.branchName}`]),
        );
      const stateNow = async (): Promise<unknown> => ({
        files: await filesIn(dir),
        heads: heads(dir),
        branches: branches(),
        status: checkouts.map(({ folder }) =>
          git(path.join(dir, folder), ['status', '--porcelain']),
        ),
      });
      const commits = heads(dir);
      const before = await stateNow();
      const away = path.join(root, 'folder-away');
      await fs.cp(dir, away, { recursive: true, verbatimSymlinks: true });
      await loseFolder(row, workspaceId);

      const copy = archivedContainers.beginArchivedContainerCapture;
      const comesBack = jest
        .spyOn(archivedContainers, 'beginArchivedContainerCapture')
        .mockImplementationOnce(async (...args) => {
          const copied = await copy(...args);
          await rename(away, dir);
          return copied;
        });
      const message: unknown = expect.stringContaining(
        'needs manual recovery. Preserve',
      );
      for (const attempt of ['first', 'again']) {
        expect([attempt, await remove(row, DELETE, workspaceId)]).toMatchObject(
          [
            attempt,
            {
              success: false,
              refusal: {
                reason: 'recovery-required',
                message,
                recovery: {
                  actions: {
                    discard: { eligible: false },
                    retry: { eligible: false },
                    setAside: { eligible: true },
                  },
                },
              },
            },
          ],
        );
        expect(await stateNow()).toEqual(before);
        await expectNothingLost(workspaceId);
      }
      expect(comesBack).toHaveBeenCalledTimes(1);

      await setRecordAside(workspaceId);
      expect(await remove(row, DELETE, workspaceId)).toMatchObject({
        success: true,
      });
      expect(await rowIds(workspaceId)).toEqual([]);
      expect(await keptByArchive(workspaceId)).toEqual(CONTENT);
      expect(existsSync(dir)).toBe(false);
      for (const { repository } of checkouts)
        expect(hasBranch(repository, row.branchName)).toBe(false);
      expect(await listArchivedContainerManifests(workspaceId)).toMatchObject([
        { version: 2 },
      ]);
      const back = await restoreOnly(workspaceId);
      for (const { folder } of checkouts)
        for (const [name, text] of Object.entries(work))
          expect(await contentsOf(path.join(back, folder, name))).toBe(text);
      expect({ heads: heads(back), branches: branches() }).toEqual({
        heads: commits,
        branches: commits,
      });
    },
  );

  it.each(layouts)(
    'of %s that is deleted while its disk is away leaves the files alone when the disk is back, and can be restored',
    async (_, workspaceId) => {
      const repos =
        workspaceId === MEMBERS ? Object.values(await addMembers()) : [repo];
      const row = await worktreeWithContent(workspaceId);
      const dir = checkoutOf(row, workspaceId);
      await writeFile(path.join(dir, 'open-work.txt'), 'open work');
      const before = await filesIn(dir);
      const away = path.join(root, 'disk-away');
      await fs.cp(dir, away, { recursive: true, verbatimSymlinks: true });
      await loseFolder(row, workspaceId);
      await expectArchivedWithoutFolder(
        await remove(row, DELETE, workspaceId),
        workspaceId,
      );
      for (const repoPath of repos)
        expect(hasBranch(repoPath, row.branchName)).toBe(true);
      await rename(away, dir);
      await restoreOnly(workspaceId);
      expect(await filesIn(dir)).toEqual(before);
    },
  );

  it('loses nothing while the background service is away, and is archived by a second Delete when it is back', async () => {
    const row = await worktreeWithContent();
    await loseFolder(row);
    const away = jest
      .spyOn(
        jest.requireMock<typeof ArchiveStorage>(
          '../daemon-archive-storage-route',
        ),
        'requireArchivePublicationDaemon',
      )
      .mockRejectedValue(new Error('No service.'));
    expect(await remove(row)).toMatchObject({
      success: false,
      refusal: { recovery: { actions: { retry: { eligible: true } } } },
    });
    await expectNothingLost();
    away.mockRestore();
    await expectArchivedWithoutFolder(await remove(row));
    expect(hasBranch(repo, row.branchName)).toBe(true);
  });

  it('loses nothing while an older archive with the same ID is there', async () => {
    const row = await worktreeWithContent();
    await loseFolder(row);
    await expectArchivedWithoutFolder(await remove(row));
    const older = await filesIn(getArchivedContainerDir(PROJECT, row.uuid));
    const later = {
      ...row,
      createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
    };
    await updateWorkspaceWorktrees(PROJECT, () => [later], {
      restoreWorktrees: [later],
    });
    await createTrackedPlan({
      projectId: PROJECT,
      worktreeId: row.uuid,
      id: 'plan-later',
      source: 'claude',
      content: PLAN,
    });
    const reasons = jest.spyOn(archiveFailures, 'recordArchiveRefusal');
    expect(await remove(later)).toMatchObject({
      success: false,
      refusal: { reason: 'recovery-required' },
    });
    expect(reasons.mock.calls.map(([error]) => String(error))).toEqual([
      expect.stringContaining('this worktree id already exists'),
    ]);
    expect(
      await filesIn(getArchivedContainerDir(PROJECT, row.uuid)),
    ).toMatchObject(older);
    expect(await rowIds()).toEqual([row.uuid]);
    expect(await listTrackedPlans(PROJECT, row.uuid)).toMatchObject([
      { id: 'plan-later', content: PLAN },
    ]);
    expect(await archivedIds()).toEqual([row.uuid]);
    expect(hasBranch(repo, row.branchName)).toBe(true);
  });

  describe('or cannot be read when the app starts', () => {
    async function worktreeWithWork(): Promise<{
      row: WorktreeData;
      checkout: string;
      away: string;
    }> {
      const row = await worktreeWithContent();
      const checkout = checkoutOf(row);
      await writeFile(path.join(checkout, '.gitignore'), '.env\n');
      await writeFile(path.join(checkout, '.env'), 'only copy');
      await writeWorktreeSummarySnapshot(PROJECT, row.uuid, {
        title: 'Kept summary',
        description: 'What the worktree does',
        highlights: ['One'],
        generatedAt: row.createdAt,
        turnCountAtGeneration: 1,
        lastFullRefreshAt: row.createdAt,
        lastFullRefreshTurnCount: 1,
      });
      return { row, checkout, away: path.join(root, 'checkout-away') };
    }
    async function start(times = 1): Promise<void> {
      for (let count = 0; count < times; count += 1) {
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
      }
    }
    async function expectStillThere(row: WorktreeData): Promise<void> {
      await expectNothingLost();
      expect(await rowIds()).toEqual([row.uuid]);
      expect(await readWorktreeSummary(PROJECT, row.uuid)).toMatchObject({
        title: 'Kept summary',
      });
    }

    it('stays unchanged in the list at every start, and works when the folder is back', async () => {
      const { row, checkout, away } = await worktreeWithWork();
      const rows = await readWorkspaceWorktrees(PROJECT);
      const checkouts = path.dirname(checkout);
      for (const [from, to] of [
        [checkout, away],
        [checkouts, away],
      ]) {
        await rename(from, to);
        await start(3);
        await expectStillThere(row);
        expect(await readWorkspaceWorktrees(PROJECT)).toEqual(rows);
        await rename(to, from);
      }
      await chmod(checkouts, 0o000);
      await start().finally(() => chmod(checkouts, 0o755));
      await start();
      await expectStillThere(row);
      expect(await readWorkspaceWorktrees(PROJECT)).toEqual(rows);
      expect(await contentsOf(path.join(checkout, '.env'))).toBe('only copy');
      expect(git(checkout, ['status', '--porcelain'])).toContain('.gitignore');
    });

    it('stays in the list when only one of its several repositories is missing', async () => {
      await addMembers();
      const row = await createWorktree('start/member', MEMBERS);
      const rows = await readWorkspaceWorktrees(MEMBERS);
      const member = (id: string): string =>
        path.join(checkoutOf(row, MEMBERS), 'repos', id);
      await rename(member('api'), path.join(root, 'api-away'));
      await start();
      expect(await readWorkspaceWorktrees(MEMBERS)).toEqual(rows);
      expect(existsSync(member('web'))).toBe(true);
      expect(await archivedIds(MEMBERS)).toEqual([]);
    });

    it.each([
      ['its folder is missing', false],
      ['Git does not list its folder', true],
    ])(
      'made by an older version and unfinished asks for a review and keeps everything when %s',
      async (_, unlisted) => {
        const { row, checkout, away } = await worktreeWithWork();
        await changeRow({ setupPhase: 'git-pending', creation: undefined });
        const [{ setupPhase, ...entry }] =
          await readWorkspaceWorktrees(PROJECT);
        expect(setupPhase).toBe('git-pending');
        await rename(checkout, away);
        if (unlisted) {
          git(repo, ['worktree', 'prune']);
          await rename(away, checkout);
        }
        for (let count = 0; count < 2; count += 1) {
          await start();
          await expectStillThere(row);
          const now = await rowOf(row.uuid);
          expect(now.healthIssue).toMatchObject({ status: 'broken' });
          expect(now).toEqual({
            ...entry,
            splitRecoveryRequired: true,
            healthIssue: now.healthIssue,
          });
        }
        expect(
          await contentsOf(path.join(unlisted ? checkout : away, '.env')),
        ).toBe('only copy');
      },
    );

    it('stays in the list when its creation or its split did not finish', async () => {
      const { row, checkout, away } = await worktreeWithWork();
      await rename(checkout, away);
      await changeRow({ splitRecoveryRequired: true });
      await start();
      await expectStillThere(row);

      await changeRow({
        splitRecoveryRequired: undefined,
        healthIssue: undefined,
        ...creating(row, 'pending', 'reserved'),
      });
      const reserved = await rowOf(row.uuid);
      expect(reserved.creation).toMatchObject({ state: 'pending' });
      await start();
      await expectStillThere(row);
      const now = await rowOf(row.uuid);
      expect(now.healthIssue).toMatchObject({ status: 'broken' });
      expect(now).toEqual({
        ...reserved,
        creation: { ...reserved.creation, state: 'recovery-required' },
        healthIssue: now.healthIssue,
      });
    });
  });
});

describe('a Git registration that has no worktree in the list and no folder', () => {
  const service = useServiceChats();
  const listed = (): string[] =>
    git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .slice(1)
      .map((line) => path.basename(line))
      .sort();
  async function abandon(name: string, branch = true): Promise<string> {
    const folder = getWorktreeDir(PROJECT, name);
    await mkdir(path.dirname(folder), { recursive: true });
    git(repo, [
      'worktree',
      'add',
      ...(branch ? ['-B', `work/${name}`] : ['--detach']),
      folder,
      'main',
    ]);
    const real = await realpath(folder);
    await rm(folder, { recursive: true });
    return real;
  }
  async function start(): Promise<void> {
    await reconcileGitPendingWorktrees();
    await settleDetachedWork();
  }
  async function askedByWorkflow(branch: string): Promise<unknown> {
    const answer = await runCreateWorktreeHostAction(
      {
        projectId: PROJECT,
        branch: { kind: 'existing', name: branch },
        repair: false,
        setup: 'skip',
      },
      {
        executionId: 'execution',
        jobId: 'job',
        stepId: 'step',
        attempt: 1,
        iteration: 0,
        idempotencyKey: `step-${path.basename(root)}`,
      },
      {
        assertTargetOwner: () => Promise.resolve(),
        getWindow: () => null,
      },
      new AbortController().signal,
      {
        deadlineAt: Date.now() + 60_000,
        artifactsDir: path.join(root, 'step'),
        registerTimeoutFinalizer: () => undefined,
      },
    );
    await settleDetachedWork();
    return answer.status === 'failure' ? answer.error : 'made';
  }

  it('stays at every start and when a person or a workflow asks for its branch, which is refused', async () => {
    const folder = await abandon('one');
    await abandon('two', false);
    const asked = (): Promise<string> =>
      rejectionOf(
        invoke(IPC_CHANNELS.worktreeCreate, {
          projectId: PROJECT,
          existingBranch: 'work/one',
        }),
      );
    for (let count = 0; count < 3; count += 1) await start();
    const inUse = 'Another worktree has this branch checked out';
    expect(await asked()).toContain(inUse);
    expect(await askedByWorkflow('work/one')).toContain(
      `Branch "work/one" is already checked out at ${folder}`,
    );
    expect(listed()).toEqual(['one', 'two']);

    await rm(path.dirname(folder), { recursive: true });
    await start();
    expect(await asked()).toContain(inUse);
    expect(listed()).toEqual(['one', 'two']);
    expect(await rowIds()).toEqual([]);
  });

  it('is named in the project settings with its branch and folder and what to do, but no command', async () => {
    const folder = await abandon('one');
    const read = createWorkspaceReadinessReader({
      dataRoot: await realpath(getDataDir()),
      canopyJson: desktopSharedCanopyJsonSource,
      normalizer: desktopSharedWorkspaceConfigNormalizer,
      normalizeHookInputMap: desktopSharedHookNormalizer,
      worktreeList: (repository) =>
        Promise.resolve(git(repository, ['worktree', 'list', '--porcelain'])),
      instructionFiles: NODE_INSTRUCTION_FILE_READS,
      brand: {
        displayName: 'Canopy',
        internalName: 'canopy',
        configFileName: 'canopy.json',
      },
      platform: 'linux',
    });
    const said = async (): Promise<string> => {
      const { issues } = await read({
        workspaceId: PROJECT,
        claudeCompatRequired: false,
        bindOrganizationHooks: false,
      });
      return issues
        .filter(({ recovery }) => recovery?.checkoutPath === folder)
        .map(({ title, message }) => `${title}. ${message}`)
        .join();
    };
    const text = await said();
    expect(text).toContain(`work/one: ${folder}.`);
    expect(text).toContain('If its folder is missing, put the folder back');
    expect(text).toContain("remove the entry from Git's worktree list");
    expect(text).not.toMatch(/git -C|worktree remove/);
    await mkdir(folder);
    expect(await said()).toBe(text);
  });

  it.each([
    ['a branch of its own', { branchName: 'work/restored' }],
    ['the branch with the name of the worktree', {}],
  ])(
    'stays when an archive that had its branch is restored, which takes a name with a suffix (%s)',
    async (_, requested: { branchName?: string }) => {
      expect(service().repository).toBeDefined();
      const created = fieldsOf(
        await invoke(IPC_CHANNELS.worktreeCreate, {
          projectId: PROJECT,
          ...requested,
        }),
      );
      await settleDetachedWork();
      const row = await rowOf(String(created.id));
      await archive(row);
      const [kept] = await listArchivedContainerManifests(PROJECT);
      expect(kept.branchName).toBe(requested.branchName);
      const folder = getWorktreeDir(PROJECT, 'one');
      git(repo, ['worktree', 'add', '-B', row.branchName, folder, 'main']);
      await rm(folder, { recursive: true });

      const { warnings } = await restoreArchivedContainer(PROJECT, kept.id);
      await settleDetachedWork();
      const [restored] = await readWorkspaceWorktrees(PROJECT);
      expect(git(checkoutOf(restored), ['branch', '--show-current'])).toBe(
        `${row.branchName}-2`,
      );
      expect(warnings.join()).toContain(
        `Local branch "${row.branchName}" could not be reused because it is already checked out in another Git worktree;`,
      );
      expect(listed()).toContain('one');
    },
  );
});

describe('a refused archive in a released build, which hides raw errors', () => {
  const { title } = getAppErrorDefinition('app.unexpected').copy;
  const appErrorOf = async (answer: Promise<unknown>): Promise<unknown> =>
    fieldsOf(JSON.parse(await rejectionOf(answer))).appError;
  function expectOwnWords(answer: unknown): void {
    const shown = archiveRefusalOutcome(answer);
    expect(shown?.kind).toBe('fail');
    expect([
      title,
      archiveRefusalOutcome({ refusal: {} })?.message,
    ]).not.toContain(shown?.message);
  }
  beforeEach(() => {
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(false);
  });

  it('says that another action still runs, also when it runs the teardown itself', async () => {
    const row = await createWorktree();
    let release = (): void => {};
    let other: Promise<void> | undefined;
    await new Promise<void>((started) => {
      other = withWorkspaceTargetAutoArchiveLease(PROJECT, row.uuid, () => {
        started();
        return new Promise<void>((done) => {
          release = done;
        });
      });
    });
    const answer = await archive(row, {
      runTeardown: true,
      typedRefusal: true,
    });
    expect(answer).toMatchObject({
      success: false,
      refusal: { reason: 'busy' },
    });
    expectOwnWords(answer);
    await expectUntouched(row);
    release();
    await other;
  });

  it.each([
    ['the window', { deleteWithoutRetentionIfMissing: true }],
    ['Remote Control', { lockAfterArchive: false }],
    ['the app with its teardown', { runTeardown: true }],
  ])(
    'says that file changes could not be paused, for an order of %s',
    async (_, fields) => {
      const row = await createWorktree();
      const undo = setWorkspaceTargetHoldConfirmer(() =>
        Promise.reject(
          classifyError(
            new Error('private detail'),
            'external.service_unavailable',
          ),
        ),
      );
      const order = (more: Fields = {}): Promise<unknown> =>
        archive(row, {
          repoPath: repo,
          remainingWorktreeOrder: [],
          expectedRemainingWorktreeOrder: [],
          ...fields,
          ...more,
        });
      try {
        const plain = await appErrorOf(order());
        const answer = await order({ typedRefusal: true });
        expect(plain).toMatchObject({ code: 'external.service_unavailable' });
        const message: unknown = expect.stringContaining(
          "file changes couldn't be paused",
        );
        expect(answer).toMatchObject({
          success: false,
          refusal: { reason: 'busy', message },
        });
        expect(JSON.stringify([answer, plain])).not.toContain('private detail');
      } finally {
        undo();
      }
      expect(existsSync(checkoutOf(row))).toBe(true);
      expect(await order({ runTeardown: false })).toMatchObject({
        success: true,
      });
    },
  );

  it('says that the worktree changed, without a path, and only general words for a defect', async () => {
    const row = await createWorktree();
    const look = await describeWorktreeDiscard(PROJECT, row.uuid);
    expect(look).toMatchObject({
      status: 'refused',
      sources: [{ path: repo, state: 'available' }],
    });
    const earlier = { expectedCreatedAt: '2026-01-01T00:00:00.000Z' };
    const answer = await archive(row, { ...earlier, typedRefusal: true });
    expect(answer).toMatchObject({
      success: false,
      refusal: { reason: 'not-found', discard: { sources: [] } },
    });
    expectOwnWords(answer);
    expect(JSON.stringify(answer)).not.toContain(root);
    const general = { code: 'app.unexpected', copy: { title } };
    expect(await appErrorOf(archive(row, earlier))).toMatchObject(general);

    jest
      .spyOn(worktreeService, 'archiveSingleRepoWorktree')
      .mockRejectedValue(new Error('private detail'));
    const defect = await appErrorOf(archive(row, { typedRefusal: true }));
    expect(defect).toMatchObject(general);
    expect(JSON.stringify(defect)).not.toContain('private detail');
    await expectUntouched(row);
  });
});

describe('an archive whose Git capture fails', () => {
  const RECOVERY = {
    success: false,
    refusal: {
      reason: 'recovery-required',
      message:
        'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.',
      recovery: {
        evidence: {
          kind: 'journal',
          operation: 'worktree-archive',
          attribution: 'subject',
        },
        stoppingPoint: { phase: 'git-capture' },
      },
    },
  };
  let beforeCapture: () => Promise<void>;

  beforeEach(() => {
    beforeCapture = (): Promise<void> => Promise.resolve();
    jest
      .spyOn(engine, 'executeArchiveIoRequest')
      .mockImplementation(async (request, signal, hooks) => {
        if (request.type !== 'capture-git')
          return runArchiveIo(request, signal, hooks);
        await beforeCapture();
        throw new Error('capture failed at /private/tmp/checkout');
      });
  });

  it.each([true, false])(
    'keeps the checkout and offers recovery without a host path to a caller that can show it (%s)',
    async (typedRefusal) => {
      const row = await createWorktree();
      const answer = archive(row, { typedRefusal });
      if (typedRefusal) expect(await answer).toMatchObject(RECOVERY);
      else expect(await rejectionOf(answer)).toContain('capture failed');
      expect(await journalOf(row)).toMatchObject({
        state: 'recovery-required',
      });
      expect(existsSync(checkoutOf(row))).toBe(true);
    },
  );

  it('offers no recovery and writes no journal while a retry owns it, and offers it again once the retry stops', async () => {
    const row = await createWorktree();
    const service = (): ReturnType<typeof archiveSingleRepoWorktree> =>
      archiveSingleRepoWorktree({
        workspaceId: PROJECT,
        worktreeId: row.uuid,
        repoPath: repo,
      });
    const answer = (
      run: typeof service,
    ): ReturnType<typeof withTypedArchiveRefusal> =>
      withTypedArchiveRefusal(
        {
          typedRefusal: true,
          workspaceId: PROJECT,
          worktreeId: row.uuid,
          intent: 'archive',
        },
        run,
      );
    const journals = async (): Promise<unknown> => {
      const dir = getW5DestructiveLifecycleDir();
      const names = await readdir(dir);
      return Promise.all(
        names.map(async (name) => [
          name,
          await contentsOf(path.join(dir, name)),
        ]),
      );
    };
    let stopRetry = (): void => {};
    let retry: Promise<string> | undefined;
    let whileRetrying: unknown;

    expect(
      await rejectionOf(
        answer(() =>
          service().catch(async (error: unknown) => {
            await new Promise<void>((entered) => {
              beforeCapture = (): Promise<void> => {
                entered();
                return new Promise((resolve) => {
                  stopRetry = resolve;
                });
              };
              retry = rejectionOf(service());
            });
            whileRetrying = await journals();
            throw error;
          }),
        ),
      ),
    ).toContain('capture failed');
    expect(await journals()).toEqual(whileRetrying);
    expect(await journalOf(row)).toMatchObject({ state: 'active' });

    beforeCapture = (): Promise<void> => Promise.resolve();
    stopRetry();
    expect(await retry).toContain('capture failed');
    expect(await answer(service)).toMatchObject(RECOVERY);
    expect(existsSync(checkoutOf(row))).toBe(true);
  });
});

describe('the watchers of a worktree whose archive fails', () => {
  const store = jest.requireMock<typeof WatcherStoreRoute>(
    '../daemon-watcher-store-route',
  );
  const watchers = getAppAdvisorWatcherService();
  const FENCED = 'This scope is being removed or archived.';
  const readFailure = new Error('Rollback read failed.');

  const wakeup = (
    row: WorktreeData,
    toolUseId: string,
  ): Promise<AppAdvisorWatcherSummary> =>
    watchers.createLocalWatcher(
      {
        kind: 'scheduled_wakeup',
        delaySeconds: toolUseId === 'existing' ? 1800 : 3600,
        scheduledFor: '',
      },
      { projectId: PROJECT, worktreeId: row.uuid, chatId: 'fence-chat' },
      toolUseId,
      { chatTurn: true },
    );
  const listed = async (row: WorktreeData): Promise<string[]> =>
    (
      await watchers.list({
        projectId: PROJECT,
        worktreeId: row.uuid,
        chatId: 'fence-chat',
      })
    ).map(({ id }) => id);

  async function expectRestored(
    row: WorktreeData,
    existing: AppAdvisorWatcherSummary,
  ): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (!(await listed(row)).length && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await listed(row)).toEqual([existing.id]);
    await expect(wakeup(row, 'after')).resolves.toBeDefined();
  }

  function loseCommitReply(failure: Error, lost = (): void => {}): void {
    const commit = store.commitWatcherStore;
    jest
      .spyOn(store, 'commitWatcherStore')
      .mockImplementationOnce(async (...args) => {
        await commit(...args);
        lost();
        throw failure;
      });
  }

  function failRollbackRead(): jest.SpyInstance {
    const lower = watchers.releaseLocalScopeFence.bind(watchers);
    return jest
      .spyOn(watchers, 'releaseLocalScopeFence')
      .mockImplementationOnce((...args) => {
        jest
          .spyOn(store, 'readWatcherStore')
          .mockRejectedValueOnce(readFailure);
        return lower(...args);
      });
  }

  async function expectCoreArchiveFails(
    layout: string,
    row: WorktreeData,
    failure: Error,
  ): Promise<void> {
    const removes = jest.fn();
    const abandoned = jest.fn();
    const target = { workspaceId: PROJECT, worktreeId: row.uuid };
    const ports = {
      steps: {
        step: (_phase: string, run: () => Promise<unknown>): Promise<unknown> =>
          run(),
      },
      capture: {},
      host: {
        normalizeError: (error: unknown): unknown => error,
        markSetupCancellation: (): void => undefined,
        abandonSetupCancellation: abandoned,
        setPhase: (): void => undefined,
        drainLiveState: (): Promise<void> => Promise.resolve(),
        prepare: (): Promise<object> => Promise.resolve({ context: {} }),
        deleteBranchOnArchive: (): Promise<boolean> => Promise.resolve(false),
        cancelWatcherScope: (): Promise<void> =>
          watchers.cancelLocalScope(PROJECT, row.uuid),
        releaseWatcherFence: (
          _target: unknown,
          options?: { retryOnFailure: true },
        ): Promise<void> =>
          watchers.releaseLocalScopeFence(PROJECT, row.uuid, options),
        captureDeletionUsage: removes,
        turnDiffRepos: removes,
        verifyWriters: removes,
      },
    };
    const request = {
      ...target,
      containerId: 'fence',
      host: {},
      row: null,
      expectedCreatedAt: row.createdAt,
    };
    await expect(
      runAsLocalFenceHolder(() =>
        layout === 'one repository'
          ? archiveSingleRepoWorktreeInCore(
              standIn<Parameters<typeof archiveSingleRepoWorktreeInCore>[0]>(
                ports,
              ),
              request,
            )
          : archiveMultiRepoWorktreeInCore(
              standIn<Parameters<typeof archiveMultiRepoWorktreeInCore>[0]>(
                ports,
              ),
              request,
            ),
      ),
    ).rejects.toBe(failure);
    expect(removes).not.toHaveBeenCalled();
    expect(abandoned.mock.calls).toEqual([
      [{ ...target, createdAt: row.createdAt }],
    ]);
  }

  beforeEach(() => {
    jest
      .spyOn(backgroundContext, 'backgroundExecutionContextEnabled')
      .mockReturnValue(false);
  });

  async function startWatchers(): Promise<void> {
    watchers.configure(
      {
        getMainWindow: () => null,
        getAppAdvisorWindow: () => null,
        ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
        sendAppAdvisorWindowCommand: () => undefined,
        sendChatWindowCommand: () => false,
        deliverWatcherMessage: () =>
          Promise.reject(new Error('Unexpected delivery.')),
      },
      { deferStartupRecovery: true },
    );
    await watchers.reconcileAtStartup();
  }

  afterEach(async () => {
    watchers.shutdown();
    await watchers.drain();
  });

  it('are kept when a paired device deleting one is unpaired before the first write', async () => {
    const row = await createWorktree();
    const { id } = await wakeup(row, 'existing');
    jest.spyOn(watchers, 'configure').mockImplementation(() => undefined);
    jest
      .spyOn(store, 'serveWatcherControlRequests')
      .mockImplementation(() => undefined);
    const unused = (): never => {
      throw new Error('Deleting a watcher asked for another window action.');
    };
    registerAppAdvisorWatcherHandlers({
      getMainWindow: () => null,
      getAppAdvisorWindow: () => null,
      openAppAdvisorWorkflowDraft: unused,
      openNewBotSetup: unused,
      openAppAdvisorWindow: unused,
      ensureAppAdvisorWindow: unused,
      closeAppAdvisorWindow: unused,
      toggleAppAdvisorWindow: unused,
      getAppAdvisorWindowState: unused,
      markAppAdvisorWindowRendererReady: unused,
      setAppAdvisorFloatingSize: unused,
      setAppAdvisorDock: unused,
      sendAppAdvisorWindowCommand: unused,
      sendChatWindowCommand: unused,
      notifyStartupUnlocked: unused,
    });
    const remove = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.appAdvisorWatcherDelete, { watcherId: id });
    pairedOnArrivalOnly();
    expect(await remove()).toEqual({
      ok: false,
      error: 'The paired session no longer authorizes this change.',
    });
    expect(await listed(row)).toEqual([id]);

    jest.mocked(bridgeWindow.remoteBridgeCommitGuard).mockRestore();
    expect(await remove()).toEqual({ ok: true });
    expect(await listed(row)).toEqual([]);
  });

  it('may schedule again at once when the archive could not read them', async () => {
    const row = await createWorktree();
    await watchers.cancelLocalScope(PROJECT, row.uuid);
    await expect(wakeup(row, 'fenced')).rejects.toThrow(FENCED);
    await watchers.releaseLocalScopeFence(PROJECT, row.uuid);

    const failure = new Error('The service is away.');
    jest.spyOn(store, 'readWatcherStore').mockRejectedValueOnce(failure);
    await expectCoreArchiveFails('one repository', row, failure);
    await expect(wakeup(row, 'after')).resolves.toBeDefined();
  });

  it.each([
    ['one repository', 'the service reconnects'],
    [
      'several repositories',
      'the service reconnects during an earlier recovery',
    ],
  ])(
    'are back for %s once %s, after both the archive and undoing it failed',
    async (layout, when) => {
      const row = await createWorktree();
      const existing = await wakeup(row, 'existing');
      const health = daemonHealth.createElectronDaemonHealth({
        warn: jest.fn(),
        info: jest.fn(),
      });
      health.setConsumerEnabled('pipelines', true);
      jest
        .spyOn(daemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue(health);
      await startWatchers();
      let finishEarlier = (): void => {};
      try {
        const earlier = when !== 'the service reconnects';
        if (earlier) {
          const resume =
            watchers.resumeHeldChatWatcherDeliveries.bind(watchers);
          await new Promise<void>((entered) => {
            jest
              .spyOn(watchers, 'resumeHeldChatWatcherDeliveries')
              .mockImplementation(async () => {
                entered();
                await new Promise<void>((resolve) => {
                  finishEarlier = resolve;
                });
                await resume();
              });
            health.observe({ kind: 'unreachable', reason: 'host_unavailable' });
            health.observe({ kind: 'reached' });
          });
        }
        const failure = new Error('Disconnected during cancellation.');
        loseCommitReply(failure, () => health.observe({ kind: 'lost' }));
        const release = failRollbackRead();
        await expectCoreArchiveFails(layout, row, failure);
        await expect(release.mock.results[0]?.value).rejects.toBe(readFailure);
        await expect(wakeup(row, 'blocked')).rejects.toThrow(FENCED);
        expect(await listed(row)).toEqual([]);

        health.observe({ kind: 'reached' });
        if (earlier) {
          await watchers.drain();
          expect(await listed(row)).toEqual([]);
          finishEarlier();
        }
        await expectRestored(row, existing);
      } finally {
        finishEarlier();
        health.stop();
      }
    },
  );

  it.each(['cancelling the watchers', 'the Git capture'])(
    'are back after the archive fails at %s, which is the error the user sees, and undoing it fails too',
    async (stage) => {
      const row = await createWorktree();
      const existing = await wakeup(row, 'existing');
      await startWatchers();
      const failure = new Error(`Failed at ${stage}.`);
      if (stage === 'the Git capture')
        setArchivedContainerGitIoExecutorForTests(() =>
          Promise.reject(failure),
        );
      else loseCommitReply(failure);
      const release = failRollbackRead();

      expect(
        await rejectionOf(
          archiveSingleRepoWorktree({
            workspaceId: PROJECT,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
          }),
        ),
      ).toContain(failure.message);
      await expect(release.mock.results[0]?.value).rejects.toBe(readFailure);
      expect(existsSync(checkoutOf(row))).toBe(true);
      expect(await rowIds()).toContain(row.uuid);
      await expectRestored(row, existing);
    },
  );
});

const ORCHESTRATOR = {
  projectId: 'app-advisor',
  worktreeId: 'entry',
  chatId: 'orchestrator-chat',
};
type ArmRequest = Parameters<typeof setWorkEntryAutoDeleteFromAgent>[0];

const arm = (
  row: WorktreeData,
  options: Partial<ArmRequest> = {},
): ReturnType<typeof setWorkEntryAutoDeleteFromAgent> => {
  const { chatId, ...chatScope } = ORCHESTRATOR;
  return setWorkEntryAutoDeleteFromAgent({
    workspaceId: PROJECT,
    targetId: row.uuid,
    chatId,
    chatScope,
    enabled: true,
    archive: true,
    ...options,
  });
};
const disarmByUser = (row: WorktreeData): Promise<boolean> =>
  disarmWorkEntryAutoDeleteByUser({
    workspaceId: PROJECT,
    targetId: row.uuid,
  });
const TURN_OFF = { enabled: false, archive: undefined };
const says = (message: string, ok = true): Fields => ({
  ok,
  message: containing(message),
});
const ARCHIVED_NOW = says('was archived now');

const setPreference = (
  key: 'deleteBranchOnArchive' | 'archiveOnMerge',
  value: boolean,
): Promise<unknown> =>
  preferencesStore.updatePreferencesFile((prefs) => ({
    ...prefs,
    [key]: value,
  }));

function onBusyRead(read: () => boolean): void {
  const real = autoArchive.workspaceTargetBusyReasons;
  jest
    .spyOn(autoArchive, 'workspaceTargetBusyReasons')
    .mockImplementation((...args) =>
      read() ? Promise.resolve(['watcher']) : real(...args),
    );
}

function onBranchRead(effect: () => void): void {
  const real = autoArchiveBranches.readAutoArchiveBranches;
  jest
    .spyOn(autoArchiveBranches, 'readAutoArchiveBranches')
    .mockImplementation((...args) => {
      effect();
      return real(...args);
    });
}

function onArmsWritten(effect: () => void): void {
  const guard = botEntryGuard.guardBotStorage;
  const file = getWorkspaceWorkEntryAutoDeleteFilePath(PROJECT);
  jest
    .spyOn(botEntryGuard, 'guardBotStorage')
    .mockImplementation(async (...args) => {
      await guard(...args);
      if (args[1].includes(file)) effect();
    });
}

function publishedArms(): unknown[] {
  const published: unknown[] = [];
  jest
    .spyOn(windowSend, 'sendToAllWindows')
    .mockImplementation((channel, payload) => {
      if (channel === IPC_CHANNELS.workEntryAutoDeleteChanged)
        published.push(payload);
    });
  return published;
}

describe('an agent asking to archive a worktree once it is idle', () => {
  it('archives an idle one now, says so, and shows it leaving though nothing stays armed', async () => {
    const row = await createWorktree();
    const published = publishedArms();
    expect(await arm(row)).toEqual(ARCHIVED_NOW);
    expect(published).toContainEqual({
      workspaceId: PROJECT,
      targets: {
        [row.uuid]: { mode: 'archive', state: 'armed', removing: true },
      },
      attention: something(),
    });
    expect(published.at(-1)).toMatchObject({ targets: {} });
    expect(existsSync(checkoutOf(row))).toBe(false);
    expect(await archivedIds()).toEqual([row.uuid]);
    expect(await readArms(PROJECT)).toEqual([]);
  });

  interface Moment {
    cancel: () => void;
    state: { busy: boolean; onRead: () => void };
    row: WorktreeData;
  }

  it.each<
    [
      string,
      'nothing' | 'an earlier request',
      (moment: Moment) => void,
      Partial<ArmRequest>?,
    ]
  >([
    [
      'while it checks for work',
      'nothing',
      ({ state, cancel }): void => {
        state.onRead = cancel;
      },
    ],
    [
      'after it found no work',
      'nothing',
      ({ cancel }): void => onBranchRead(cancel),
    ],
    [
      'while the request is written',
      'nothing',
      ({ state, cancel }): void => {
        state.busy = true;
        onArmsWritten(cancel);
      },
    ],
    [
      'before its second check finds new work',
      'an earlier request',
      ({ state, cancel }): void => {
        let reads = 0;
        state.onRead = (): void => {
          reads += 1;
          if (reads < 2) return;
          cancel();
          state.busy = true;
        };
      },
    ],
    [
      'before its last check finds new work',
      'an earlier request',
      ({ state, cancel }): void =>
        onBranchRead(() => {
          cancel();
          state.busy = true;
        }),
    ],
    [
      'before it asks about an unmerged branch',
      'an earlier request',
      ({ row, cancel }): void => {
        git(checkoutOf(row), ['commit', '-q', '--allow-empty', '-m', 'wip']);
        onBranchRead(cancel);
      },
    ],
    [
      'just before the removal starts',
      'an earlier request',
      ({ state, cancel }): void => {
        let readsLeft = Infinity;
        onBranchRead(() => {
          readsLeft = 2;
        });
        state.onRead = (): void => {
          readsLeft -= 1;
          if (readsLeft === 0) cancel();
        };
      },
    ],
    [
      'while it clears a request whose worktree is already gone',
      'an earlier request',
      ({ cancel }): void => {
        jest.spyOn(autoArchive, 'inspectAutoDeleteRecovery').mockResolvedValue({
          obsolete: true,
          recoveringQuarantine: false,
          recovery: null,
          generations: [],
        });
        onArmsWritten(cancel);
      },
    ],
    [
      'before it turns the request off',
      'an earlier request',
      ({ cancel }): void => cancel(),
      TURN_OFF,
    ],
    [
      'while turning the request off is written',
      'an earlier request',
      ({ cancel }): void => onArmsWritten(cancel),
      TURN_OFF,
    ],
  ])(
    'removes nothing when it is cancelled %s, and leaves %s in place',
    async (_, earlier, at, options = {}) => {
      await setPreference('deleteBranchOnArchive', true);
      const row = await createWorktree();
      const state = { busy: true, onRead: (): void => {} };
      onBusyRead(() => {
        state.onRead();
        return state.busy;
      });
      if (earlier !== 'nothing')
        expect(await arm(row, { archive: false })).toEqual(
          says('Waiting for:'),
        );
      const armed = await readArms(PROJECT);
      expect(armed).toMatchObject(
        earlier === 'nothing' ? [] : [{ mode: 'delete', state: 'armed' }],
      );
      state.busy = false;
      const controller = new AbortController();
      at({ cancel: () => controller.abort(), state, row });
      const published = publishedArms();

      await expect(
        arm(row, { ...options, signal: controller.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(await readArms(PROJECT)).toEqual(armed);
      expect(published).toEqual([]);
      await expectKept(row);
    },
  );

  it('removes nothing when its connection drops halfway through the call', async () => {
    const row = await createWorktree();
    const real = autoArchive.workspaceTargetBusyReasons;
    let release = (): void => {};
    let reached = (): void => {};
    const atBusyRead = new Promise<void>((resolve) => {
      reached = resolve;
    });
    jest
      .spyOn(autoArchive, 'workspaceTargetBusyReasons')
      .mockImplementation(async (...args) => {
        await new Promise<void>((resolve) => {
          release = resolve;
          reached();
        });
        return real(...args);
      });
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, '127.0.0.1', resolve));
    const address = free.address();
    await new Promise((resolve) => free.close(resolve));
    const service = new McpHttpProxyService();
    await service.ensureStarted(
      typeof address === 'object' && address ? address.port : 0,
    );
    const turn = new AbortController();
    jest.spyOn(hostedTurns, 'mainHostedTurnInputs').mockReturnValue([
      {
        ...ORCHESTRATOR,
        userMessageId: 'asked',
        text: 'Archive it once it is idle',
        initiationSource: 'user',
      },
    ]);
    try {
      const base = canopyRouteFixtures().find(
        ({ sessionKey }) => sessionKey === 'k-advisor-claude',
      );
      if (!base) throw new Error('No Orchestrator route fixture.');
      const route: CanopyWorktreeSessionRoute = {
        ...base,
        ...ORCHESTRATOR,
        sessionKey: 'k-arm-drop',
        turnSignal: turn.signal,
        appAdvisorRuntime: standIn<
          NonNullable<CanopyWorktreeSessionRoute['appAdvisorRuntime']>
        >({
          rememberInterfaceTools: (): void => undefined,
          watcherDestination: ORCHESTRATOR,
          worktreeWatcherRuntime: ORCHESTRATOR,
        }),
      };
      await service.registerCanopyWorktreeSessionRoute(route);
      const call = httpRequest(
        service.getCanopyWorktreeMcpUrl(route.sessionKey),
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${route.authToken}`,
          },
        },
      );
      call.on('error', () => undefined);
      call.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'SetProjectWorkEntryAutoDelete',
            arguments: {
              projectId: PROJECT,
              worktreeId: row.uuid,
              enabled: true,
              archive: true,
            },
          },
        }),
      );
      await atBusyRead;
      const closed = new Promise((resolve) => call.on('close', resolve));
      call.destroy();
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await listWorkEntryAutoDeleteSnapshots();
      expect(turn.signal.aborted).toBe(false);
      expect(await readArms(PROJECT)).toEqual([]);
      await expectKept(row);
    } finally {
      release();
      await service.shutdown();
    }
  });

  it('leaves the request for later when it cannot tell whether the worktree is busy, and archives when asked again', async () => {
    const row = await createWorktree();
    jest
      .spyOn(autoArchive, 'workspaceTargetBusyReasons')
      .mockRejectedValueOnce(new Error('busy state unreadable'));
    expect(await arm(row)).toEqual(says('could not be read'));
    expect(await readArms(PROJECT)).toMatchObject([
      { targetId: row.uuid, state: 'armed', mode: 'archive' },
    ]);
    await expectKept(row);

    expect(await arm(row)).toEqual(ARCHIVED_NOW);
    expect(await readArms(PROJECT)).toEqual([]);
    expect(await archivedIds()).toEqual([row.uuid]);
  });

  it('waits when work starts after its first check', async () => {
    const row = await createWorktree();
    let started = false;
    onBusyRead(() => started);
    onBranchRead(() => {
      started = true;
    });
    expect(await arm(row)).toEqual(says('Waiting for:'));
    expect(await readArms(PROJECT)).toMatchObject([
      { targetId: row.uuid, state: 'armed' },
    ]);
    await expectKept(row);
  });

  it('archives once when asked twice at the same time, and the user finds nothing to turn off', async () => {
    const row = await createWorktree();
    const [first, second, disarmed] = await Promise.all([
      arm(row),
      arm(row),
      disarmByUser(row),
    ]);
    expect(first).toEqual(ARCHIVED_NOW);
    expect(second.ok).toBe(false);
    expect(disarmed).toBe(false);
    expect(await archivedIds()).toEqual([row.uuid]);
    expect(await readArms(PROJECT)).toEqual([]);
  });

  it('is turned off by the user while a busy worktree is being armed', async () => {
    const row = await createWorktree();
    onBusyRead(() => true);
    expect(await Promise.all([arm(row), disarmByUser(row)])).toEqual([
      says('Waiting for: 1 watcher'),
      true,
    ]);
    expect(await readArms(PROJECT)).toEqual([]);
    await expectKept(row);
  });

  it.each(['is dismissed', 'was resent and accepted'])(
    'waits for a chat that will retry on its own until the retry %s',
    async (end) => {
      const row = await createWorktree();
      const chat = {
        projectId: PROJECT,
        worktreeId: row.uuid,
        chatId: 'retry-chat',
      };
      const tab = standIn<
        NonNullable<
          Awaited<
            ReturnType<
              transientRetry.TransientErrorRetryServiceDependencies['readChatTab']
            >
          >
        >
      >({
        id: chat.chatId,
        title: 'Chat',
        model: 'claude-sonnet-4-5',
        messages: [
          {
            id: 'ask',
            role: 'user',
            blocks: [{ type: 'text', text: 'Fix the build.' }],
            timestamp: 1,
          },
        ],
      });
      let answerSetting = (): void => {};
      let acceptResend = (): void => {};
      const setting = new Promise<void>((resolve) => {
        answerSetting = resolve;
      });
      const resend = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            acceptResend = resolve;
          }),
      );
      const settled = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));
      const expectHeld = async (): Promise<void> => {
        expect(await arm(row)).toEqual(says('Waiting for: 1 agent'));
        await expectKept(row);
      };
      transientRetry.resetTransientRetryServiceForTests();
      transientRetry.initTransientErrorRetryService(() => null, {
        readPreferences: () =>
          setting.then(() => ({ autoRetryTransientErrorsChats: true })),
        readChatTab: () => Promise.resolve(tab),
        getActiveSessions: () => [],
        dispatchRetry: resend,
        emitState: () => undefined,
      });
      try {
        transientRetry.noteChatSessionEvent(chat, 'claude', {
          type: 'error',
          error: 'overloaded_error',
        });
        await expectHeld();
        if (end === 'is dismissed') {
          answerSetting();
          await settled();
          expect(transientRetry.getTransientRetryStateSnapshot()).toMatchObject(
            [{ ...chat, data: { active: true, attempt: 1 } }],
          );
          await expectHeld();
          expect(
            transientRetry.hasWaitingTransientRetry(PROJECT, 'another'),
          ).toBe(false);
          transientRetry.cancelTransientRetryForChat(chat, 'dismissed');
        } else {
          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
          answerSetting();
          await jest.advanceTimersByTimeAsync(30_000);
          jest.useRealTimers();
          expect(resend).toHaveBeenCalledTimes(1);
          await expectHeld();
          acceptResend();
          await settled();
        }
        expect(await arm(row)).toEqual(ARCHIVED_NOW);
      } finally {
        jest.useRealTimers();
        transientRetry.resetTransientRetryServiceForTests();
      }
    },
  );

  it('asks the user about an unmerged branch by name, or refuses, or keeps the branch, as the agent chose', async () => {
    await setPreference('deleteBranchOnArchive', true);
    const row = await createWorktree('removal/unmerged');
    git(checkoutOf(row), ['commit', '-q', '--allow-empty', '-m', 'wip']);
    const refuse = { unmergedLocalBranchDelete: 'error' } as const;
    const refused = says('“removal/unmerged” is not fully merged', false);

    expect(await arm(row, refuse)).toEqual(refused);
    expect(await readArms(PROJECT)).toEqual([]);

    const waiting = await arm(row);
    expect(waiting).toEqual(says('waits for the user'));
    expect(waiting).toEqual(says('“removal/unmerged”'));
    const asked = await readArms(PROJECT);
    expect(asked).toMatchObject([
      {
        state: 'awaiting-branch-confirmation',
        unmergedBranches: ['removal/unmerged'],
      },
    ]);
    expect(await arm(row, refuse)).toEqual(refused);
    expect(await readArms(PROJECT)).toEqual(asked);
    await expectKept(row);

    expect(await arm(row, { unmergedLocalBranchDelete: 'keep' })).toEqual(
      ARCHIVED_NOW,
    );
    expect(existsSync(checkoutOf(row))).toBe(false);
    expect(hasBranch(repo, 'removal/unmerged')).toBe(true);
    expect(await readArms(PROJECT)).toEqual([]);
  });

  it('is told when a project ID is malformed', async () => {
    const row = await createWorktree();
    expect(await arm(row, { workspaceId: 'app_advisor' })).toEqual(
      says(
        'Auto-delete was not armed: projectId and worktreeId must be',
        false,
      ),
    );
    await expectKept(row);
  });
});

describe('deleting a worktree once its pull request is merged', () => {
  const headOf = (row: WorktreeData): string =>
    git(checkoutOf(row), ['rev-parse', 'HEAD']);
  const commit = (row: WorktreeData): string =>
    git(checkoutOf(row), ['commit', '-q', '--allow-empty', '-m', 'next']);
  const refresh = (
    row: WorktreeData,
    snapshot: Partial<Parameters<typeof armArchiveOnMerge>[0]> = {},
  ): Promise<boolean> =>
    armArchiveOnMerge({
      workspaceId: PROJECT,
      worktreeId: row.uuid,
      state: 'merged',
      mergedHead: headOf(row),
      mergedAt: new Date().toISOString(),
      ...snapshot,
    });
  const nothingArmed = async (): Promise<boolean> =>
    (await readArms(PROJECT)).length === 0;

  function readSettingAs(authority: () => 'unreadable' | 'error' | 'ok'): void {
    const read = preferencesStore.readPreferencesFileDetailed;
    jest
      .spyOn(preferencesStore, 'readPreferencesFileDetailed')
      .mockImplementation(() => {
        const answer = authority();
        if (answer === 'ok') return read();
        if (answer === 'error')
          return Promise.reject(new Error('preferences unavailable'));
        return Promise.resolve({
          authority: 'unreadable',
          preferences: {
            ...preferencesStore.DEFAULT_PREFERENCES,
            archiveOnMerge: false,
          },
        });
      });
  }

  async function runSchedulerUntil(
    done: () => Promise<boolean>,
  ): Promise<void> {
    const { setTimeout: later, setInterval: repeat } = global;
    const now = Date.now.bind(Date);
    let skipped = 0;
    const isRun = (handler: unknown): boolean =>
      typeof handler === 'function' && handler.name === 'run';
    const timers = [
      jest.spyOn(Date, 'now').mockImplementation(() => now() + skipped),
      jest
        .spyOn(global, 'setTimeout')
        .mockImplementation((handler, timeout = 0, ...args) => {
          if (!isRun(handler)) return later(handler, timeout, ...args);
          skipped += timeout + 5;
          return later(handler, 1, ...args);
        }),
      jest
        .spyOn(global, 'setInterval')
        .mockImplementation((handler, timeout, ...args) =>
          repeat(handler, isRun(handler) ? 250 : timeout, ...args),
        ),
    ];
    const scheduler = startWorkEntryAutoDeleteScheduler();
    try {
      while (!(await done()))
        await new Promise((resolve) => later(resolve, 100));
    } finally {
      await scheduler.stop();
      for (const timer of timers) timer.mockRestore();
    }
  }

  beforeEach(async () => {
    await setPreference('archiveOnMerge', true);
    await archiveOnMergeStore.writeArchiveOnMerge(
      '2020-01-01T00:00:00.000Z',
      [],
    );
  });

  it('waits while it has uncommitted files, then removes it once and keeps an unlocked archive', async () => {
    const row = await createWorktree();
    const stray = path.join(checkoutOf(row), 'stray.txt');
    await writeFile(stray, 'wip');
    expect(await refresh(row)).toBe(false);
    expect(await readArms(PROJECT)).toEqual([]);

    await rm(stray);
    expect(await refresh(row)).toBe(true);
    expect(await refresh(row)).toBe(false);
    expect(await readArms(PROJECT)).toMatchObject([
      { targetId: row.uuid, mode: 'delete', mergedHead: headOf(row) },
    ]);
    const shown = (await listWorkEntryAutoDeleteSnapshots()).find(
      ({ workspaceId }) => workspaceId === PROJECT,
    );
    expect(shown?.targets[row.uuid]).toMatchObject({
      mode: 'delete',
      origin: 'archive-on-merge',
    });
    await expectKept(row);

    await runSchedulerUntil(nothingArmed);
    expect(existsSync(checkoutOf(row))).toBe(false);
    const archives = await listArchivedContainerManifests(PROJECT);
    expect(
      archives.map(({ originalWorktree }) => originalWorktree?.uuid),
    ).toEqual([row.uuid]);
    expect(archives[0]?.lockedAt).toBeUndefined();
  });

  it('leaves alone an open pull request and merges from before the worktree, the setting or the first start', async () => {
    const row = await createWorktree();
    expect(await refresh(row, { state: 'open' })).toBe(false);
    expect(await refresh(row, { mergedAt: '2020-06-01T00:00:00Z' })).toBe(
      false,
    );
    await setPreference('archiveOnMerge', false);
    expect(await refresh(row)).toBe(false);
    await setPreference('archiveOnMerge', true);
    expect(await refresh(row)).toBe(false);
    await archiveOnMergeStore.writeArchiveOnMerge(
      new Date(Date.now() + 60_000).toISOString(),
      [],
    );
    expect(await refresh(row)).toBe(false);
    expect(await readArms(PROJECT)).toEqual([]);
  });

  it('decides nothing while the setting or the merge records cannot be read, and decides on the next refresh', async () => {
    const row = await createWorktree();
    jest
      .spyOn(archiveOnMergeStore, 'readArchiveOnMerge')
      .mockRejectedValueOnce(new Error('daemon unavailable'));
    await expect(refresh(row)).rejects.toMatchObject({
      name: 'ArmPersistenceError',
    });
    let setting: 'unreadable' | 'error' | 'ok' = 'error';
    readSettingAs(() => setting);
    expect(await refresh(row)).toBe(false);
    setting = 'unreadable';
    expect(await refresh(row)).toBe(false);
    expect(await readArms(PROJECT)).toEqual([]);
    setting = 'ok';
    expect(await refresh(row)).toBe(true);
  });

  it('keeps waiting, with one warning each, while Git or the setting cannot be read, and deletes once they can', async () => {
    const row = await createWorktree();
    expect(await refresh(row)).toBe(true);
    const armed = await readArms(PROJECT);
    const GIT = 'Git could not read the checkout';
    const SETTING = 'the Delete on merge setting could not be read';
    let unreadable = '';
    let failures = 0;
    const fails = (what: string): boolean => {
      if (unreadable !== what) return false;
      failures += 1;
      return true;
    };
    const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
    const warnings = (reason: string): number =>
      warn.mock.calls.filter(([message]) => message.includes(reason)).length;
    const readGit = gitModule.runGitStatusCoalesced;
    jest
      .spyOn(gitModule, 'runGitStatusCoalesced')
      .mockImplementation((args, cwd, options) =>
        cwd === checkoutOf(row) &&
        fails(args[0] === 'rev-parse' ? 'head' : 'status')
          ? Promise.reject(new Error('git timed out'))
          : readGit(args, cwd, options),
      );
    readSettingAs(() => (fails('setting') ? 'unreadable' : 'ok'));

    for (const [what, reason] of [
      ['head', GIT],
      ['status', GIT],
      ['setting', SETTING],
    ]) {
      unreadable = what;
      failures = 0;
      let warnedAt: number | undefined;
      await runSchedulerUntil(async () => {
        if (await nothingArmed()) return true;
        if (warnings(reason) > 0) warnedAt ??= failures;
        return warnedAt !== undefined && failures >= warnedAt + 3;
      });
      expect(await readArms(PROJECT)).toMatchObject([
        { targetId: row.uuid, mergedHead: armed[0]?.mergedHead },
      ]);
      await expectKept(row);
    }
    unreadable = '';
    await runSchedulerUntil(nothingArmed);
    expect(await archivedIds()).toEqual([row.uuid]);
    expect([warnings(GIT), warnings(SETTING)]).toEqual([1, 1]);
  });

  it.each(['has newer commits', 'should stay since the setting is off'])(
    'gives up, deleting nothing, when the worktree %s',
    async (why) => {
      const row = await createWorktree();
      expect(await refresh(row)).toBe(true);
      if (why === 'has newer commits') commit(row);
      else await setPreference('archiveOnMerge', false);
      await runSchedulerUntil(nothingArmed);
      await expectKept(row);
    },
  );

  it('starts its merge records again from now when they are damaged, instead of deleting for an old merge', async () => {
    const row = await createWorktree();
    const mergedAt = new Date().toISOString();
    await writeFile(getArchiveOnMergeFilePath(), '{ not json');
    expect(await refresh(row, { mergedAt })).toBe(false);
    expect(await archiveOnMergeStore.readArchiveOnMerge()).toMatchObject({
      handled: [],
    });
    expect(await refresh(row, { mergedAt })).toBe(false);
    expect(await readArms(PROJECT)).toEqual([]);
  });

  it('asks again with the same merge when the answer is lost, and arms once', async () => {
    const row = await createWorktree();
    const record = archiveOnMergeStore.recordMergeAndArm;
    const keys: string[] = [];
    jest
      .spyOn(archiveOnMergeStore, 'recordMergeAndArm')
      .mockImplementation(async (request) => {
        keys.push(request.mergeKey);
        const result = await record(request);
        if (keys.length === 1) throw new Error('reply lost');
        return result;
      });
    expect(await refresh(row)).toBe(true);
    expect(keys).toEqual([keys[0], keys[0]]);
    expect(await readArms(PROJECT)).toHaveLength(1);
    expect((await archiveOnMergeStore.readArchiveOnMerge())?.handled).toEqual([
      keys[0],
    ]);
  });

  it('follows a later merge at a new commit, and never arms again for a merge the user turned off', async () => {
    const row = await createWorktree();
    expect(await refresh(row)).toBe(true);
    commit(row);
    expect(await refresh(row)).toBe(true);
    expect(await readArms(PROJECT)).toMatchObject([
      { targetId: row.uuid, mergedHead: headOf(row) },
    ]);
    expect(await disarmByUser(row)).toBe(true);
    expect(await refresh(row)).toBe(false);
    expect(await readArms(PROJECT)).toEqual([]);
  });

  it('leaves a request made by an agent in charge, also after the agent turns it off', async () => {
    const row = await createWorktree();
    onBusyRead(() => true);
    expect(await arm(row)).toMatchObject({ ok: true });
    const armed = await readArms(PROJECT);
    expect(await refresh(row)).toBe(false);
    expect(await readArms(PROJECT)).toEqual(armed);
    expect(await arm(row, TURN_OFF)).toMatchObject({ ok: true });
    expect(await refresh(row)).toBe(false);
    expect(await readArms(PROJECT)).toEqual([]);
  });
});

describe('a watcher waiting for a chat in a worktree', () => {
  const NOW = Date.now();
  const HOUR_AGO = new Date(NOW - 3_600_000).toISOString();
  const target = { projectId: 'canopy', worktreeId: 'catfish' };
  const watcher: AppAdvisorWatcherSummary = {
    id: 'watcher',
    trigger: 'worktree_chat_completion',
    status: 'active',
    label: 'Coder phase done',
    target: { kind: 'worktree_chat', ...target, chatId: 'coder' },
    destination: ORCHESTRATOR,
    createdAt: HOUR_AGO,
    updatedAt: HOUR_AGO,
  };
  const TARGET = 'canopy\0catfish';
  const DESTINATION = 'app-advisor\0entry';

  it.each<[string, Partial<AppAdvisorWatcherSummary>, string[], boolean]>([
    ['the chat is idle', {}, [], false],
    ['the chat is running', {}, ['canopy\0coder'], true],
    ['it just changed', { updatedAt: new Date(NOW).toISOString() }, [], true],
    ['it is firing', { status: 'firing' }, [], true],
    [
      'it waits for a pipeline',
      {
        trigger: 'worktree_pipeline_completion',
        target: { kind: 'worktree_pipeline', ...target },
      },
      [],
      true,
    ],
  ])('when %s', (_, change, live, holds) => {
    const keys = autoArchive.collectWatcherTargetKeys(
      [{ ...watcher, ...change }],
      new Map(),
      { live: new Set(live), now: NOW },
    );
    expect([...keys].sort()).toEqual(
      holds ? [DESTINATION, TARGET] : [DESTINATION],
    );
  });

  it('holds the worktree against inactivity while the chat is idle, but not against a request to delete it', async () => {
    const busy = (
      onlyRunningChats?: false,
    ): ReturnType<typeof autoArchive.workspaceTargetBusyReasons> =>
      autoArchive.workspaceTargetBusyReasons(
        {
          surface: 'single-repo',
          workspaceId: 'canopy',
          workspaceName: 'Canopy',
          targetId: 'catfish',
          targetName: 'catfish',
          createdAt: HOUR_AGO,
          inactivityDays: 0,
        },
        {
          listWatchers: () => Promise.resolve([watcher]),
          listAutomations: () =>
            Promise.resolve({ activities: [], recentRuns: [] }),
          isRuntimeBusy: () => Promise.resolve(false),
          listWorkEntryChatSummaries: () => Promise.resolve([]),
        },
        undefined,
        onlyRunningChats,
      );
    expect(await busy()).toEqual(['watcher']);
    expect(await busy(false)).toEqual([]);
  });
});

async function archiveNow(row: WorktreeData): Promise<void> {
  expect(await archive(row)).toMatchObject({ success: true });
  await settleDetachedWork();
  expect(await archivedIds()).toEqual([row.uuid]);
}

const PLAN_ASIDE = 'plan-aside';
async function addChatsAside(
  projectId: string,
  worktreeId: string,
): Promise<
  () => Promise<{ reviews: unknown; plans: unknown; words: string[] }>
> {
  const review = buildCodeReviewScopeKey(projectId, worktreeId);
  await registerCodeReviewTarget(review, { projectId, worktreeId });
  const registry = getPlanExploreRegistryFilePath();
  await writeJson(registry, {
    version: 1,
    targets: { [PLAN_ASIDE]: { projectId, worktreeId } },
  });
  const files = [
    getWorktreeAttachmentsDir(CODE_REVIEW_CHAT_PROJECT_ID, review),
    getWorktreeAttachmentsDir(PLAN_EXPLORE_CHAT_PROJECT_ID, PLAN_ASIDE),
  ].map((folder) => path.join(folder, 'old.txt'));
  for (const file of files) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'Old words');
  }
  return async () => {
    const plans: unknown = JSON.parse(await readFile(registry, 'utf8'));
    return {
      reviews: await listCodeReviewTargets(),
      plans,
      words: await Promise.all(files.map((file) => readFile(file, 'utf8'))),
    };
  };
}

async function expectChatsAsideAfterFailedRestore(
  projectId: string,
  row: WorktreeData,
  version: number,
  archive: () => Promise<unknown>,
): Promise<void> {
  const chatsAside = await addChatsAside(projectId, row.uuid);
  const before = await chatsAside();
  expect(await archive()).toMatchObject({ success: true });
  await settleDetachedWork();
  expect(await listArchivedContainerManifests(projectId)).toMatchObject([
    { id: row.uuid, version },
  ]);

  let made: string[] = [];
  const failing = jest
    .spyOn(planPersistence, 'installRestoredTrackedPlans')
    .mockImplementationOnce(async () => {
      const rows = await readWorkspaceWorktrees(projectId, {
        persistRemovalCleanup: false,
      });
      made = rows.map(({ uuid }) => uuid);
      throw new Error('The restore stopped');
    });
  await expect(restoreArchivedContainer(projectId, row.uuid)).rejects.toThrow(
    'The restore stopped',
  );
  failing.mockRestore();
  await settleDetachedWork();
  expect(made).toEqual([row.uuid]);
  expect(await readWorkspaceWorktrees(projectId)).toEqual([]);
  expect(await chatsAside()).toEqual(before);

  jest.spyOn(ledger, 'recordLedgerRestoreIntent').mockResolvedValue('recorded');
  const { restoredWorktreeId } = await restoreArchivedContainer(
    projectId,
    row.uuid,
  );
  await settleDetachedWork();
  expect(await chatsAside()).toEqual({
    ...before,
    plans: {
      version: 1,
      targets: {
        [PLAN_ASIDE]: { projectId, worktreeId: restoredWorktreeId },
      },
    },
  });
}

describe('a worktree that shares its ID with an archive leaves it the old review and plan chats', () => {
  useServiceChats();

  it.each<[string, 2 | 3]>([
    ['its Git state', 2],
    ['its files only', 3],
  ])(
    'when a restore of %s fails, and the next restore ends with them',
    async (_, version) => {
      const row = await createWorktree('chats-aside/restore');
      await writeFile(path.join(checkoutOf(row), 'new.txt'), 'New work\n');
      if (version === 3) git(checkoutOf(row), ['add', '-N', 'new.txt']);
      await expectChatsAsideAfterFailedRestore(PROJECT, row, version, () =>
        archive(row),
      );
    },
  );

  it.each(['is not marked as restored', 'cannot be read'])(
    'when the app removes the worktree and the record of the archive %s, and the removal ends',
    async (state) => {
      const row = await createWorktree('chats-aside/removal');
      const owner = { projectId: PROJECT, worktreeId: row.uuid };
      const chatsAside = await addChatsAside(PROJECT, row.uuid);
      const before = await chatsAside();
      await createTrackedPlan({
        ...owner,
        source: 'claude',
        content: '# Plan of the worktree',
      });
      await writeJson(getArchivedContainerManifestPath(PROJECT, row.uuid), {
        version: state === 'cannot be read' ? 99 : 1,
        kind: 'worktree',
        projectId: PROJECT,
        id: row.uuid,
        name: 'Shared ID',
        createdAt: row.createdAt,
        archivedAt: row.createdAt,
        expiresAt: '2099-01-01T00:00:00.000Z',
        retentionDays: 7,
        chatCount: 0,
        archivedChatCount: 0,
        executionCount: 0,
      });
      await archiveSingleRepoWorktree({
        archiveTrigger: 'internal-rollback',
        workspaceId: PROJECT,
        worktreeId: row.uuid,
        retainAsArchivedContainer: false,
      });
      await settleDetachedWork();
      expect(await rowIds()).toEqual([]);
      expect(await listTrackedPlans(owner.projectId, owner.worktreeId)).toEqual(
        [],
      );
      expect(await chatsAside()).toEqual(before);
    },
  );
});

describe('the project folder of several repositories without one for the folder itself', () => {
  useServiceChats();
  beforeEach(() => {
    jest
      .spyOn(ledger, 'recordLedgerRestoreIntent')
      .mockResolvedValue('recorded');
  });
  const FILES_REMAIN = 'A working folder remains. It may hold files.';
  const WORK_DELETED =
    'Discarding can delete the only copy of your changes, including changes saved in this archive.';
  const OUTSIDE_FILES_DELETED =
    "Any files outside the project's repositories are deleted too";

  async function worktreeWithNotes(): Promise<WorktreeData> {
    await addMembers({ source: false });
    const row = await createWorktree('notes/beside-repos', MEMBERS);
    const dir = checkoutOf(row, MEMBERS);
    await writeFile(path.join(dir, 'notes.md'), 'only here\n');
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['add', 'notes.md']);
    git(dir, [
      '-c',
      'user.name=Canopy Test',
      '-c',
      'user.email=test@canopy.example',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--no-verify',
      '-m',
      'first note',
    ]);
    return row;
  }

  async function stopBeforeMove(): Promise<WorktreeData> {
    const row = await worktreeWithNotes();
    failMoveIntoArchive(new Error('The folder is in use'));
    expect(await archiveMembers(row, { typedRefusal: true })).toMatchObject({
      success: false,
      refusal: { reason: 'recovery-required' },
    });
    await settleDetachedWork();
    return row;
  }

  async function dialogsAfterStop(row: WorktreeData): Promise<{
    status: string;
    workingFiles: string;
    folders: string[];
    warning: string;
  }> {
    const described = await describeWorktreeDiscard(MEMBERS, row.uuid, {
      recovery: { intent: 'archive', expectedCreatedAt: row.createdAt },
    });
    if (!described.recovery) throw new Error('No recovery was described');
    const { targets, onlyCopyWarning } = worktreeDiscardCopy(described);
    return {
      status: described.status,
      workingFiles: worktreeRecoveryRetainedFact(
        'checkout',
        described.recovery.retained.checkout,
      ),
      folders: targets.map((target) => path.basename(target.path)),
      warning: onlyCopyWarning ?? '',
    };
  }

  function failMoveIntoArchive(error: Error): void {
    const { rename: move } = fs;
    jest
      .spyOn(fs, 'rename')
      .mockImplementation((from, to) =>
        path.basename(String(to)) === 'workspace-root'
          ? Promise.reject(error)
          : move(from, to),
      );
  }

  async function addFiles(
    row: WorktreeData,
    files: Record<string, string>,
  ): Promise<void> {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(checkoutOf(row, MEMBERS), name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }
  }

  it('is not kept longer than its days when all files are back and only the archive is left', async () => {
    const row = await worktreeWithNotes();
    expect(
      await archiveMembers(row, { lockAfterArchive: false }),
    ).toMatchObject({ success: true });
    await settleDetachedWork();
    const remove = jest
      .spyOn(archivedContainers, 'purgeArchivedContainerAfterRestore')
      .mockRejectedValue(new Error('The archive is in use'));
    await expect(restoreArchivedContainer(MEMBERS, row.uuid)).rejects.toThrow(
      'The archive is in use',
    );
    remove.mockRestore();
    await settleDetachedWork();
    const [restored] = await readWorkspaceWorktrees(MEMBERS);
    expect(
      await contentsOf(path.join(checkoutOf(restored, MEMBERS), 'notes.md')),
    ).toBe('only here\n');
    expect(await archivedIds(MEMBERS)).toEqual([row.uuid]);

    await applyArchivedContainerRetention(Date.now() + 1000 * 86_400_000);
    await settleDetachedWork();
    expect(await archivedIds(MEMBERS)).toEqual([]);
  });

  async function restoreNotes(row: WorktreeData): Promise<{
    back: string;
    warning: string;
    extraFolders: string[];
  }> {
    const { warnings } = await restoreArchivedContainer(MEMBERS, row.uuid);
    await settleDetachedWork();
    const [restored] = await readWorkspaceWorktrees(MEMBERS);
    const back = checkoutOf(restored, MEMBERS);
    expect(await contentsOf(path.join(back, 'notes.md'))).toBe('only here\n');
    expect(existsSync(path.join(back, 'repos', 'api', 'README.md'))).toBe(true);
    expect(await archivedIds(MEMBERS)).toEqual([]);
    return {
      back,
      warning: warnings.join(' '),
      extraFolders: (await readdir(back)).filter((name) =>
        name.startsWith('files-from-archive-'),
      ),
    };
  }

  function refuseMovesBack(refuses: (from: string) => boolean): () => void {
    const { rename: move } = fs;
    const spy = jest.spyOn(fs, 'rename').mockImplementation((from, to) =>
      String(from).includes('workspace-root') && refuses(String(from))
        ? Promise.reject(
            Object.assign(new Error('EACCES: not allowed'), {
              code: 'EACCES',
            }),
          )
        : move(from, to),
    );
    return () => spy.mockRestore();
  }

  it('comes back with its own files and Git history after an archive and a restore', async () => {
    const row = await worktreeWithNotes();
    await addFiles(row, { 'private.txt': 'for me\n' });
    await chmod(path.join(checkoutOf(row, MEMBERS), 'private.txt'), 0);
    const names = (await readdir(checkoutOf(row, MEMBERS))).sort();
    expect(await archiveMembers(row)).toMatchObject({ success: true });
    await settleDetachedWork();
    expect(existsSync(checkoutOf(row, MEMBERS))).toBe(false);

    const { back, warning } = await restoreNotes(row);
    expect(warning).not.toContain('files-from-archive-');
    expect((await readdir(back)).sort()).toEqual(names);
    expect(git(back, ['log', '--format=%s'])).toBe('first note');
    const secret = path.join(back, 'private.txt');
    expect((await fs.lstat(secret)).mode & 0o777).toBe(0);
    await chmod(secret, 0o600);
    expect(await contentsOf(secret)).toBe('for me\n');
  });

  it('comes back beside a new project repository that has the same names, and both stay', async () => {
    const row = await worktreeWithNotes();
    await addFiles(row, {
      'build/own.txt': 'my build\n',
      tool: 'my tool\n',
      'CLAUDE.md': 'my rules\n',
    });
    expect(await archiveMembers(row)).toMatchObject({ success: true });
    await settleDetachedWork();
    const source = path.join(root, 'stack', 'app');
    const project = {
      build: 'project build\n',
      'tool/run.sh': 'project tool\n',
      'CLAUDE.md': 'project rules\n',
    };
    await createProjectRepository(source, project);
    const config = getWorkspaceConfigPath(MEMBERS);
    await writeJson(config, {
      ...fieldsOf(JSON.parse(await readFile(config, 'utf8'))),
      sourceRepoPath: source,
    });

    const { back, warning, extraFolders } = await restoreNotes(row);
    for (const [name, content] of Object.entries(project))
      expect(await contentsOf(path.join(back, name))).toBe(content);
    expect(extraFolders).toHaveLength(1);
    const own = path.join(back, extraFolders[0]);
    expect(warning).toContain(extraFolders[0]);
    expect(await contentsOf(path.join(own, 'build', 'own.txt'))).toBe(
      'my build\n',
    );
    expect(await contentsOf(path.join(own, 'tool'))).toBe('my tool\n');
    expect(await contentsOf(path.join(own, 'CLAUDE.md'))).toBe('my rules\n');
    expect(git(own, ['log', '--format=%s'])).toBe('first note');
  });

  it("comes back with a folder that can't be moved to its place, in one more folder that the warning names", async () => {
    const row = await worktreeWithNotes();
    await addFiles(row, { 'data/table': 'my data\n' });
    expect(await archiveMembers(row)).toMatchObject({ success: true });
    await settleDetachedWork();
    refuseMovesBack((from) => path.basename(from) === 'data');

    const { back, warning, extraFolders } = await restoreNotes(row);
    expect(extraFolders).toHaveLength(1);
    expect(warning).toContain(extraFolders[0]);
    expect(
      await contentsOf(path.join(back, extraFolders[0], 'data', 'table')),
    ).toBe('my data\n');
  });

  it('keeps the files that are not back yet when a restore stops between two of them, also after the days of the archive, and the next restore brings them', async () => {
    const row = await worktreeWithNotes();
    await addFiles(row, { 'data/table': 'my data\n' });
    expect(
      await archiveMembers(row, { lockAfterArchive: false }),
    ).toMatchObject({ success: true });
    await settleDetachedWork();
    let moves = 0;
    const goOn = refuseMovesBack(() => {
      moves += 1;
      return moves > 1;
    });
    await expect(restoreArchivedContainer(MEMBERS, row.uuid)).rejects.toThrow(
      'not allowed',
    );
    goOn();
    await settleDetachedWork();
    await applyArchivedContainerRetention(Date.now() + 1000 * 86_400_000);
    await settleDetachedWork();
    expect(await archivedIds(MEMBERS)).toEqual([row.uuid]);

    const { back, extraFolders } = await restoreNotes(row);
    expect(extraFolders).toEqual([]);
    expect(await contentsOf(path.join(back, 'data', 'table'))).toBe(
      'my data\n',
    );
    expect(git(back, ['log', '--format=%s'])).toBe('first note');
  });

  it("stays in the archive when the app can't check after a restore if files are left there, and the next restore brings it", async () => {
    const row = await worktreeWithNotes();
    expect(await archiveMembers(row)).toMatchObject({ success: true });
    await settleDetachedWork();
    const archive = getArchivedContainerDir(MEMBERS, row.uuid);
    const { lstat } = fs;
    const look = jest.spyOn(fs, 'lstat').mockImplementation((entry, options) =>
      path.basename(String(entry)) === 'workspace-root' &&
      readFileSync(path.join(archive, 'container.json'), 'utf8').includes(
        '"restoredTo"',
      )
        ? Promise.reject(
            Object.assign(new Error('EACCES: not allowed'), {
              code: 'EACCES',
            }),
          )
        : lstat(entry, options),
    );
    await expect(restoreArchivedContainer(MEMBERS, row.uuid)).rejects.toThrow(
      'not allowed',
    );
    look.mockRestore();
    await settleDetachedWork();
    expect(await archivedIds(MEMBERS)).toEqual([row.uuid]);
    expect(
      await contentsOf(path.join(archive, 'workspace-root', 'notes.md')),
    ).toBe('only here\n');

    expect((await restoreNotes(row)).extraFolders).toEqual([]);
  });

  it('is deleted at an archive when the archive is on another disk, and the archive ends', async () => {
    const row = await worktreeWithNotes();
    failMoveIntoArchive(
      Object.assign(new Error('EXDEV: another disk'), { code: 'EXDEV' }),
    );
    expect(await archiveMembers(row)).toMatchObject({ success: true });
    await settleDetachedWork();
    expect(existsSync(checkoutOf(row, MEMBERS))).toBe(false);
    expect(existsSync(quarantineOf(row, MEMBERS))).toBe(false);
    expect(await archivedIds(MEMBERS)).toEqual([row.uuid]);
    expect(await rowIds(MEMBERS)).toEqual([]);
  });

  it("keeps its files and stays in the list when the folder can't be moved into the archive, and the app says that they remain and that Discard deletes them", async () => {
    const row = await stopBeforeMove();
    const setAside = quarantineOf(row, MEMBERS);
    expect(await contentsOf(path.join(setAside, 'notes.md'))).toBe(
      'only here\n',
    );
    expect(await archivedIds(MEMBERS)).toEqual([]);
    expect(await rowIds(MEMBERS)).toEqual([row.uuid]);

    const { status, workingFiles, folders, warning } =
      await dialogsAfterStop(row);
    expect(status).toBe('discardable');
    expect(workingFiles).toBe(FILES_REMAIN);
    expect(folders).toContain(path.basename(setAside));
    expect(warning).toContain(WORK_DELETED);
    expect(warning).toContain(OUTSIDE_FILES_DELETED);
  });

  it.each([
    ['not found, when both folders are gone', 'not found', 'none'],
    [
      "not checked, when the folder that was set aside can't be read",
      "couldn't check",
      'set-aside',
    ],
    [
      "not checked, when the folder in the archive can't be read",
      "couldn't check",
      'workspace-root',
    ],
  ])(
    'after a stopped archive the app says that its files were %s',
    async (_state, answer, unreadable) => {
      const row = await stopBeforeMove();
      const setAside = quarantineOf(row, MEMBERS);
      const name =
        unreadable === 'set-aside' ? path.basename(setAside) : unreadable;
      if (unreadable !== 'set-aside')
        await rm(setAside, { recursive: true, force: true });
      const { lstat } = fs;
      jest.spyOn(fs, 'lstat').mockImplementation((entry, options) =>
        path.basename(String(entry)) === name
          ? Promise.reject(
              Object.assign(new Error('EACCES: not allowed'), {
                code: 'EACCES',
              }),
            )
          : lstat(entry, options),
      );

      const { workingFiles, warning } = await dialogsAfterStop(row);
      expect(workingFiles).toBe(`Working files: ${answer}.`);
      expect(warning).not.toContain(WORK_DELETED);
    },
  );

  it('keeps its files in the archive folder when the app stops before the archive is saved, also at the next start and a second Archive, and the app says that they remain and that Discard deletes them', async () => {
    const row = await worktreeWithNotes();
    const save = destructiveJournalTransport.write.bind(
      destructiveJournalTransport,
    );
    let app: 'runs' | 'stopped' | 'started again' = 'runs';
    jest
      .spyOn(destructiveJournalTransport, 'write')
      .mockImplementation((params) => {
        if (
          app === 'runs' &&
          params.change.kind === 'put' &&
          params.change.bytes.includes(
            '"phase":"quarantine-directory-removal","state":"done"',
          )
        )
          app = 'stopped';
        return app === 'stopped'
          ? Promise.reject(new Error('The app stopped'))
          : save(params);
      });
    const notes = path.join(
      getArchivedContainerDir(MEMBERS, row.uuid),
      'workspace-root',
      'notes.md',
    );
    const tryArchive = (): Promise<unknown> =>
      archiveMembers(row, { typedRefusal: true }).catch(() => ({
        success: false,
      }));

    expect(await tryArchive()).toMatchObject({ success: false });
    await settleDetachedWork();
    expect(app).toBe('stopped');
    expect(await contentsOf(notes)).toBe('only here\n');

    app = 'started again';
    await reconcileGitPendingWorktrees();
    await applyArchivedContainerRetention();
    await settleDetachedWork();
    expect(await contentsOf(notes)).toBe('only here\n');

    expect(await tryArchive()).toMatchObject({ success: false });
    await settleDetachedWork();
    expect(await contentsOf(notes)).toBe('only here\n');

    const { status, workingFiles, warning } = await dialogsAfterStop(row);
    expect(status).toBe('discardable');
    expect(workingFiles).toBe(FILES_REMAIN);
    expect(warning).toContain(WORK_DELETED);
    expect(warning).toContain(OUTSIDE_FILES_DELETED);
  });
});

describe('the project folder of several repositories with one for the folder itself', () => {
  useServiceChats();

  it('has its ignored files and a clone at their places after an archive and a restore, and no second copy', async () => {
    await addMembers();
    const row = await createWorktree('clone/in-repos', MEMBERS);
    const dir = checkoutOf(row, MEMBERS);
    await mkdir(path.join(dir, 'packages', 'app'), { recursive: true });
    await writeFile(path.join(dir, 'packages', 'app', 'index.js'), 'run();\n');
    await writeFile(
      path.join(dir, '.gitignore'),
      'repos/\n/packages/app/.env\n',
    );
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'an app']);
    await writeFile(path.join(dir, 'packages', 'app', '.env'), 'PORT=1\n');
    git(root, [
      'clone',
      '-q',
      path.join(root, 'api', 'app'),
      path.join(dir, 'repos', 'extra'),
    ]);
    expect(await archiveMembers(row)).toMatchObject({ success: true });
    await settleDetachedWork();

    await restoreArchivedContainer(MEMBERS, row.uuid);
    await settleDetachedWork();
    const [restored] = await readWorkspaceWorktrees(MEMBERS);
    const back = checkoutOf(restored, MEMBERS);
    expect(await contentsOf(path.join(back, 'packages', 'app', '.env'))).toBe(
      'PORT=1\n',
    );
    expect(existsSync(path.join(back, 'repos', 'extra', 'README.md'))).toBe(
      true,
    );
    expect(git(back, ['status', '--porcelain'])).toBe('');
    expect(
      (await readdir(back)).filter((name) => name.startsWith('files-from-')),
    ).toEqual([]);
  });
});

describe('with old review and plan chats', () => {
  useServiceChats();
  it('a failed restore of several repositories leaves these chats, and the next restore ends with them', async () => {
    await addMembers();
    const row = await createWorktree('chats-aside/members', MEMBERS);
    await expectChatsAsideAfterFailedRestore(MEMBERS, row, 2, () =>
      archiveMembers(row),
    );
  });
});
it('a start keeps the uncommitted work of an archive when its project has the repository over two paths', async () => {
  const { api } = await addMembers({ memberLink: true });
  const metadata = { idempotencyKey: 'saved-two-paths' };
  await runtime.instruction(
    'core.worktree.create',
    CoreWorktreeCreateParamsSchema.parse({
      workspaceId: MEMBERS,
      branch: 'saved/two-paths',
      includedRepositoryIds: ['api'],
      _meta: metadata,
    }),
    { caller: WIRE, metadata },
  );
  await settleDetachedWork();
  await refreshWorkspaceRegistries();
  const [row] = await readWorkspaceWorktrees(MEMBERS);
  const dir = checkoutOf(row, MEMBERS);
  await writeFile(path.join(dir, 'repos', 'api', 'draft.txt'), 'not committed');
  expect(await archiveMembers(row)).toMatchObject({ success: true });
  await settleDetachedWork();
  const saved = (): string[] =>
    git(api, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/app/archived-containers',
    ]).split('\n');
  const [reference = ''] = saved();
  expect(git(api, ['show', `${reference}:draft.txt`])).toBe('not committed');

  const { applyArchivedContainerRetention } =
    await import('../archived-container-retention');
  await applyArchivedContainerRetention();
  expect(saved()).toEqual([reference]);
});

describe('the uncommitted work of an archive when the app starts', () => {
  useServiceChats();
  const recordRestores = (answer: 'recorded' | 'not_durable'): void => {
    jest.spyOn(ledger, 'recordLedgerRestoreIntent').mockResolvedValue(answer);
  };
  beforeEach(() => recordRestores('recorded'));

  const start = async (): Promise<void> => {
    const { applyArchivedContainerRetention } =
      await import('../archived-container-retention');
    await applyArchivedContainerRetention();
  };
  const refs = (): string[] =>
    git(repo, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/app/archived-containers',
    ])
      .split('\n')
      .filter(Boolean);
  const leaveBeside = (own: string): void => {
    const left = own.replace(
      /__generations__\/[^/]+/,
      '__generations__/00000000-0000-4000-8000-000000000001',
    );
    expect(left).not.toBe(own);
    git(repo, ['update-ref', left, 'HEAD']);
  };
  const startStoreIn = async (dataDir: string): Promise<void> => {
    await closeW5Store?.();
    closeW5Store = (): Promise<void> => Promise.resolve();
    process.env.CANOPY_DATA_DIR = dataDir;
    closeW5Store = await installRoutedW5GoldenStore();
    await refreshWorkspaceRegistries();
  };
  const archiveWith = async (
    row: WorktreeData,
    words: string,
  ): Promise<void> => {
    await writeFile(path.join(checkoutOf(row), 'draft.txt'), words);
    expect(await archive(row)).toMatchObject({ success: true });
    await settleDetachedWork();
  };
  const restoredWords = async (id: string): Promise<string> => {
    const { restoredWorktreeId } = await restoreArchivedContainer(PROJECT, id);
    await settleDetachedWork();
    if (!restoredWorktreeId) throw new Error('Expected a restored worktree');
    return readFile(
      path.join(getWorktreeDir(PROJECT, restoredWorktreeId), 'draft.txt'),
      'utf8',
    );
  };
  const archiveAgainWith = async (id: string, words: string): Promise<void> => {
    const again = (await readWorkspaceWorktrees(PROJECT)).find(
      ({ uuid }) => uuid === id,
    );
    if (!again) throw new Error('Expected the worktree with the same ID');
    await archiveWith(again, words);
  };

  it.each([
    ['no archive', false],
    ['an archive of its own', true],
  ])(
    'comes back after a start on a second data folder that has the repository in a project of the same name, and %s',
    async (_, hasArchive) => {
      const { buildWorkspaceId } = await import('../workspace-service');
      expect(buildWorkspaceId('Removal', [])).toBe(PROJECT);
      const here = getDataDir();
      const there = path.join(root, 'second-data');
      const inSecond = (file: string): string =>
        path.join(there, path.relative(here, file));
      for (const file of [
        getWorkspaceIndexFilePath(),
        getWorkspaceConfigPath(PROJECT),
      ])
        cpSync(file, inSecond(file));
      if (hasArchive) {
        const other = await createWorktree('saved/second-data');
        await archiveWith(other, 'saved in the second data folder');
        const folder = getArchivedContainerDir(PROJECT, other.uuid);
        await mkdir(path.dirname(inSecond(folder)));
        await rename(folder, inSecond(folder));
      }
      const [own] = refs();
      const row = await createWorktree('saved/first-data');
      await archiveWith(row, 'not committed');
      const saved = refs();
      expect(saved).toHaveLength(hasArchive ? 2 : 1);
      if (own) leaveBeside(own);

      await startStoreIn(there);
      await start();
      expect(refs()).toEqual(saved);

      await startStoreIn(here);
      await start();
      expect(refs()).toEqual(saved);
      expect(await restoredWords(row.uuid)).toBe('not committed');
    },
  );

  it.each<[string, (id: string) => string]>([
    [
      'the folder of all archives',
      (): string => getArchivedContainersRootDir(PROJECT),
    ],
    ['its folder', (id): string => getArchivedContainerDir(PROJECT, id)],
    [
      'its record',
      (id): string => getArchivedContainerManifestPath(PROJECT, id),
    ],
  ])('comes back when %s was away for one start', async (_, placeOf) => {
    const row = await createWorktree('saved/away');
    await archiveWith(row, 'not committed');
    const saved = refs();
    const place = placeOf(row.uuid);
    const away = path.join(root, 'away');
    await rename(place, away);
    await start();
    expect(refs()).toEqual(saved);
    await rename(away, place);
    await start();

    expect(await restoredWords(row.uuid)).toBe('not committed');
  });

  it('comes back when an older copy of its folder was there for one start', async () => {
    const row = await createWorktree('saved/older-copy');
    await archiveWith(row, 'first');
    const folder = getArchivedContainerDir(PROJECT, row.uuid);
    const older = path.join(root, 'older');
    const newer = path.join(root, 'newer');
    cpSync(folder, older, { recursive: true });
    expect(await restoredWords(row.uuid)).toBe('first');
    expect(refs()).toEqual([]);
    await archiveAgainWith(row.uuid, 'second');
    const saved = refs();

    await rename(folder, newer);
    cpSync(older, folder, { recursive: true });
    await start();
    expect(refs()).toEqual(saved);
    await rm(folder, { recursive: true });
    await rename(newer, folder);

    expect(await restoredWords(row.uuid)).toBe('second');
  });

  it('comes back when its earlier archive, already restored but still there, took the place of its folder for one start', async () => {
    const row = await createWorktree('saved/restored-before');
    await archiveWith(row, 'first');
    const [earlier] = refs();
    recordRestores('not_durable');
    expect(await restoredWords(row.uuid)).toBe('first');
    const [kept] = await listArchivedContainerManifests(PROJECT);
    expect([kept.id, kept.restoredTo?.id]).toEqual([row.uuid, row.uuid]);
    const folder = getArchivedContainerDir(PROJECT, row.uuid);
    const older = path.join(root, 'older');
    const newer = path.join(root, 'newer');
    await rename(folder, older);
    recordRestores('recorded');
    await archiveAgainWith(row.uuid, 'second');
    const saved = refs();
    expect(saved).toHaveLength(2);
    expect(saved).toContain(earlier);

    await rename(folder, newer);
    await rename(older, folder);
    await start();
    expect(refs()).toEqual(saved);
    await rename(folder, older);
    await rename(newer, folder);

    expect(await restoredWords(row.uuid)).toBe('second');
  });

  describe('and its reference is gone', () => {
    const expectRefused = async ({ uuid }: WorktreeData): Promise<void> => {
      await expect(restoreArchivedContainer(PROJECT, uuid)).rejects.toThrow(
        'the archive was preserved',
      );
      expect(await archivedIds()).toEqual([uuid]);
      expect(await rowIds()).not.toContain(uuid);
    };
    const archiveOfThreeVersions = async (
      branch: string,
      stagedIsBase = false,
    ): Promise<{ row: WorktreeData; staged: string; unpushed: string }> => {
      const row = await createWorktree(branch);
      const checkout = checkoutOf(row);
      const file = path.join(checkout, 'README.md');
      for (const words of ['first commit', 'second commit']) {
        await writeFile(file, words);
        git(checkout, ['commit', '-qam', words]);
      }
      const unpushed = git(checkout, ['rev-parse', 'HEAD~1']);
      if (stagedIsBase) git(checkout, ['checkout', 'main', '--', 'README.md']);
      else {
        await writeFile(file, 'staged version');
        git(checkout, ['add', 'README.md']);
      }
      const staged = git(checkout, ['rev-parse', ':README.md']);
      await writeFile(file, 'version on the disk');
      await archiveWith(row, 'not committed');
      const comparisonBaseCommit = git(repo, ['rev-parse', 'main']);
      expect(await listArchivedContainerManifests(PROJECT)).toMatchObject([
        { gitState: { repositories: [{ comparisonBaseCommit }] } },
      ]);
      if (stagedIsBase) {
        expect(git(repo, ['rev-parse', 'main:README.md'])).toBe(staged);
        await writeFile(path.join(repo, 'README.md'), 'later version');
        git(repo, ['commit', '-qam', 'later']);
        git(repo, ['push', '-q', 'origin', 'main']);
      }
      const [own = ''] = refs();
      git(repo, ['update-ref', '-d', own]);
      return { row, staged, unpushed };
    };

    it.each(['kept', 'deleted'])(
      'comes back with a restore while Git still has it, also when Git is due for a clean-up, with its branch %s',
      async (branch) => {
        const { row } = await archiveOfThreeVersions('saved/no-reference');
        if (branch === 'deleted') git(repo, ['branch', '-D', row.branchName]);
        git(repo, ['repack', '-q']);
        git(repo, ['commit', '-q', '--allow-empty', '-m', 'second pack']);
        git(repo, ['repack', '-q']);
        for (const setting of [
          ['maintenance.strategy', 'gc'],
          ['maintenance.auto', 'true'],
          ['gc.auto', '6700'],
          ['gc.autoPackLimit', '1'],
          ['gc.autoDetach', 'false'],
          ['gc.pruneExpire', 'now'],
        ])
          git(repo, ['config', ...setting]);

        expect(await restoredWords(row.uuid)).toBe('not committed');
        const checkout = checkoutOf(row);
        expect(git(checkout, ['log', '-2', '--format=%s'])).toBe(
          'second commit\nfirst commit',
        );
        expect(git(checkout, ['show', ':README.md'])).toBe('staged version');
        expect(await contentsOf(path.join(checkout, 'README.md'))).toBe(
          'version on the disk',
        );
        expect(await archivedIds()).toEqual([]);
        expect(refs()).toEqual([]);
      },
    );

    it('the restore is refused and the archive stays when Git has removed it', async () => {
      const row = await createWorktree('saved/no-object');
      await archiveWith(row, 'not committed');
      const [own = ''] = refs();
      const saved = git(repo, ['rev-parse', own]);
      loseArchivedSnapshots();
      expect(() => git(repo, ['cat-file', '-e', saved])).toThrow();

      await expectRefused(row);
    });

    it.each([
      ['the staged version of a file', 'staged', false],
      ['a staged version that is the same as in the base', 'staged', true],
      ['a commit that was never pushed', 'unpushed', false],
    ] as const)(
      'the restore is refused and the archive stays when only %s is missing',
      async (_, part, stagedIsBase) => {
        const { row, ...objects } = await archiveOfThreeVersions(
          `saved/no-${part}`,
          stagedIsBase,
        );
        if (part === 'unpushed') git(repo, ['branch', '-D', row.branchName]);
        const missing = objects[part];
        const [folder, name] = [missing.slice(0, 2), missing.slice(2)];
        await rm(path.join(repo, '.git', 'objects', folder, name));
        expect(() => git(repo, ['cat-file', '-e', missing])).toThrow();

        await expectRefused(row);
      },
    );

    it('the restore is refused and replaces nothing when the reference names another object', async () => {
      const row = await createWorktree('saved/other-object');
      await archiveWith(row, 'not committed');
      const [own = ''] = refs();
      const saved = git(repo, ['rev-parse', own]);
      const other = git(repo, ['rev-parse', 'HEAD']);
      git(repo, ['update-ref', own, other]);

      await expectRefused(row);
      expect(git(repo, ['rev-parse', own])).toBe(other);

      git(repo, ['update-ref', own, saved]);
      expect(await restoredWords(row.uuid)).toBe('not committed');
    });
  });

  it('control: a reference that its own finished archive does not need goes, and the archive takes its own along', async () => {
    const row = await createWorktree('saved/control');
    await archiveWith(row, 'not committed');
    const [own = ''] = refs();
    leaveBeside(own);
    expect(refs()).toHaveLength(2);

    await start();
    expect(refs()).toEqual([own]);

    const { purgeArchivedContainer } = await import('../archived-containers');
    await purgeArchivedContainer(PROJECT, row.uuid, {
      operation: 'core.archive.container.delete',
    });
    expect(refs()).toEqual([]);
  });
});

describe('a files-only archive', () => {
  const chats = useServiceChats();
  beforeEach(() => {
    jest
      .spyOn(ledger, 'recordLedgerRestoreIntent')
      .mockResolvedValue('recorded');
  });
  async function addWork(row: WorktreeData, word: string): Promise<void> {
    const text = `${word} work\n`;
    await writeFile(path.join(checkoutOf(row), 'new.txt'), text);
    const attachments = getWorktreeAttachmentsDir(PROJECT, row.uuid);
    await mkdir(attachments, { recursive: true });
    await writeFile(path.join(attachments, 'attached.txt'), text);
    await planPersistence.createTrackedPlan({
      projectId: PROJECT,
      worktreeId: row.uuid,
      source: 'claude',
      id: `plan-${word}`,
      content: `# ${text}`,
    });
    await writeWorktreeSummarySnapshot(PROJECT, row.uuid, {
      title: text,
      description: text,
      highlights: [text],
      generatedAt: row.createdAt,
      turnCountAtGeneration: 1,
      lastFullRefreshAt: row.createdAt,
      lastFullRefreshTurnCount: 1,
    });
    await chats().repository.transact(
      { projectId: PROJECT, worktreeId: row.uuid },
      [{ type: 'tab.created', tab: chat(`chat-${word}`) }],
      { source: 'renderer-command', mutationId: `${word}-${row.uuid}` },
    );
  }

  async function bytesUnder(folder: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const entry of await readdir(folder, {
      recursive: true,
      withFileTypes: true,
    })) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isFile())
        files[path.relative(folder, file)] = await readFile(file, 'latin1');
    }
    return files;
  }

  async function workIn({ uuid }: WorktreeData): Promise<{
    files: Record<string, string>;
    [part: string]: unknown;
  }> {
    const { tabsFile } = await chats().repository.getState(
      { projectId: PROJECT, worktreeId: uuid },
      { chatIds: ['chat-Saved', 'chat-Later'] },
    );
    return {
      files: await bytesUnder(getWorktreeDir(PROJECT, uuid)),
      attachments: await bytesUnder(getWorktreeAttachmentsDir(PROJECT, uuid)),
      plans: (await planPersistence.listTrackedPlans(PROJECT, uuid)).map(
        ({ id, content }) => ({ id, content }),
      ),
      summary: await readWorktreeSummary(PROJECT, uuid),
      chats: tabsFile.tabs.map(({ id, messages }) => [
        id,
        ...messages.map(({ blocks }) => blocks),
      ]),
    };
  }

  const allOf = async (row: WorktreeData): Promise<unknown> => ({
    ...(await workIn(row)),
    planFile: await readFile(
      getWorkspaceTrackedPlansFilePath(PROJECT, row.uuid),
      'utf8',
    ),
  });

  async function archiveOf(archiveId: string): Promise<unknown> {
    const { 'container.json': record, ...files } = await bytesUnder(
      getArchivedContainerDir(PROJECT, archiveId),
    );
    const kept: unknown = JSON.parse(record, (key, value: unknown) =>
      ['diskUsage', 'restoreStaging'].includes(key) ? undefined : value,
    );
    return { files, kept };
  }

  async function filesOnlyArchive(): Promise<{
    row: WorktreeData;
    saved: unknown;
  }> {
    const row = await createWorktree('kept/worktree');
    await addWork(row, 'Saved');
    git(checkoutOf(row), ['add', '-N', 'new.txt']);
    const saved = await workIn(row);
    delete saved.files['.git'];
    await archiveNow(row);
    expect(
      await archivedContainers.listArchivedContainerManifests(PROJECT),
    ).toMatchObject([{ version: 3 }]);
    return { row, saved };
  }

  async function failedRestore(
    archiveId: string,
    step: 'files' | 'end',
  ): Promise<void> {
    const failure = new Error('The step failed');
    const failing =
      step === 'end'
        ? jest
            .spyOn(archiveRecovery, 'restoreArchivedRecoveryWorkspaceRootFiles')
            .mockRejectedValue(failure)
        : jest
            .spyOn(archiveRecovery, 'restoreArchivedRecoveryFiles')
            .mockImplementation(async (_manifest, folder) => {
              await mkdir(folder, { recursive: true });
              await writeFile(path.join(folder, 'new.txt'), 'Sav');
              throw failure;
            });
    await expect(restoreArchivedContainer(PROJECT, archiveId)).rejects.toThrow(
      'The step failed',
    );
    failing.mockRestore();
    await settleDetachedWork();
  }

  async function stoppedRestore(
    archiveId: string,
    step: 'files' | 'end',
  ): Promise<WorktreeData> {
    jest
      .spyOn(restoreRecords, 'removeRestoredWorktreeRecord')
      .mockResolvedValueOnce({ status: 'not-found' });
    await failedRestore(archiveId, step);
    const [half, ...others] = await readWorkspaceWorktrees(PROJECT);
    expect(others).toEqual([]);
    return half;
  }

  async function goodRestore(
    archiveId: string,
  ): Promise<{ row: WorktreeData; shown: string }> {
    const { restoredWorktreeId, warnings } = await restoreArchivedContainer(
      PROJECT,
      archiveId,
    );
    await settleDetachedWork();
    expect(await archivedIds()).toEqual([]);
    const row = (await readWorkspaceWorktrees(PROJECT)).find(
      ({ uuid }) => uuid === restoredWorktreeId,
    );
    if (!row) throw new Error('Expected the restored worktree in the list');
    return { row, shown: warnings.join(' — ') };
  }

  it.each([
    ['in its files', 'files', 'end'],
    ['after its chats came back', 'end', 'files'],
  ] as const)(
    'whose restore stopped %s: the worktree keeps all work in it when the next restore fails, and beside the one of a good restore',
    async (_, stop, fail) => {
      const { row, saved } = await filesOnlyArchive();
      const half = await stoppedRestore(row.uuid, stop);
      await addWork(half, 'Later');
      git(checkoutOf(half), ['init', '-q']);
      const before = await allOf(half);
      const archive = await archiveOf(row.uuid);
      const recorded = jest.spyOn(restoreRecords, 'recordRestoredWorktree');

      await failedRestore(row.uuid, fail);
      expect(await rowIds()).toEqual([half.uuid]);
      expect(await allOf(half)).toEqual(before);
      expect(await archiveOf(row.uuid)).toEqual(archive);
      const { uuid, displayName } = recorded.mock.calls[0][0].worktree;
      for (const made of [
        path.join(path.dirname(checkoutOf(half)), displayName),
        getWorktreeAttachmentsDir(PROJECT, uuid),
      ])
        await expect(fs.lstat(made)).rejects.toMatchObject({ code: 'ENOENT' });

      const next = await goodRestore(row.uuid);
      expect((await rowIds()).sort()).toEqual(
        [half.uuid, next.row.uuid].sort(),
      );
      expect(await workIn(next.row)).toEqual(saved);
      expect(await allOf(half)).toEqual(before);
      expect(next.shown.slice(0, 120)).toContain(
        `This restore made the worktree "${next.row.displayName}". An earlier restore left "${half.displayName}" as it was.`,
      );
      expect(next.shown).not.toContain(root);
    },
  );

  it.each<[string, (archiveId: string) => Promise<unknown>]>([
    ['a good restore', goodRestore],
    [
      'a failed restore and the deletion of the archive',
      async (archiveId): Promise<void> => {
        await failedRestore(archiveId, 'files');
        expect(
          await archivedContainers.purgeArchivedContainer(PROJECT, archiveId),
        ).toBe(true);
      },
    ],
  ])(
    'whose restore stopped: the worktree can be archived after %s',
    async (_, next) => {
      const { row } = await filesOnlyArchive();
      const half = await stoppedRestore(row.uuid, 'files');
      await next(row.uuid);
      await archiveNow(half);
      expect(await rowIds()).not.toContain(half.uuid);
    },
  );

  it('that is marked as restored when its restore ends with an error: the next restore finishes the same worktree and leaves an earlier one', async () => {
    const { row } = await filesOnlyArchive();
    const half = await stoppedRestore(row.uuid, 'files');
    await addWork(half, 'Later');
    const before = await allOf(half);
    const commit = archivedContainers.commitArchivedContainer;
    const unanswered = jest
      .spyOn(archivedContainers, 'commitArchivedContainer')
      .mockImplementation(async (manifest, operation) => {
        await commit(manifest, operation);
        if (manifest.restoredTo) throw new Error('No answer came');
      });
    await expect(restoreArchivedContainer(PROJECT, row.uuid)).rejects.toThrow(
      'No answer came',
    );
    unanswered.mockRestore();
    await settleDetachedWork();
    const [marked, ...others] = (await readWorkspaceWorktrees(PROJECT)).filter(
      ({ uuid }) => uuid !== half.uuid,
    );
    expect(others).toEqual([]);
    const notes = path.join(checkoutOf(marked), 'notes.txt');
    await writeFile(notes, 'Mine\n');

    expect((await goodRestore(row.uuid)).row.uuid).toBe(marked.uuid);
    expect((await rowIds()).sort()).toEqual([half.uuid, marked.uuid].sort());
    expect(await readFile(notes, 'utf8')).toBe('Mine\n');
    expect(await allOf(half)).toEqual(before);
  });

  it.each([
    ['can be read', false],
    ['cannot be read', true],
  ])(
    'whose restore cannot write its row: a folder of somebody else stays when the list %s, and the next restore is whole',
    async (_, unreadable) => {
      const { row, saved } = await filesOnlyArchive();
      const list = getWorkspaceWorktreesFilePath(PROJECT);
      const text = await readFile(list, 'utf8');
      const places = path.dirname(getWorktreeDir(PROJECT, row.uuid));
      let other = '';
      let data = '';
      const refused = jest
        .spyOn(restoreRecords, 'recordRestoredWorktree')
        .mockImplementation(async ({ worktree }) => {
          data = getWorktreeDataDir(PROJECT, worktree.uuid);
          other = path.join(places, worktree.displayName, 'other.txt');
          await mkdir(path.dirname(other), { recursive: true });
          await writeFile(other, 'Other\n');
          if (unreadable) await writeFile(list, '{');
          throw new Error('The row was not written');
        });
      await expect(restoreArchivedContainer(PROJECT, row.uuid)).rejects.toThrow(
        'The row was not written',
      );
      refused.mockRestore();
      await writeFile(list, text);
      expect(await readFile(other, 'utf8')).toBe('Other\n');
      if (unreadable) expect((await fs.lstat(data)).isDirectory()).toBe(true);
      else
        await expect(fs.lstat(data)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await workIn((await goodRestore(row.uuid)).row)).toEqual(saved);
    },
  );

  it('restores under its ID and names no worktree that an older archive with this ID left', async () => {
    const { row, saved } = await filesOnlyArchive();
    const older = {
      ...row,
      uuid: '6d3f0f0e-4c1b-4a57-9d55-0c6a3c1f7b21',
      displayName: 'older-place',
      restoredFromFilesOnlyArchiveId: row.uuid,
      replica: undefined,
    };
    await updateWorkspaceWorktrees(PROJECT, (rows) => [...rows, older]);
    const next = await goodRestore(row.uuid);
    expect(next.row.uuid).toBe(row.uuid);
    expect(await workIn(next.row)).toEqual(saved);
    expect(await rowIds()).toContain(older.uuid);
    expect(next.shown).not.toContain(older.displayName);
  });
});

describe('a second removal after a stop once the archive was written', () => {
  const service = useServiceChats();
  type Stop =
    | 'at the wipe of the chats'
    | 'at the removal of the row'
    | 'at the wipe of the chats, checkout missing before';
  const STOPS: Stop[] = [
    'at the wipe of the chats',
    'at the removal of the row',
    'at the wipe of the chats, checkout missing before',
  ];
  const NOT_ADDED =
    "Couldn't add the newest attachments and plans to this worktree's archive, so they were kept here. Try again.";
  const stopAt = async (at: Stop): Promise<{ mockRestore: () => void }> => {
    if (at === 'at the removal of the row') {
      const port = await import('../worktree-creation-decision-port');
      return jest
        .spyOn(port, 'applyReservedWorktreeRemoval')
        .mockRejectedValue(new Error('stopped here'));
    }
    const { getChatScopeDeletion } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    return jest
      .spyOn(getChatScopeDeletion(), 'deleteScope')
      .mockRejectedValue(new Error('stopped here'));
  };
  const order = (
    row: WorktreeData,
    kind: 'Archive' | 'Delete' = 'Archive',
  ): Promise<unknown> =>
    invoke(IPC_CHANNELS.worktreeArchive, {
      projectId: PROJECT,
      worktreeId: row.uuid,
      expectedCreatedAt: row.createdAt,
      ...(kind === 'Delete'
        ? { deleteWithoutRetentionIfMissing: true }
        : { lockAfterArchive: true }),
      runTeardown: true,
    });
  const sourceFiles = (row: WorktreeData): string =>
    getWorktreeAttachmentsDir(PROJECT, row.uuid);
  const keptFiles = (row: WorktreeData): string =>
    getArchivedContainerAttachmentsDir(PROJECT, row.uuid);
  const sourcePlans = (row: WorktreeData): string =>
    trackedPlansFileUnder(getDataDir(), PROJECT, row.uuid);
  const keptPlans = async (row: WorktreeData): Promise<string> =>
    readFile(getArchivedContainerTrackedPlansPath(PROJECT, row.uuid), 'utf8');
  const plan = (row: WorktreeData, id: string, content: string): unknown => ({
    id,
    projectId: PROJECT,
    worktreeId: row.uuid,
    source: 'claude',
    title: id,
    content,
    reviewStatus: 'pending',
    createdAt: row.createdAt,
    updatedAt: row.createdAt,
    latestRevisionNumber: 1,
    revisions: [],
    linkedExecutionIds: [],
  });
  const put = async (
    row: WorktreeData,
    file: string,
    words: string,
    plans: unknown[],
  ): Promise<void> => {
    await mkdir(sourceFiles(row), { recursive: true });
    await writeFile(path.join(sourceFiles(row), file), words);
    await writeJson(sourcePlans(row), { version: 1, plans });
  };
  async function stopped(
    branch: string,
    at: Stop,
    first?: (row: WorktreeData) => Promise<void>,
    kind: 'Archive' | 'Delete' = 'Archive',
  ): Promise<WorktreeData> {
    jest
      .spyOn(planPersistence, 'deleteTrackedPlansForWorktree')
      .mockImplementation((projectId, worktreeId) =>
        rm(trackedPlansFileUnder(getDataDir(), projectId, worktreeId), {
          force: true,
        }),
      );
    const row = await createWorktree(branch);
    await first?.(row);
    if (at.endsWith('missing before'))
      await rm(checkoutOf(row), { recursive: true, force: true });
    const stop = await stopAt(at);
    await rejectionOf(order(row, kind));
    await settleDetachedWork();
    expect(stop).toHaveBeenCalled();
    stop.mockRestore();
    expect(await rowIds()).toContain(row.uuid);
    expect(await archivedIds()).toContain(row.uuid);
    return row;
  }
  async function stopTwice(row: WorktreeData): Promise<void> {
    for (let tries = 0; tries < 2; tries += 1) {
      const stop = await stopAt('at the wipe of the chats');
      await rejectionOf(order(row));
      await settleDetachedWork();
      expect(stop).toHaveBeenCalled();
      stop.mockRestore();
    }
  }
  async function refusedAndKept(row: WorktreeData): Promise<void> {
    expect(await rejectionOf(order(row))).toContain(NOT_ADDED);
    expect(await readFile(path.join(sourceFiles(row), 'new.txt'), 'utf8')).toBe(
      'NEW FILE',
    );
    expect(await readFile(sourcePlans(row), 'utf8')).toContain('NEW PLAN');
    expect(await rowIds()).toContain(row.uuid);
  }

  it.each(STOPS)(
    'a second Archive after a stop %s puts the new attachment and plan into the archive before it cleans the source',
    async (at) => {
      const row = await stopped(`stopped/new-${at.length}`, at);
      await put(row, 'new.txt', 'NEW FILE', [
        plan(row, 'plan-new', 'NEW PLAN'),
      ]);
      await expect(order(row)).resolves.toMatchObject({ success: true });
      await settleDetachedWork();
      expect(await readFile(path.join(keptFiles(row), 'new.txt'), 'utf8')).toBe(
        'NEW FILE',
      );
      expect(await keptPlans(row)).toContain('NEW PLAN');
      expect(await rowIds()).not.toContain(row.uuid);
    },
  );

  it('a Delete after a stop puts the new attachment and plan into the archive before it cleans the source', async () => {
    const row = await stopped('stopped/delete', 'at the wipe of the chats');
    await put(row, 'new.txt', 'NEW FILE', [plan(row, 'plan-new', 'NEW PLAN')]);
    await expect(order(row, 'Delete')).resolves.toMatchObject({
      success: true,
    });
    await settleDetachedWork();
    expect(await readFile(path.join(keptFiles(row), 'new.txt'), 'utf8')).toBe(
      'NEW FILE',
    );
    expect(await keptPlans(row)).toContain('NEW PLAN');
  });

  it('keeps both copies of an attachment and a plan whose content changed after the stop, and the archive ones stay as they were', async () => {
    const row = await stopped(
      'stopped/changed',
      'at the wipe of the chats',
      (row) =>
        put(row, 'notes.txt', 'OLD FILE', [plan(row, 'plan-kept', 'OLD PLAN')]),
    );
    await put(row, 'notes.txt', 'NEW FILE', [
      plan(row, 'plan-kept', 'NEW PLAN'),
    ]);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const names = await readdir(keptFiles(row));
    expect(await readFile(path.join(keptFiles(row), 'notes.txt'), 'utf8')).toBe(
      'OLD FILE',
    );
    const copy = names.find((name) => /^notes-[0-9a-f]{8}\.txt$/.test(name));
    expect(
      copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
    ).toBe('NEW FILE');
    const plans = await keptPlans(row);
    expect([plans.includes('OLD PLAN'), plans.includes('NEW PLAN')]).toEqual([
      true,
      true,
    ]);
    expect(plans).toMatch(/"id":"plan-kept-[0-9a-f]{8}"/);
  });

  it('adds each attachment and plan once when a second try stops between its copy and its clean-up', async () => {
    const row = await stopped('stopped/twice', 'at the wipe of the chats');
    await put(row, 'new.txt', 'NEW FILE', [plan(row, 'plan-new', 'NEW PLAN')]);
    const stop = await stopAt('at the wipe of the chats');
    await rejectionOf(order(row));
    await settleDetachedWork();
    expect(stop).toHaveBeenCalled();
    stop.mockRestore();
    expect(await readdir(keptFiles(row))).toEqual(['new.txt']);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect(await readdir(keptFiles(row))).toEqual(['new.txt']);
    expect((await keptPlans(row)).split('NEW PLAN')).toHaveLength(2);
  });

  it.each([
    'the copy fails',
    'the attachments cannot be listed',
    'a subfolder disappears while the attachments are listed',
    'an attachment changes between its hash and its copy',
    'the plans file cannot be read',
  ])('refuses with a text and removes nothing when %s', async (fault) => {
    const row = await stopped(
      `stopped/fault-${fault.length}`,
      'at the wipe of the chats',
      (row) =>
        put(row, 'old.txt', 'OLD FILE', [plan(row, 'plan-old', 'OLD PLAN')]),
    );
    await put(row, 'new.txt', 'NEW FILE', [plan(row, 'plan-new', 'NEW PLAN')]);
    await writeFile(path.join(sourceFiles(row), 'old.txt'), 'CHANGED FILE');
    const { readdir: list, copyFile: copy, readFile: read } = fs;
    if (fault === 'the copy fails')
      jest
        .spyOn(fs, 'copyFile')
        .mockImplementation(async (...args: Parameters<typeof copy>) => {
          const [, target] = args;
          if (typeof target === 'string' && target.endsWith('.adding'))
            throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
          return copy(...args);
        });
    if (fault === 'an attachment changes between its hash and its copy')
      jest
        .spyOn(fs, 'copyFile')
        .mockImplementation(async (...args: Parameters<typeof copy>) => {
          const [source, target] = args;
          if (typeof target === 'string' && target.endsWith('.adding'))
            await writeFile(source, 'HALF OF A LATER FILE');
          return copy(...args);
        });
    if (fault === 'a subfolder disappears while the attachments are listed')
      jest
        .spyOn(fs, 'readdir')
        .mockImplementation(async (...args: Parameters<typeof list>) => {
          if (args[0] === sourceFiles(row))
            throw Object.assign(new Error('ENOENT'), {
              code: 'ENOENT',
              path: path.join(sourceFiles(row), 'gone'),
            });
          return list(...args);
        });
    if (fault === 'the attachments cannot be listed')
      jest
        .spyOn(fs, 'readdir')
        .mockImplementation(async (...args: Parameters<typeof list>) => {
          if (args[0] === sourceFiles(row))
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return list(...args);
        });
    if (fault === 'the plans file cannot be read')
      jest
        .spyOn(fs, 'readFile')
        .mockImplementation(async (...args: Parameters<typeof read>) => {
          if (args[0] === sourcePlans(row) && args[1] === undefined)
            throw Object.assign(new Error('EIO'), { code: 'EIO' });
          return read(...args);
        });
    await refusedAndKept(row);
  });

  it('Finish archive answers that the newest attachments and plans were not saved, and removes nothing', async () => {
    const row = await stopped(
      'stopped/finish-fault',
      'at the wipe of the chats',
      (row) =>
        put(row, 'old.txt', 'OLD FILE', [plan(row, 'plan-old', 'OLD PLAN')]),
    );
    await put(row, 'new.txt', 'NEW FILE', [plan(row, 'plan-new', 'NEW PLAN')]);
    await writeFile(path.join(sourceFiles(row), 'old.txt'), 'CHANGED FILE');
    const { copyFile: copy } = fs;
    jest
      .spyOn(fs, 'copyFile')
      .mockImplementation((...args: Parameters<typeof copy>) => {
        const [, target] = args;
        if (typeof target === 'string' && target.endsWith('.adding'))
          return Promise.reject(
            Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }),
          );
        return copy(...args);
      });
    const [entry] = (await listWorktreeRecovery({ workspaceId: PROJECT }))
      .entries;
    if (!entry?.diagnosis) throw new Error('Expected a record to finish');
    const { operationId, revision } = entry.diagnosis;
    expect(
      await finishWorktreeRecovery({
        workspaceId: PROJECT,
        operationId,
        revision,
      }),
    ).toEqual({ status: 'refused', check: 'payload-not-saved' });
    expect(await readFile(path.join(sourceFiles(row), 'old.txt'), 'utf8')).toBe(
      'CHANGED FILE',
    );
    expect(await readFile(sourcePlans(row), 'utf8')).toContain('NEW PLAN');
    expect(await rowIds()).toContain(row.uuid);
  });

  it('a first Archive keeps an attachment that cannot be read whole at once', async () => {
    const row = await createWorktree('stopped/large');
    await put(row, 'large.bin', 'LARGE FILE', []);
    const whole = refuseWholeReadOf('large.bin');
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    whole.mockRestore();
    expect(await readFile(path.join(keptFiles(row), 'large.bin'), 'utf8')).toBe(
      'LARGE FILE',
    );
  });

  it('adds a new and a changed attachment whose names have 255 bytes', async () => {
    const fresh = `${'n'.repeat(251)}.txt`;
    const changed = `${'é'.repeat(125)}c.txt`;
    const row = await stopped(
      'stopped/long-names',
      'at the wipe of the chats',
      (row) => put(row, changed, 'OLD FILE', []),
    );
    await put(row, changed, 'NEW FILE', []);
    await writeFile(path.join(sourceFiles(row), fresh), 'NEW FILE');
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const names = await readdir(keptFiles(row));
    const copy = names.find((name) => name.startsWith(`${'é'.repeat(121)}-`));
    expect([names.includes(fresh), names.includes(changed)]).toEqual([
      true,
      true,
    ]);
    expect(copy && Buffer.byteLength(copy)).toBe(255);
    expect(
      copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
    ).toBe('NEW FILE');
  });

  it('adds a new and a changed attachment in a subfolder', async () => {
    const log = (id: string): string =>
      path.join('watcher-output', id, 'attempt-1.log');
    const write = async (
      row: WorktreeData,
      file: string,
      words: string,
    ): Promise<void> => {
      const at = path.join(sourceFiles(row), file);
      await mkdir(path.dirname(at), { recursive: true });
      await writeFile(at, words);
    };
    const row = await stopped(
      'stopped/subfolder',
      'at the wipe of the chats',
      async (row) => {
        await write(row, log('w1'), 'OLD LOG');
        await write(row, log('w3'), `${'x'.repeat(200_000)}A`);
      },
    );
    await write(row, log('w1'), 'NEW LOG');
    await write(row, log('w3'), `${'x'.repeat(200_000)}B`);
    await write(row, log('w2'), 'NEW LOG');
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const kept = (file: string): Promise<string> =>
      readFile(path.join(keptFiles(row), file), 'utf8');
    expect([await kept(log('w1')), await kept(log('w2'))]).toEqual([
      'OLD LOG',
      'NEW LOG',
    ]);
    const copy = (
      await readdir(path.join(keptFiles(row), 'watcher-output', 'w1'))
    ).find((name) => /^attempt-1-[0-9a-f]{8}\.log$/.test(name));
    expect(copy && (await kept(path.join('watcher-output', 'w1', copy)))).toBe(
      'NEW LOG',
    );
    const large = (
      await readdir(path.join(keptFiles(row), 'watcher-output', 'w3'))
    ).find((name) => /^attempt-1-[0-9a-f]{8}\.log$/.test(name));
    expect([
      (await kept(log('w3'))).slice(-2),
      large && (await kept(path.join('watcher-output', 'w3', large))).slice(-2),
    ]).toEqual(['xA', 'xB']);
  });

  it('adds a write-protected attachment after a stop with its bytes', async () => {
    const row = await stopped(
      'stopped/read-only',
      'at the wipe of the chats',
      (row) => put(row, 'locked.txt', 'OLD FILE', []),
    );
    await put(row, 'locked.txt', 'LOCKED FILE', []);
    await fs.chmod(path.join(sourceFiles(row), 'locked.txt'), 0o444);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const copy = (await readdir(keptFiles(row))).find((name) =>
      /^locked-[0-9a-f]{8}\.txt$/.test(name),
    );
    expect([
      await readFile(path.join(keptFiles(row), 'locked.txt'), 'utf8'),
      copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
    ]).toEqual(['OLD FILE', 'LOCKED FILE']);
  });

  it('finishes at the next try after a stopped copy, and a restore shows no file of that copy', async () => {
    const row = await stopped(
      'stopped/copy-stopped',
      'at the wipe of the chats',
      (row) => put(row, 'new.txt', 'OLD FILE', []),
    );
    await put(row, 'new.txt', 'NEW FILE', []);
    const { copyFile: copy } = fs;
    let stops = 1;
    const stop = jest
      .spyOn(fs, 'copyFile')
      .mockImplementation(async (...args: Parameters<typeof copy>) => {
        const [, target] = args;
        await copy(...args);
        if (
          typeof target === 'string' &&
          target.endsWith('.adding') &&
          stops-- > 0
        )
          throw Object.assign(new Error('stopped here'), { code: 'EIO' });
      });
    expect(await rejectionOf(order(row))).toContain(NOT_ADDED);
    stop.mockRestore();
    await settleDetachedWork();
    const left = async (): Promise<string[]> =>
      (await readdir(path.dirname(keptFiles(row)))).filter((name) =>
        name.endsWith('.adding'),
      );
    expect(await left()).toHaveLength(1);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect((await readdir(keptFiles(row))).sort()).toEqual([
      expect.stringMatching(/^new-[0-9a-f]{8}\.txt$/),
      'new.txt',
    ]);
    const restored = await restoreArchivedContainer(PROJECT, row.uuid);
    const names = await readdir(
      getWorktreeAttachmentsDir(PROJECT, restored.restoredWorktreeId ?? ''),
      { recursive: true },
    );
    expect(names.filter((name) => name.endsWith('.adding'))).toEqual([]);
    expect(names).toContain('new.txt');
  });

  it.each([
    'at the last moment before the data hold',
    'after the data hold and before the compare',
  ] as const)(
    'a plan saved during a first archive %s is in the archive or meets the hold, and the plan from before stays',
    async (moment) => {
      jest
        .spyOn(planPersistence, 'deleteTrackedPlansForWorktree')
        .mockImplementation((projectId, worktreeId) =>
          rm(trackedPlansFileUnder(getDataDir(), projectId, worktreeId), {
            force: true,
          }),
        );
      const row = await createWorktree(`first/plan-during-${moment.length}`);
      await put(row, 'notes.txt', 'NOTES', [
        plan(row, 'plan-before', 'PLAN BEFORE'),
      ]);
      const events: string[] = [];
      let copiedAtHold = false;
      const undo = setWorkspaceTargetHoldConfirmer(
        async (_, __, hold): Promise<() => void> => {
          if (hold === 'dataCleanup' && !events.includes('hold')) {
            copiedAtHold = (await keptPlans(row)).includes('PLAN BEFORE');
            if (moment === 'at the last moment before the data hold')
              await writeJson(sourcePlans(row), {
                version: 1,
                plans: [
                  plan(row, 'plan-before', 'PLAN BEFORE'),
                  plan(row, 'plan-during', 'PLAN DURING'),
                ],
              });
            events.push('hold');
          }
          return (): void => undefined;
        },
      );
      const add = archivedContainers.addMissingToArchive;
      jest
        .spyOn(archivedContainers, 'addMissingToArchive')
        .mockImplementation((...args: Parameters<typeof add>) => {
          events.push('compare');
          return add(...args);
        });
      try {
        await expect(order(row)).resolves.toMatchObject({ success: true });
      } finally {
        undo();
      }
      await settleDetachedWork();
      expect(events).toEqual(['hold', 'compare']);
      expect(copiedAtHold).toBe(true);
      const plans = await keptPlans(row);
      expect([
        plans.includes('PLAN BEFORE'),
        plans.includes('PLAN DURING'),
      ]).toEqual([true, moment === 'at the last moment before the data hold']);
    },
  );

  it('keeps a different file that has the name of the copy, and adds the new attachment at the next free name', async () => {
    const tag = createHash('sha256')
      .update('NEW FILE')
      .digest('hex')
      .slice(0, 8);
    const row = await stopped(
      'stopped/taken-name',
      'at the wipe of the chats',
      (row) => put(row, 'notes.txt', 'OLD FILE', []),
    );
    await writeFile(
      path.join(keptFiles(row), `notes-${tag}.txt`),
      'OTHER FILE',
    );
    await put(row, 'notes.txt', 'NEW FILE', []);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const kept = (name: string): Promise<string> =>
      readFile(path.join(keptFiles(row), name), 'utf8');
    expect([
      await kept('notes.txt'),
      await kept(`notes-${tag}.txt`),
      await kept(`notes-${tag}-2.txt`),
    ]).toEqual(['OLD FILE', 'OTHER FILE', 'NEW FILE']);
  });

  it('keeps a link under the name of the copy, also one that points to nothing, and adds the new attachment at the next free name', async () => {
    const tag = createHash('sha256')
      .update('NEW FILE')
      .digest('hex')
      .slice(0, 8);
    const row = await stopped(
      'stopped/link-name',
      'at the wipe of the chats',
      (row) => put(row, 'notes.txt', 'OLD FILE', []),
    );
    const live = path.join(sourceFiles(row), 'notes.txt');
    const gone = path.join(sourceFiles(row), 'gone.txt');
    await symlink(live, path.join(keptFiles(row), `notes-${tag}.txt`));
    await symlink(gone, path.join(keptFiles(row), `notes-${tag}-2.txt`));
    await put(row, 'notes.txt', 'NEW FILE', []);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const kept = (name: string): string => path.join(keptFiles(row), name);
    expect([
      await fs.readlink(kept(`notes-${tag}.txt`)),
      await fs.readlink(kept(`notes-${tag}-2.txt`)),
      await readFile(kept(`notes-${tag}-3.txt`), 'utf8'),
    ]).toEqual([live, gone, 'NEW FILE']);
  });

  it('adds a new plan whose ID is empty', async () => {
    const row = await stopped(
      'stopped/empty-id',
      'at the wipe of the chats',
      (row) => put(row, 'notes.txt', 'NOTES', []),
    );
    await writeJson(sourcePlans(row), {
      version: 1,
      plans: [plan(row, '', 'NEW PLAN')],
    });
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect(await keptPlans(row)).toContain('NEW PLAN');
  });

  it('keeps a different plan that has the ID of the copy, and adds the changed plan at the next free ID', async () => {
    const row = await stopped(
      'stopped/taken-id',
      'at the wipe of the chats',
      (row) => put(row, 'notes.txt', 'NOTES', []),
    );
    const live = plan(row, 'plan-kept', 'NEW PLAN');
    if (typeof live !== 'object' || live === null)
      throw new Error('Expected a plan');
    const tag = createHash('sha256')
      .update(JSON.stringify({ ...live, share: 0, updatedAt: 0 }))
      .digest('hex')
      .slice(0, 8);
    await writeJson(getArchivedContainerTrackedPlansPath(PROJECT, row.uuid), {
      version: 1,
      plans: [
        plan(row, 'plan-kept', 'OLD PLAN'),
        plan(row, `plan-kept-${tag}`, 'OTHER PLAN'),
      ],
    });
    await writeJson(sourcePlans(row), { version: 1, plans: [live] });
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const plans = await keptPlans(row);
    expect([
      plans.includes('OLD PLAN'),
      plans.includes('OTHER PLAN'),
      plans.includes(`"id":"plan-kept-${tag}-2"`),
    ]).toEqual([true, true, true]);
    expect(plans.split('NEW PLAN')).toHaveLength(2);
  });

  it('refuses when the service cannot confirm the data hold, removes nothing, and the next try goes on', async () => {
    const row = await stopped(
      'stopped/no-hold',
      'at the wipe of the chats',
      (row) =>
        put(row, 'notes.txt', 'OLD FILE', [plan(row, 'plan-old', 'OLD PLAN')]),
    );
    await put(row, 'notes.txt', 'NEW FILE', [
      plan(row, 'plan-old', 'OLD PLAN'),
      plan(row, 'plan-new', 'NEW PLAN'),
    ]);
    const undo = setWorkspaceTargetHoldConfirmer((_, __, hold) =>
      hold === 'dataCleanup'
        ? Promise.reject(new Error('The background service is away.'))
        : Promise.resolve((): void => undefined),
    );
    try {
      expect(await rejectionOf(order(row))).toContain(NOT_ADDED);
    } finally {
      undo();
    }
    await settleDetachedWork();
    expect(await readdir(keptFiles(row))).toEqual(['notes.txt']);
    expect(
      await readFile(path.join(sourceFiles(row), 'notes.txt'), 'utf8'),
    ).toBe('NEW FILE');
    expect(await readFile(sourcePlans(row), 'utf8')).toContain('NEW PLAN');
    expect(await rowIds()).toContain(row.uuid);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect((await readdir(keptFiles(row))).sort()).toEqual([
      expect.stringMatching(/^notes-[0-9a-f]{8}\.txt$/),
      'notes.txt',
    ]);
    expect(await keptPlans(row)).toContain('NEW PLAN');
  });

  it('adds a changed attachment and plan once over three tries, two of them stopped', async () => {
    const row = await stopped(
      'stopped/three-tries',
      'at the wipe of the chats',
      (row) =>
        put(row, 'notes.txt', 'OLD FILE', [plan(row, 'plan-kept', 'OLD PLAN')]),
    );
    await put(row, 'notes.txt', 'NEW FILE', [
      plan(row, 'plan-kept', 'NEW PLAN'),
    ]);
    await stopTwice(row);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect((await readdir(keptFiles(row))).sort()).toEqual([
      expect.stringMatching(/^notes-[0-9a-f]{8}\.txt$/),
      'notes.txt',
    ]);
    const plans = await keptPlans(row);
    expect([
      plans.split('NEW PLAN').length,
      plans.split('"id":"plan-kept').length,
    ]).toEqual([2, 3]);
  });

  it('keeps a half copy that a stopped try left in the archive, and adds the whole attachment beside it', async () => {
    const row = await stopped(
      'stopped/half-copy',
      'at the wipe of the chats',
      (row) => put(row, 'image.png', 'WHOLE IMAGE', []),
    );
    await writeFile(path.join(keptFiles(row), 'image.png'), 'WHOLE');
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    const names = await readdir(keptFiles(row));
    const copy = names.find((name) => /^image-[0-9a-f]{8}\.png$/.test(name));
    expect([
      await readFile(path.join(keptFiles(row), 'image.png'), 'utf8'),
      copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
    ]).toEqual(['WHOLE', 'WHOLE IMAGE']);
  });

  describe('with the chats of core-daemon', () => {
    const WAYS = {
      Archive: async (row: WorktreeData): Promise<unknown> => {
        await expect(order(row)).resolves.toMatchObject({ success: true });
        return undefined;
      },
      Delete: async (row: WorktreeData): Promise<unknown> => {
        await expect(order(row, 'Delete')).resolves.toMatchObject({
          success: true,
        });
        return undefined;
      },
      'Finish archive': async (): Promise<unknown> => {
        const [entry] = (await listWorktreeRecovery({ workspaceId: PROJECT }))
          .entries;
        if (!entry?.diagnosis) throw new Error('Expected a record to finish');
        const { operationId, revision } = entry.diagnosis;
        const result = await finishWorktreeRecovery({
          workspaceId: PROJECT,
          operationId,
          revision,
        });
        expect(result.status).not.toMatch(/^(refused|interrupted)$/);
        return result;
      },
      'Auto Delete': async (row: WorktreeData): Promise<unknown> => {
        const chats = path.dirname(
          path.dirname(getWorkspaceChatTabsFilePath(PROJECT, row.uuid)),
        );
        for (const folder of [
          'chat-storage-v2',
          'chat-storage-manifests',
          'chats',
          'chat-archives',
          'chat-journals',
        ])
          await ageFiles(
            path.join(chats, folder),
            new Date(Date.now() - 3_600_000),
          );
        await expect(autoDelete(row, 'force')).resolves.toMatchObject({
          status: 'success',
        });
        return undefined;
      },
    } as const;

    it.each(['Archive', 'Delete', 'Finish archive', 'Auto Delete'] as const)(
      'after a stopped Delete, %s keeps a newer chat, a changed attachment and a new plan in the archive, and nothing saved changes',
      async (way) => {
        const row = await stopped(
          `stopped/together-${way.length}`,
          'at the wipe of the chats',
          (row) =>
            put(row, 'notes.txt', 'OLD FILE', [
              plan(row, 'plan-old', 'OLD PLAN'),
            ]),
          'Delete',
        );
        await service().repository.transact(
          { projectId: PROJECT, worktreeId: row.uuid },
          [{ type: 'tab.created', tab: chat('after-stop') }],
          {
            source: 'renderer-command',
            mutationId: `after-stop-${row.uuid}`,
          },
        );
        await put(row, 'notes.txt', 'NEW FILE', [
          plan(row, 'plan-old', 'OLD PLAN'),
          plan(row, 'plan-new', 'NEW PLAN'),
        ]);
        await WAYS[way](row);
        await settleDetachedWork();
        expect(
          (await readArchivedContainerChats(PROJECT, row.uuid)).tabs.map(
            ({ id }) => id,
          ),
        ).toContain('after-stop');
        const names = await readdir(keptFiles(row));
        const copy = names.find((name) =>
          /^notes-[0-9a-f]{8}\.txt$/.test(name),
        );
        expect([
          await readFile(path.join(keptFiles(row), 'notes.txt'), 'utf8'),
          copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
        ]).toEqual(['OLD FILE', 'NEW FILE']);
        const plans = await keptPlans(row);
        expect([
          plans.includes('OLD PLAN'),
          plans.includes('NEW PLAN'),
          /"id": ?"plan-old"/.test(plans),
        ]).toEqual([true, true, true]);
        expect(await rowIds()).not.toContain(row.uuid);
      },
    );
  });

  describe('when the two plans files differ and one cannot be read', () => {
    type Form = 'good' | 'newer' | 'cut';
    const plansFile = (
      row: WorktreeData,
      content: string,
      form: Form,
    ): string => {
      const plans = [plan(row, 'plan-kept', content)];
      const text = JSON.stringify({ version: 1, plans });
      if (form === 'good') return text;
      return form === 'cut'
        ? text.slice(0, -20)
        : text.replace('"source":"claude"', '"source":"a-later-source"');
    };
    async function stoppedWithPlans(
      savedForm: Form,
      laterForm: Form,
    ): Promise<{ row: WorktreeData; saved: string; later: string }> {
      const row = await stopped(
        `stopped/unread-${savedForm}-${laterForm}`,
        'at the wipe of the chats',
        async (row) => {
          await put(row, 'notes.txt', 'NOTES', []);
          await writeFile(
            sourcePlans(row),
            plansFile(row, 'OLD PLAN', savedForm),
          );
        },
      );
      const later = plansFile(row, 'NEW PLAN', laterForm);
      await writeFile(sourcePlans(row), later);
      return { row, saved: plansFile(row, 'OLD PLAN', savedForm), later };
    }

    it.each<[string, Form, Form]>([
      ['the one of the worktree', 'good', 'cut'],
      ['the saved one', 'newer', 'good'],
      ['each of them', 'newer', 'newer'],
    ])(
      'the archive ends with each file once, byte for byte, after two more stopped tries, and a restore brings both, when %s cannot be read',
      async (_, savedForm, laterForm) => {
        jest
          .spyOn(ledger, 'recordLedgerRestoreIntent')
          .mockResolvedValue('recorded');
        const { row, saved, later } = await stoppedWithPlans(
          savedForm,
          laterForm,
        );
        await stopTwice(row);
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        expect(await rowIds()).not.toContain(row.uuid);
        expect(await keptPlans(row)).toBe(saved);
        const kept = { 'notes.txt': 'NOTES', 'later-plans-1.json': later };
        expect(await filesOf(keptFiles(row))).toEqual(kept);

        const name = unreadPlans(row.uuid);
        const restored = await restoreNow(row.uuid);
        expect(restored).toMatchObject(
          savedForm === 'good'
            ? { plans: [{ content: 'OLD PLAN' }], notes: [] }
            : { plans: [], notes: [noteOf(name)] },
        );
        expect(restored.attachments).toEqual(
          savedForm === 'good' ? kept : { ...kept, [name]: saved },
        );
      },
    );

    it('other content of the same size, a link and a large file under the names stay, and the plans file gets the next free name', async () => {
      const { row, later } = await stoppedWithPlans('newer', 'newer');
      const kept = (n: number): string =>
        path.join(keptFiles(row), `later-plans-${n}.json`);
      const other = later.replace('NEW PLAN', 'OUR PLAN');
      await writeFile(kept(1), other);
      await symlink(sourcePlans(row), kept(2));
      await writeFile(kept(3), 'LARGE FILE');
      const whole = refuseWholeReadOf('later-plans-3.json');
      await expect(order(row)).resolves.toMatchObject({ success: true });
      await settleDetachedWork();
      whole.mockRestore();
      expect([
        await contentsOf(kept(1)),
        await fs.readlink(kept(2)),
        await contentsOf(kept(3)),
        await contentsOf(kept(4)),
      ]).toEqual([other, sourcePlans(row), 'LARGE FILE', later]);
    });
  });

  it('CONTROL: an ordinary finish after a stop, with nothing new at the source, leaves the names and bytes of the archive as they were', async () => {
    const row = await stopped(
      'stopped/ordinary',
      'at the wipe of the chats',
      (row) =>
        put(row, 'notes.txt', 'OLD FILE', [plan(row, 'plan-kept', 'OLD PLAN')]),
    );
    expect(await readdir(keptFiles(row))).toEqual(['notes.txt']);
    const archived = async (): Promise<string[]> => [
      ...(await Promise.all(
        (await readdir(keptFiles(row)))
          .sort()
          .map(
            async (name) =>
              `${name} ${await readFile(path.join(keptFiles(row), name), 'utf8')}`,
          ),
      )),
      await keptPlans(row),
    ];
    const before = await archived();
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect(await archived()).toEqual(before);
  });

  it('CONTROL: the start of the app leaves a stopped removal alone, with its new attachment and plan at the source', async () => {
    const row = await stopped(
      'stopped/boot',
      'at the wipe of the chats, checkout missing before',
    );
    await put(row, 'new.txt', 'NEW FILE', [plan(row, 'plan-new', 'NEW PLAN')]);
    const { reconcileGitPendingWorktrees } =
      await import('../worktree-boot-recovery');
    await reconcileGitPendingWorktrees();
    await settleDetachedWork();
    expect(await readFile(path.join(sourceFiles(row), 'new.txt'), 'utf8')).toBe(
      'NEW FILE',
    );
    expect(await readFile(sourcePlans(row), 'utf8')).toContain('NEW PLAN');
    expect(await rowIds()).toContain(row.uuid);
  });

  it('CONTROL: a first Archive with a damaged plans file archives its bytes as they are', async () => {
    jest
      .spyOn(planPersistence, 'deleteTrackedPlansForWorktree')
      .mockImplementation((projectId, worktreeId) =>
        rm(trackedPlansFileUnder(getDataDir(), projectId, worktreeId), {
          force: true,
        }),
      );
    const row = await createWorktree('stopped/damaged-plans');
    await mkdir(path.dirname(sourcePlans(row)), { recursive: true });
    await writeFile(sourcePlans(row), '{"version":1,"plans":[{"DAMAGED');
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect(await keptPlans(row)).toBe('{"version":1,"plans":[{"DAMAGED');
  });

  it('CONTROL: a first Archive with a link among the attachments keeps the same link', async () => {
    const row = await createWorktree('stopped/link');
    await mkdir(sourceFiles(row), { recursive: true });
    await writeFile(path.join(sourceFiles(row), 'target.txt'), 'TARGET');
    await symlink('target.txt', path.join(sourceFiles(row), 'link.txt'));
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect(await fs.readlink(path.join(keptFiles(row), 'link.txt'))).toBe(
      'target.txt',
    );
  });

  it('CONTROL: a first Archive keeps its attachments and plans as before', async () => {
    const row = await createWorktree('stopped/control');
    await put(row, 'new.txt', 'NEW FILE', [plan(row, 'plan-new', 'NEW PLAN')]);
    await expect(order(row)).resolves.toMatchObject({ success: true });
    await settleDetachedWork();
    expect(await readdir(keptFiles(row))).toEqual(['new.txt']);
    expect(await keptPlans(row)).toContain('NEW PLAN');
  });
});
