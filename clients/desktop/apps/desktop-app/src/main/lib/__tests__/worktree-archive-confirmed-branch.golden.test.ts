import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import type * as AutomationDaemon from '../../__tests__/helpers/automation-daemon';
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
jest.mock('../code-graph-eager-seed', () => ({
  eagerSeedNewWorktreeCodeGraph: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../archive/desktop-archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('../../archive/desktop-archive-io-engine')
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
  ...jest.requireActual<Record<string, unknown>>(
    '../../canopy-runtime/daemon-chat-sessions-route',
  ),
  readDaemonChatActiveSessions: jest.fn(() => Promise.resolve(null)),
}));

jest.mock('../daemon-plan-write-route', () =>
  jest
    .requireActual<typeof InProcessPlanWrites>(
      '../../__tests__/helpers/in-process-plan-writes',
    )
    .inProcessPlanWriteRoute(),
);

import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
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
import os from 'node:os';
import path from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type AppAdvisorWatcherSummary,
  type WorktreeData,
  type ChatTabsFile,
} from '@canopy/desktop-shared/types';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import { ageFiles } from './fixtures/daemon-chat-host-session';
import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import type * as ArchiveStorage from '../daemon-archive-storage-route';
import type * as InProcessPlanWrites from '../../__tests__/helpers/in-process-plan-writes';
import type * as ArchiveIoRunner from '../../archive/desktop-archive-io-runner';
import type * as ArchiveIoEngine from '../../archive/desktop-archive-io-engine';
import type * as DaemonArchiveReads from '../../../../../core-daemon/src/archive-execution-reads';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { captureWorkEntryArchivedContainer } from '../archived-container-capture';
import * as archivedContainers from '../archived-containers';
import * as restoreRecords from '../archived-container-restore-records';
import * as planPersistence from '../plan-persistence';
import * as ledgerLifecycle from '../../ledger/lifecycle';
import * as liveCleanup from '../worktree-live-cleanup';
import * as scriptExecution from '../script-execution';
import * as scriptsService from '../../services/scripts-service';
import {
  CORE_WORKSPACE_ITEM_GRANTS,
  CoreWorktreeArchiveParamsSchema,
  CoreWorktreeCreateParamsSchema,
  CoreWorktreeDeleteParamsSchema,
} from '@canopy/protocol/canopy-core';
import { registerProjectHandlers } from '../../ipc/projects';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { registerChatProjectHandlers } from '../../ipc/chat-projects';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { encodeWorkspaceItemId } from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import { registerArchivedContainerHandlers } from '../../ipc/archived-containers';
import * as automationsService from '../../automations/service';
import * as pipelineOwner from '../../pipelines/daemon-pipeline-owner';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import { resetDaemonChatToPoint } from '../../canopy-runtime/daemon-chat-lifecycle-instructions-route';
import * as checkoutWrites from '../../canopy-runtime/daemon-checkout-write-route';
import { remoteBridgeRemovalCheck } from '../../remote-control/host/removal-authorization';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { COLLECTIONS_CHANNELS } from '@canopy/desktop-shared/constants/collection-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { PIPELINE_CHANNELS } from '@canopy/desktop-shared/constants/ipc-channels';
import { INSTALLED_ITEM_CHANNELS } from '@canopy/desktop-shared/types/installed-items';
import { cloudAccountCredentialDigest } from '@canopy/core-runtime/node/cloud-account/authority';
import * as splitPreviewAccess from '../../canopy-runtime/electron-daemon-split-preview-access';
import * as daemonRuntimeClient from '../../canopy-runtime/electron-daemon-runtime-client';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import { definitionSendOptions } from '../../canopy-runtime/daemon-pipeline-definition-import';
import * as definitionDispatch from '../../canopy-runtime/pipeline-definition-dispatch';
import * as accountStore from '../canopy-cloud-account-store';
import * as accountProvisioning from '../../canopy-cloud/daemon-account-provisioning';
import * as cloudClient from '../../canopy-cloud/client';
import * as cloudConfig from '../../canopy-cloud/config';
import * as hostedFeatures from '../../local-only/hosted-features';
import * as splitTemporaryWorkspace from '../split-temporary-workspace';
import * as orgProjectMoveDeps from '../org-project-move-deps';
import { createOrgProjectMover } from '../org-project-move';
import { createOrgMemberCodeCreator } from '../org-member-code-create';
import { createOrgMemberMultiRepoCreator } from '../org-member-multi-repo-create';
import {
  createOrgProjectMaterialization,
  type OrgProjectMaterializationDeps,
} from '../org-project-materialization';
import * as gitTreeSnapshot from '@canopy/core-runtime/node/git/git-tree-snapshot';
import * as githubPoller from '../github-poller';
import { resetChatToPoint } from '../chat-reset-to-point';
import * as agentSession from '@canopy/core-runtime/node/agent/session';
import { removeWorkspaceTarget } from '../auto-archive';
import * as autoArchive from '../auto-archive';
import * as autoArchiveBranches from '../auto-archive-branches';
import type * as WatcherStoreRoute from '../daemon-watcher-store-route';
import { runAsLocalFenceHolder } from '../../app-advisor/local-fence-holder';
import * as backgroundContext from '../../services/background-execution-context';
import * as daemonHealth from '../../canopy-runtime/electron-daemon-health';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import {
  archiveMultiRepoWorktreeInCore,
  archiveSingleRepoWorktreeInCore,
} from '@canopy/core-runtime/node/w5/worktree-archive';
import * as transientRetry from '../transient-error-retry-service';
import * as windowSend from '../window-send';
import * as gitModule from '../git';
import * as removeTreeModule from '../remove-tree-without-asar';
import {
  setWorkspaceTargetHoldConfirmer,
  withWorkspaceTargetAutoArchiveLease,
} from '../workspace-target-exclusion';
import * as browserLifecycle from '../../browser/browser-profile-lifecycle';
import * as bridgeWindow from '../../remote-control/host/bridge-window';
import { BrowserRetirementTimeoutError } from '../browser-retirement-deadline';
import { BrowserProfileService } from '../../browser/browser-profile-service';
import {
  archiveMultiRepoWorktree,
  archiveSingleRepoWorktree,
  warningRequiresDestructiveCleanup,
} from '../worktree-service';
import { getCanopyJsonPath } from '@canopy/desktop-shared/node/lib/canopy-json';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import { registerWorktreeDiscardHandlers } from '../../ipc/worktree-discard';
import { READ_ONLY_SCOPE_ERROR } from '../read-only-scope';
import { getWorktreeAttachmentsDir } from '../paths';
import { restoreArchivedContainer } from '../archived-container-restore';
import {
  listArchivedContainerManifests,
  readArchivedContainerChats,
  readArchivedContainerTrackedPlans,
} from '../archived-containers';
import { reconcileGitPendingWorktrees } from '../worktree-boot-recovery';
import {
  readWorktreeSummary,
  writeWorktreeSummarySnapshot,
} from '../worktree-summary-persistence';
import { isRecord } from '../type-guards';
import {
  setArchivedContainerGitIoExecutorForTests,
  workspaceRootPayloadDigest,
} from '../archived-container-git';
import {
  acquireSplitDestinationWorktreeClaim,
  releaseSplitDestinationWorktreeClaim,
} from '../../services/split-lock-service';
import {
  getArchivedContainerAttachmentsDir,
  getArchivedContainerDir,
  getArchivedContainerGitStateStagedPath,
  getArchivedContainerManifestPath,
  getArchivedContainersRootDir,
  getDataDir,
  getW5DestructiveLifecycleDir,
  getWorkspaceChatJournalFilePath,
  getWorkspaceChatTabsFilePath,
  getWorkspaceConfigPath,
  getWorkspaceIndexFilePath,
  getWorkspaceTrackedPlansFilePath,
  getWorkspaceWorkEntriesFilePath,
  getAgentObservabilityAuditDayFilePath,
  getChatProjectChatTabsFilePath,
  getChatProjectProjectFilePath,
  getWorktreeDataDir,
  getWorktreeDir,
  getWorkspaceWorktreesFilePath,
  installDesktopWorktreeRowSource,
} from '../paths';
import * as chatTabsReader from '../chat-tabs-reader';
import {
  hasUnfinishedWorkspaceDeletion,
  readDirectoryStatIdentity,
  readInFlightWorktreeDestructiveOperations,
  readWorkspaceDestructiveRecoveries,
  reportDestructiveRecovery,
} from '../w5-destructive-recovery';
import { recordWorktreeActivity } from '../worktree-observer-records';
import {
  readWorkspaceWorktrees,
  updateWorkspaceWorktrees,
} from '../workspace-persistence';
import * as archiveFailures from '../archive-failure-telemetry';
import * as archivedGit from '../archived-container-git';
import * as archiveRecovery from '../archived-container-recovery';
import { setAsideWorktreeRecovery } from '../worktree-recovery-set-aside';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { registerWorktreeHandlers } from '../../ipc/worktrees';
import * as branchCheck from '../worktree-archive-branch-check';
import * as appErrorPolicy from '../../ipc/app-error-policy';
import { archiveRefusalOutcome } from '@canopy/app-state';
import { getAppErrorDefinition } from '@canopy/protocol/app-errors';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { listWorktreeRecovery } from '../worktree-recovery-description';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { ArchiveIoOperationRequest } from '@canopy/core-runtime/node/archive/io/archive-io-protocol';
import type { ArchiveWorktreeResponse } from '@canopy/desktop-shared/types';
import type { DestructiveRecoveryRecord } from '../w5-destructive-recovery';
import { getWorktreeItemStore } from '../worktree-item-store';
import { getWorkspaceDir } from '../paths';
import { deleteWorkspaceById } from '../workspace-deletion';
import { finishWorktreeRecovery } from '../worktree-recovery-finish';
import fsPromises from 'node:fs/promises';
import { trackedPlansFileUnder } from '@canopy/core-runtime/node/plans/tracked-plans-path';
import { destructiveJournalTransport } from '../../canopy-runtime/daemon-destructive-journal-client';
import {
  armArchiveOnMerge,
  disarmWorkEntryAutoDeleteByUser,
  listWorkEntryAutoDeleteSnapshots,
  setWorkEntryAutoDeleteFromAgent,
  startWorkEntryAutoDeleteScheduler,
} from '../work-entry-auto-delete';
import * as archiveOnMergeStore from '../work-entry-auto-delete/archive-on-merge';
import { readArms } from '../work-entry-auto-delete/store';
import * as botEntryGuard from '../../bots/bot-entry-guard';
import {
  getArchiveOnMergeFilePath,
  getWorkspaceWorkEntryAutoDeleteFilePath,
} from '../paths';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import {
  McpHttpProxyService,
  type CanopyWorktreeSessionRoute,
} from '../../mcp/http-proxy-service';
import { canopyRouteFixtures } from '../../mcp/__tests__/helpers/canopy-route-fixtures';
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
import { deleteTrackedPlanForIpc } from '../../ipc/plans';
import {
  getArchivedContainerChatsPath,
  getArchivedContainerTrackedPlansPath,
  getCodeReviewRegistryFilePath,
  getPlanExploreRegistryFilePath,
} from '../paths';
import { createTrackedPlan, listTrackedPlans } from '../plan-persistence';
import {
  readAllSidebarItems,
  refreshWorkspaceRegistries,
} from '../sidebar-items';
import { pendingWorktreeDataPurges } from '../worktree-data-purge-queue';
import * as chatScopeDeletionRoute from '../../canopy-runtime/daemon-chat-scope-queue-deletion';
import * as chatScopeRoute from '../../canopy-runtime/daemon-chat-scope-route';
import * as reviewScheduler from '../../canopy-runtime/core-review-scheduler';
import {
  activateWorkEntryWorkspace,
  createWorkEntry,
  listWorkEntries,
  removeWorkEntryRow,
} from '../cowork-work-entries';
import { resolveTrackedPlansFilePath } from '../resolve-worktree';
import * as workspaceRecords from '../workspace-record-decision-port';
import * as chatHistoryRoute from '../../canopy-runtime/daemon-chat-history-route';
import * as chatPluginRoute from '../daemon-chat-plugin-route';
import { migrateStandaloneChatToCowork } from '../cowork-migration';
import {
  flatChatSplitTestExports,
  migrateCoworkChatsToWorkEntries,
} from '../cowork-work-entry-migration';
import * as terminalDrivenChat from '../terminal-driven-chat';
import * as flatSplitRoute from '../../canopy-runtime/daemon-chat-scope-flat-split-route';
import { KeyedAsyncLock } from '@canopy/core-runtime/node/keyed-async-lock';
import { sweepExpiredWorkEntryArchives } from '../../../../../core-daemon/src/expired-work-entry-archives';
import {
  coworkMigrationMapTestExports,
  getCoworkWorkspaceIdForLegacyChatProject,
  writeCoworkMigrationMap,
} from '../cowork-migration-map';

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === 'object' && address ? address.port : 0;
}
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  lifecycleJournalSlotName,
  readDestructiveJournal,
} from '@canopy/core-runtime/node/w5/destructive-journal';
import { createWorktreeDiscardService } from '@canopy/core-runtime/node/worktree/discard';
import { createDaemonWorktreeDiscardGitPort } from '../../../../../core-daemon/src/worktree-discard';
import * as discardRoute from '../daemon-worktree-discard-route';
import * as removalAdmission from '../daemon-worktree-removal-admission';
import { describeWorktreeDiscard } from '../worktree-discard';
import { NODE_INSTRUCTION_FILE_READS } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { createWorkspaceReadinessReader } from '@canopy/core-runtime/node/worktree/workspace-readiness';
import {
  desktopSharedCanopyJsonSource,
  desktopSharedHookNormalizer,
  desktopSharedWorkspaceConfigNormalizer,
} from '../../../../../core-daemon/src/canopy-json-source';
import { runCreateWorktreeHostAction } from '../../pipelines/host-create-worktree';
import * as preferencesStore from '../preferences-store';
import * as hostedTurns from '../../canopy-runtime/daemon-chat-provider-event-route';
import * as mainProcessLogging from '../main-process-logging';
import { setDaemonChatWorkSourceForTests } from '../../canopy-runtime/daemon-chat-work';
import { registerAutoDeleteDaemonChatsSuite } from './auto-delete-daemon-chats-suite';
import {
  buildCodeReviewScopeKey,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  listCodeReviewTargets,
  registerCodeReviewTarget,
} from '../code-review-registry';
import { updatePreferencesFile } from '../preferences-store';

const TEST_TIMEOUT_MS = 60_000;
const FIXTURE_PARENT =
  process.platform === 'linux' && existsSync('/dev/shm')
    ? '/dev/shm'
    : os.tmpdir();
const PROJECT = 'single';

const LOCAL_USER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'renderer',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

let repositoryTemplate: string | undefined;
afterAll(() => {
  if (repositoryTemplate)
    rmSync(repositoryTemplate, { recursive: true, force: true });
});

function createRepository(root: string): string {
  repositoryTemplate ??= buildRepository(
    mkdtempSync(path.join(FIXTURE_PARENT, 'canopy-removal-template-')),
  );
  cpSync(repositoryTemplate, root, { recursive: true });
  const work = path.join(root, 'app');
  git(work, ['remote', 'set-url', 'origin', path.join(root, 'app.git')]);
  git(work, ['update-index', '-q', '--refresh']);
  return work;
}

function buildRepository(root: string): string {
  const origin = path.join(root, 'app.git');
  const work = path.join(root, 'app');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  git(origin, ['config', 'core.hooksPath', os.devNull]);
  execFileSync('git', ['clone', '-q', '-o', 'origin', origin, work]);
  git(work, ['config', 'core.hooksPath', os.devNull]);
  git(work, ['config', 'user.name', 'Canopy Test']);
  git(work, ['config', 'user.email', 'test@canopy.example']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  execFileSync('git', ['checkout', '-q', '-b', 'main'], { cwd: work });
  execFileSync('sh', ['-c', 'echo base > README.md'], { cwd: work });
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'base']);
  git(work, ['push', '-q', '-u', 'origin', 'main']);
  return root;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function rowOf(worktreeId: string): Promise<WorktreeData> {
  const row = (await readWorkspaceWorktrees(PROJECT)).find(
    (entry) => entry.uuid === worktreeId,
  );
  if (!row) throw new Error(`No persisted row for ${worktreeId}`);
  return row;
}

async function contentsOf(filePath: string): Promise<string | null> {
  return readFile(filePath, 'utf8').catch(() => null);
}

async function appStateOf(
  worktreeId: string,
  projectId = PROJECT,
): Promise<unknown> {
  return {
    chatTabs: await contentsOf(
      getWorkspaceChatTabsFilePath(projectId, worktreeId),
    ),
    chatJournal: await contentsOf(
      getWorkspaceChatJournalFilePath(projectId, worktreeId),
    ),
    data: (
      await readdir(getWorktreeDataDir(projectId, worktreeId), {
        recursive: true,
      }).catch(() => [])
    ).sort(),
  };
}

async function refusalOf(
  answer: Promise<unknown>,
): Promise<{ code: string; kind: string } | undefined> {
  const thrown = await answer.then(
    () => {
      throw new Error('Expected the archive to be refused');
    },
    (error: unknown) => error,
  );
  if (!(thrown instanceof Error)) throw thrown;
  const payload = JSON.parse(thrown.message) as {
    appError?: { code: string; kind: string };
  };
  return payload.appError;
}

describe('CAN-4098 worktree discard and archive revision', () => {
  const PROJECT_ID = 'removal';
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
    grants: [
      'core.worktree.read',
      'core.worktree.write',
      'core.workspace.write',
    ],
  };
  const handlers = new Map<string, Handler>();
  const event = {
    sender: { isDestroyed: (): boolean => false, send: (): void => {} },
  } as unknown as IpcMainInvokeEvent;
  let root: string;
  let repo: string;
  let originalDataDir: string | undefined;
  let aliasDataRoot = false;
  let uninstallRowSource: () => void;
  let closeW5Store: (() => Promise<void>) | undefined;
  let runtime: DesktopCanopyDispatcher;
  let inspector: ReturnType<typeof createWorktreeDiscardService>;
  const effects: string[] = [];
  const failing = new Set<string>();
  const spies: { mockRestore: () => void }[] = [];
  const proxies: McpHttpProxyService[] = [];

  beforeAll(() => {
    uninstallRowSource = installDesktopWorktreeRowSource();
  });

  afterAll(() => {
    uninstallRowSource();
  });

  beforeEach(async () => {
    effects.length = 0;
    failing.clear();
    root = await mkdtemp(path.join(FIXTURE_PARENT, 'canopy-removal-'));
    await mkdir(path.join(root, 'repos'), { recursive: true });
    repo = createRepository(path.join(root, 'repos'));
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = path.join(root, 'data');
    if (aliasDataRoot) {
      const realData = path.join(root, 'real-data');
      await mkdir(realData);
      await symlink(
        await realpath(realData),
        process.env.CANOPY_DATA_DIR,
        'junction',
      );
    }
    await writeJson(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        {
          id: PROJECT_ID,
          name: 'Removal',
          type: 'single-repo',
          color: 'blue',
          collapsed: false,
          order: 0,
        },
      ],
    });
    await writeJson(getWorkspaceConfigPath(PROJECT_ID), {
      version: 1,
      type: 'single-repo',
      repoPath: repo,
      scripts: { teardown: 'echo down' },
    });
    closeW5Store = await installRoutedW5GoldenStore();
    const osName = hostPlatformOperatingSystem();
    inspector = createWorktreeDiscardService({
      dataRoot: await realpath(process.env.CANOPY_DATA_DIR),
      os: osName,
      git: createDaemonWorktreeDiscardGitPort({ os: osName }),
    });
    spies.push(
      jest
        .spyOn(discardRoute, 'describeWorktreeDiscardThroughDaemon')
        .mockImplementation((workspaceId, worktreeId, options) =>
          inspector.describeWorktreeDiscard({
            workspaceId,
            worktreeId,
            ...options,
          }),
        ),
      jest
        .spyOn(discardRoute, 'discardWorktreeThroughDaemon')
        .mockImplementation((request, execute) =>
          inspector.discardWorktree(request, execute),
        ),
    );
    handlers.clear();
    spies.push(
      jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
        handlers.set(channel, handler as Handler);
      }),
    );
    spies.push(
      jest
        .spyOn(scriptExecution, 'runDesktopScript')
        .mockImplementation(
          (
            run: scriptExecution.DesktopScriptRun,
          ): Promise<scriptExecution.DesktopScriptRunOutcome> => {
            const name =
              run.context.kind === 'workspace-repo'
                ? `${run.script.scriptName} ${run.context.repoId}`
                : run.script.scriptName;
            effects.push(`run ${name}`);
            const failed = failing.has(name);
            return Promise.resolve({
              runId: run.runId ?? 'run',
              logRef: null,
              response: {
                success: !failed,
                exitCode: failed ? 1 : 0,
                output: failed ? `${name} exploded` : '',
                timedOut: false,
                durationMs: 0,
              },
            });
          },
        ),
    );
    spies.push(
      jest
        .spyOn(scriptsService, 'cancelWorktreeSetup')
        .mockImplementation((): Promise<void> => {
          effects.push('cancel setup');
          return Promise.resolve();
        }),
    );
    const drain = liveCleanup.cleanupLiveWorktreeState;
    spies.push(
      jest
        .spyOn(liveCleanup, 'cleanupLiveWorktreeState')
        .mockImplementation((...args) => {
          effects.push('drain live state');
          return drain(...args);
        }),
    );
    const port = liveCleanup.electronLiveResourcePort;
    const portDrain = port.drainWorktree.bind(port);
    spies.push(
      jest.spyOn(port, 'drainWorktree').mockImplementation((...args) => {
        effects.push('drain live state');
        return portDrain(...args);
      }),
    );
    runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
    registerProjectHandlers(
      () => null,
      runtime,
      (): CanopyCallerDescriptor => USER,
    );
    registerWorkspaceHandlers(() => null, {
      dispatcher: runtime,
      resolveCaller: (): CanopyCallerDescriptor => USER,
    });
    registerWorktreeHandlers(() => null, {
      dispatcher: runtime,
      resolveCaller: (): CanopyCallerDescriptor => USER,
    });
    registerWorktreeDiscardHandlers({
      dispatcher: runtime,
      resolveCaller: (): CanopyCallerDescriptor => USER,
    });
  }, TEST_TIMEOUT_MS);

  beforeEach(async () => {
    const { createChatScopeDeletion, setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    const { createChatScopeRoute } =
      await import('../../canopy-runtime/daemon-chat-scope-route');
    const { stubDaemonChatScopeWrite } =
      await import('../../__tests__/helpers/chat-state-service-fixture');
    const { refreshWorkspaceRegistries } = await import('../sidebar-items');
    setChatScopeDeletionForTests(
      createChatScopeDeletion({
        route: () =>
          createChatScopeRoute({
            route: () => 'daemon',
            workspaceType: () => 'single-repo',
            registryComplete: () => true,
            hasCodeReviewRow: () => false,
            daemon: stubDaemonChatScopeWrite,
          }),
        revokeScopeSecrets: () => Promise.resolve(),
      }),
    );
    await refreshWorkspaceRegistries();
    const {
      getWorkspaceType,
      listRegisteredWorkspaceIds,
      registerWorkspaceTypes,
    } = await import('../workspace-registry');
    const types: Parameters<typeof registerWorkspaceTypes>[0] = new Map();
    for (const id of listRegisteredWorkspaceIds()) {
      const type = getWorkspaceType(id);
      if (type !== null) types.set(id, type);
    }
    for (const id of ['members', 'members-archive', 'members-trace'])
      types.set(id, 'multi-repo');
    registerWorkspaceTypes(types);
    setDaemonChatWorkSourceForTests({
      queuedChats: () => Promise.resolve([]),
      runningWork: () =>
        Promise.resolve({ runningChatIds: [], backgroundWorkChatIds: [] }),
      waitingRetries: () => Promise.resolve([]),
      savedHookChats: () => Promise.resolve([]),
    });
  });

  afterEach(async () => {
    const { setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    setChatScopeDeletionForTests();
    setDaemonChatWorkSourceForTests();
  });

  afterEach(async () => {
    try {
      for (const proxy of proxies.splice(0)) await proxy.shutdown();
      await settleDetachedWork();
      await runtime.shutdown();
    } finally {
      try {
        await closeW5Store?.();
      } finally {
        setArchivedContainerGitIoExecutorForTests();
        for (const spy of spies.splice(0)) spy.mockRestore();
        if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
        else process.env.CANOPY_DATA_DIR = originalDataDir;
        await rm(root, { recursive: true, force: true });
      }
    }
  }, TEST_TIMEOUT_MS);

  function invoke(channel: string, request: unknown): Promise<unknown> {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`${channel} is unregistered`);
    return Promise.resolve().then(() => handler(event, request));
  }

  let serviceChats: DaemonChats;
  let restartServiceChats: () => Promise<void>;
  function installServiceChats(): () => DaemonChats {
    let service: DaemonChats;
    beforeEach(async () => {
      service = await startDaemonChats(await realpath(getDataDir()));
      serviceChats = service;
      restartServiceChats = async (): Promise<void> => {
        await service.release();
        service = await startDaemonChats(await realpath(getDataDir()));
        serviceChats = service;
      };
      const write: DaemonChats['write'] = (...args) => service.write(...args);
      const createRoute = chatScopeRoute.createChatScopeRoute;
      spies.push(
        jest
          .spyOn(chatScopeRoute, 'createChatScopeRoute')
          .mockImplementation((options) =>
            createRoute({ ...options, daemon: write }),
          ),
      );
      chatScopeDeletionRoute.setChatScopeDeletionForTests(
        chatScopeDeletionRoute.createChatScopeDeletion({
          route: () => chatScopeRoute.createChatScopeRoute(),
          revokeScopeSecrets: () => Promise.resolve(),
        }),
      );
    }, TEST_TIMEOUT_MS);
    afterEach(async () => {
      await settleDetachedWork();
      await service.release();
    }, TEST_TIMEOUT_MS);
    return () => service;
  }

  const NOTES = 'notes';

  async function createNotesProject(): Promise<string> {
    const createdAt = '2026-09-01T00:00:00.000Z';
    await writeJson(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        {
          id: NOTES,
          name: 'Notes',
          type: 'cowork',
          color: 'blue',
          collapsed: false,
          order: 0,
        },
      ],
    });
    await writeJson(getWorkspaceConfigPath(NOTES), {
      version: 1,
      type: 'cowork',
      cowork: { createdAt },
    });
    const tasks = getWorkspaceWorkEntriesFilePath(NOTES);
    await writeJson(tasks, {
      version: 1,
      entries: [{ id: 'task-a', title: 'Task', createdAt }],
    });
    registerChatProjectHandlers({
      dispatcher: runtime,
      resolveCaller: (): CanopyCallerDescriptor => USER,
    });
    spies.push(
      jest
        .spyOn(agentSession, 'destroyWorktreeSessions')
        .mockImplementation((_projectId, worktreeId) => {
          effects.push(`stop ${worktreeId}`);
          return Promise.resolve();
        }),
    );
    effects.length = 0;
    return tasks;
  }

  async function createWorktree(branchName: string): Promise<WorktreeData> {
    const created = (await invoke(IPC_CHANNELS.worktreeCreate, {
      projectId: PROJECT_ID,
      branchName,
    })) as { id: string };
    await settleDetachedWork();
    const row = (await readWorkspaceWorktrees(PROJECT_ID)).find(
      (entry) => entry.uuid === created.id,
    );
    if (!row) throw new Error(`No persisted row for ${created.id}`);
    effects.length = 0;
    return row;
  }

  async function relistWorktree(
    worktreeId: string,
    identity: Partial<Pick<WorktreeData, 'displayName' | 'storageKey'>>,
    projectId = PROJECT_ID,
  ): Promise<void> {
    const row = (await readWorkspaceWorktrees(projectId)).find(
      (entry) => entry.uuid === worktreeId,
    );
    if (!row) throw new Error(`No persisted row for ${worktreeId}`);
    await updateWorkspaceWorktrees(projectId, (rows) =>
      rows.filter((entry) => entry.uuid !== worktreeId),
    );
    await updateWorkspaceWorktrees(projectId, (rows) => [
      ...rows,
      { ...row, ...identity, replica: undefined },
    ]);
    expect(await readWorkspaceWorktrees(projectId)).toContainEqual(
      expect.objectContaining({ uuid: worktreeId, ...identity }),
    );
  }

  const checkoutOf = (row: WorktreeData): string =>
    getWorktreeDir(PROJECT_ID, row.uuid);

  const exists = (filePath: string): Promise<boolean> =>
    access(filePath).then(
      () => true,
      () => false,
    );

  async function journalOf(
    row: WorktreeData,
  ): Promise<Record<string, unknown> | null> {
    const records = await readWorkspaceDestructiveRecoveries(PROJECT_ID);
    const record = records.find((entry) => entry.worktreeId === row.uuid);
    return record ? { ...record } : null;
  }

  async function workflowErrorFor(
    projectId: string,
    branch: string,
  ): Promise<string> {
    const answer = await runCreateWorktreeHostAction(
      {
        projectId,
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
        deadlineAt: Date.now() + TEST_TIMEOUT_MS,
        artifactsDir: path.join(root, 'step'),
        registerTimeoutFinalizer: () => undefined,
      },
    );
    await settleDetachedWork();
    return answer.status === 'failure' ? answer.error : 'made';
  }

  async function rowIds(): Promise<string[]> {
    return (await readWorkspaceWorktrees(PROJECT_ID)).map(
      (entry) => entry.uuid,
    );
  }

  async function archivedIds(): Promise<string[]> {
    return (await listArchivedContainerManifests(PROJECT_ID)).map(
      (manifest) => manifest.originalWorktree?.uuid ?? manifest.id,
    );
  }

  async function expectUntouched(row: WorktreeData): Promise<void> {
    expect(await exists(checkoutOf(row))).toBe(true);
    expect(await rowIds()).toContain(row.uuid);
    expect(await journalOf(row)).toBeNull();
  }

  async function shareCheckout(
    row: WorktreeData,
    projectId = PROJECT_ID,
    create = createWorktree,
  ): Promise<{ other: WorktreeData; work: string }> {
    const other = await create(`${row.branchName}-owner`);
    await relistWorktree(
      other.uuid,
      { displayName: row.displayName },
      projectId,
    );
    const shared = getWorktreeDir(projectId, other.uuid);
    expect(shared).toBe(getWorktreeDir(projectId, row.uuid));
    const work = path.join(shared, 'unsaved.txt');
    await writeFile(work, 'other work\n');
    effects.length = 0;
    return { other, work };
  }

  async function sharedRefusalOf(removal: Promise<unknown>): Promise<string> {
    const answer = await removal.then(
      () => 'removed',
      (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
    );
    return /uses? the same folder/.test(answer) ? 'refused' : answer;
  }

  async function loseSource(): Promise<void> {
    await rm(repo, { recursive: true, force: true });
  }

  function recordOf(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) throw new Error('Expected a record');
    return value;
  }

  async function describeDiscard(
    row: WorktreeData,
    request: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    return recordOf(
      await invoke(IPC_CHANNELS.worktreeDiscardDescribe, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        ...request,
      }),
    );
  }

  async function discard(
    row: WorktreeData,
    confirmation: string,
    request: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    return recordOf(
      await invoke(IPC_CHANNELS.worktreeDiscard, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        confirmation,
        ...request,
      }),
    );
  }

  function confirmationOf(description: Record<string, unknown>): string {
    const { confirmation } = description;
    if (typeof confirmation !== 'string' || !confirmation)
      throw new Error('The description carries no confirmation');
    return confirmation;
  }

  async function rejectionOf(answer: Promise<unknown>): Promise<string> {
    const thrown = await answer.then(
      () => {
        throw new Error('Expected a rejection');
      },
      (error: unknown) => error,
    );
    if (!(thrown instanceof Error)) throw thrown;
    return thrown.message;
  }

  async function interruptedArchive(
    row: WorktreeData,
    step: 'prepare-teardown',
    how: 'fails' | 'stops-after',
    removal: 'archive' | 'project-deletion' = 'archive',
  ): Promise<void> {
    const real = jest.requireMock<typeof ArchiveIoRunner>(
      '../../archive/desktop-archive-io-runner',
    ).runArchiveIoRequest;
    setArchivedContainerGitIoExecutorForTests(async (request, signal) => {
      if (request.type === step && how === 'fails')
        throw new Error(`${step} failed`);
      const result = await real(request, signal);
      if (request.type === step) throw new Error(`stopped after ${step}`);
      return result;
    });
    await rejectionOf(
      removal === 'archive'
        ? invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
          })
        : invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
    );
    setArchivedContainerGitIoExecutorForTests();
  }

  async function expectUnreadableDiscardRoot(
    row: WorktreeData,
    retainedArchives: boolean,
  ): Promise<void> {
    const inspect = (): ReturnType<typeof describeWorktreeDiscard> =>
      describeWorktreeDiscard(PROJECT_ID, row.uuid, { retainedArchives });
    await expect(inspect()).resolves.toMatchObject({ status: 'discardable' });

    const dataRoot = getDataDir();
    const original = fs.realpath;
    const lookup = jest
      .spyOn(fs, 'realpath')
      .mockImplementation((file, options) =>
        file === dataRoot
          ? Promise.reject(new Error('Injected discard root lookup failure'))
          : original(file, options),
      );
    try {
      await expect(inspect()).resolves.toMatchObject({
        status: 'refused',
        refusal: { reason: 'evidence-unreadable' },
        targets: [],
      });
      expect(lookup).toHaveBeenCalledWith(dataRoot);
    } finally {
      lookup.mockRestore();
    }
    expect(effects).toEqual([]);
  }

  async function checkDiscardRootBoundary(
    row: WorktreeData,
    confirmation: string,
  ): Promise<void> {
    const file = path.join(
      getW5DestructiveLifecycleDir(),
      lifecycleJournalSlotName(PROJECT_ID, row.uuid),
    );
    const original = await readFile(file, 'utf8');
    const journal = await readDestructiveJournal(file);
    const checkout = checkoutOf(row);
    const owned = journal.ownedPaths.find((entry) => entry.path === checkout);
    if (!owned) throw new Error('Missing checkout in the archive journal');
    const alias = path.join(root, 'data-alias');
    const inside = path.join(path.dirname(checkout), 'checkout-link');
    await symlink(await realpath(getDataDir()), alias, 'junction');
    await symlink(checkout, inside, 'junction');
    const suffix = path.relative(getDataDir(), checkout);
    const other = path.join(
      getWorkspaceDir('other'),
      path.relative(getWorkspaceDir(PROJECT_ID), checkout),
    );
    const outside = path.join(root, 'outside', suffix);
    await mkdir(outside, { recursive: true });
    await mkdir(other, { recursive: true });
    const traversal = [
      path.dirname(checkout),
      '..',
      path.basename(path.dirname(checkout)),
      path.basename(checkout),
    ].join(path.sep);
    const params = { workspaceId: PROJECT_ID, worktreeId: row.uuid };
    try {
      owned.path = path.join(alias, suffix);
      await writeFile(file, JSON.stringify(journal));
      expect(await inspector.describeWorktreeDiscard(params)).toMatchObject({
        status: 'discardable',
        confirmation,
      });
      const execute = jest.fn(() =>
        Promise.reject(new Error('Unexpected discard effect')),
      );
      for (const target of [inside, outside, other, traversal]) {
        owned.path = target;
        const bytes = JSON.stringify(journal);
        await writeFile(file, bytes);
        expect(await inspector.describeWorktreeDiscard(params)).toMatchObject({
          status: 'refused',
          refusal: { reason: 'evidence-unreadable' },
        });
        expect(
          await describeWorktreeDiscard(PROJECT_ID, row.uuid),
        ).toMatchObject({
          status: 'refused',
          refusal: { reason: 'evidence-unreadable' },
        });
        expect(
          await inspector.discardWorktree({ ...params, confirmation }, execute),
        ).toMatchObject({
          status: 'refused',
          reason: 'evidence-unreadable',
        });
        expect(execute).not.toHaveBeenCalled();
        expect(await exists(target)).toBe(true);
        expect(await readFile(file, 'utf8')).toBe(bytes);
        expect(await exists(checkout)).toBe(true);
      }
      owned.path = path.join(root, 'missing-data-root', suffix);
      await writeJson(file, journal);
      expect(await describeWorktreeDiscard(PROJECT_ID, row.uuid)).toMatchObject(
        {
          status: 'refused',
          refusal: { reason: 'evidence-unreadable' },
        },
      );
      expect(await exists(checkout)).toBe(true);
    } finally {
      await writeFile(file, original);
      await rm(inside);
      await rm(alias);
    }
  }

  function loseArchivedSnapshots(): void {
    const refs = git(repo, [
      'for-each-ref',
      '--format=%(refname)',
      `refs/app/archived-containers/${PROJECT_ID}/`,
    ]).split('\n');
    for (const ref of refs.filter(Boolean))
      git(repo, ['update-ref', '-d', ref]);
    git(repo, ['reflog', 'expire', '--expire=now', '--all']);
    git(repo, ['gc', '--quiet', '--prune=now']);
  }

  function failCheckoutRemovalOnce(): void {
    const engine = jest.requireActual<typeof ArchiveIoEngine>(
      '../../archive/desktop-archive-io-engine',
    );
    const execute = engine.executeArchiveIoRequest;
    let failed = false;
    spies.push(
      jest
        .spyOn(engine, 'executeArchiveIoRequest')
        .mockImplementation((request, signal, hooks) => {
          if (request.type === 'remove-worktree' && !failed) {
            failed = true;
            return Promise.reject(new Error('remove-worktree failed'));
          }
          return execute(request, signal, hooks);
        }),
    );
  }

  function atRemovalLock(before: () => void | Promise<void>): void {
    const lock = gitModule.withWorktreeRemovalLock;
    spies.push(
      jest
        .spyOn(gitModule, 'withWorktreeRemovalLock')
        .mockImplementationOnce((repoPath, operation) =>
          lock(repoPath, async (remove) => {
            await before();
            return operation(remove);
          }),
        ),
    );
  }

  async function readForWire(
    row: WorktreeData,
    workspaceId = PROJECT_ID,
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

  function archiveOnTheWire(
    row: WorktreeData,
    read: { expectedRevision: number; expectedCreatedAt: string },
    workspaceId = PROJECT_ID,
  ): Promise<unknown> {
    return runtime.instruction(
      'core.worktree.archive',
      CoreWorktreeArchiveParamsSchema.parse({
        scope: { workspaceId },
        worktreeId: row.uuid,
        ...read,
        archived: true,
      }),
      { caller: WIRE },
    );
  }

  async function deleteOnTheWire(
    row: WorktreeData,
    workspaceId = PROJECT_ID,
  ): Promise<unknown> {
    const meta = { idempotencyKey: `removal-delete-${row.uuid}` };
    return runtime.instruction(
      'core.worktree.delete',
      CoreWorktreeDeleteParamsSchema.parse({
        scope: { workspaceId },
        worktreeId: row.uuid,
        ...(await readForWire(row, workspaceId)),
        _meta: meta,
      }),
      { caller: WIRE, metadata: meta },
    );
  }

  function autoDelete(
    row: WorktreeData,
    teardown: 'error' | 'force',
    revalidate?: () => Promise<{ deleteBranch?: boolean }>,
  ): ReturnType<typeof removeWorkspaceTarget> {
    return withWorkspaceTargetAutoArchiveLease(PROJECT_ID, row.uuid, () =>
      removeWorkspaceTarget(
        {
          surface: 'single-repo',
          workspaceId: PROJECT_ID,
          workspaceName: 'Removal',
          targetId: row.uuid,
          targetName: row.displayName,
          createdAt: row.createdAt,
          ...(row.lastTouchedAt !== undefined
            ? { lastTouchedAt: row.lastTouchedAt }
            : {}),
          inactivityDays: 7,
          worktree: row,
        },
        { mode: 'delete', teardown, branch: { kind: 'keep' } },
        'auto-delete',
        revalidate,
      ),
    );
  }

  async function withSplitClaim<T>(
    row: WorktreeData,
    work: () => Promise<T>,
  ): Promise<T> {
    acquireSplitDestinationWorktreeClaim(PROJECT_ID, row.uuid);
    try {
      return await work();
    } finally {
      releaseSplitDestinationWorktreeClaim(PROJECT_ID, row.uuid);
    }
  }

  function pairedWhile(isPaired: () => boolean): { mockRestore(): void } {
    const guard = jest
      .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
      .mockReturnValue(isPaired);
    spies.push(guard);
    return guard;
  }

  const REVOKED = { code: 'input.remote_sidebar_change_refused' };

  describe('discard', () => {
    async function saveTeardownAlias(
      row: WorktreeData,
      quarantine: string,
      saved: (target: string) => string,
      legacy = false,
    ): Promise<void> {
      const staged = getArchivedContainerGitStateStagedPath(
        PROJECT_ID,
        row.uuid,
      );
      const descriptor = recordOf(JSON.parse(await readFile(staged, 'utf8')));
      const teardown = recordOf(descriptor.teardown);
      const checkout = checkoutOf(row);
      expect(teardown).toMatchObject({
        canonicalPath: checkout,
        quarantinePath: quarantine,
      });
      if (legacy) {
        expect(descriptor.status).toBe('ready');
        expect(descriptor.pullRequestMetadata).toBeDefined();
        delete descriptor.pullRequestMetadata;
      }
      await writeJson(staged, {
        ...descriptor,
        teardown: {
          ...teardown,
          canonicalPath: saved(checkout),
          quarantinePath: saved(quarantine),
        },
      });
    }

    async function discardWithSavedAlias(
      mode: 'aside' | 'staged' | 'legacy',
    ): Promise<void> {
      const row = await createWorktree(`removal/saved-alias-${mode}`);
      const checkout = checkoutOf(row);
      const alias = path.join(root, 'alternate-data');
      await symlink(await realpath(getDataDir()), alias, 'junction');
      const saved = (target: string): string =>
        path.join(alias, path.relative(getDataDir(), target));
      await interruptedArchive(
        row,
        'prepare-teardown',
        mode === 'aside' ? 'fails' : 'stops-after',
      );
      const file = path.join(
        getW5DestructiveLifecycleDir(),
        lifecycleJournalSlotName(PROJECT_ID, row.uuid),
      );
      const journal = await readDestructiveJournal(file);
      const kind = mode === 'aside' ? 'live-checkout' : 'git-quarantine';
      const location = path.join(
        path.dirname(checkout),
        mode === 'aside'
          ? `.${path.basename(checkout)}.discard-aside-live-checkout`
          : `.${path.basename(checkout)}.archive-quarantine`,
      );
      if (mode === 'aside') {
        const owned = journal.ownedPaths.find(
          (entry) => entry.path === checkout,
        );
        if (!owned?.identity) throw new Error('Missing checkout identity');
        await rename(checkout, location);
        await writeJson(file, {
          ...journal,
          operation: 'worktree-delete',
          steps: [{ phase: 'discard:target:live-checkout', state: 'pending' }],
          ownedPaths: [{ ...owned, path: saved(checkout) }],
        });
      } else {
        await saveTeardownAlias(row, location, saved, mode === 'legacy');
        await writeJson(file, {
          ...journal,
          ownedPaths: journal.ownedPaths.map((owned) => ({
            ...owned,
            path: saved(owned.path),
          })),
        });
      }
      const described = await describeDiscard(row);
      expect(described.status).toBe('discardable');
      expect(described.targets).toContainEqual(
        expect.objectContaining({ kind, path: await realpath(location) }),
      );
      const throughDaemon = inspector.discardWorktree.bind(inspector);
      let enteredDesktop = false;
      const route = jest
        .spyOn(inspector, 'discardWorktree')
        .mockImplementationOnce((params, execute) =>
          throughDaemon(params, () => {
            if (!execute) throw new Error('Missing desktop effect');
            enteredDesktop = true;
            return execute();
          }),
        );
      try {
        const result = await discard(row, confirmationOf(described));
        expect(enteredDesktop).toBe(true);
        if (result.status === 'refused')
          throw new Error(
            `Desktop alias discard refused: ${String(result.reason)}`,
          );
        expect(result.status).toBe('discarded');
        expect(result.removed).toContain(kind);
      } finally {
        route.mockRestore();
      }
      expect(await exists(location)).toBe(false);
      expect(await exists(checkout)).toBe(false);
      expect(await rowIds()).not.toContain(row.uuid);
      expect(await journalOf(row)).toMatchObject({ state: 'completed' });
    }

    it(
      'discards an aside with a saved data root alias',
      () => discardWithSavedAlias('aside'),
      TEST_TIMEOUT_MS,
    );
    it(
      'discards a staged teardown with a saved data root alias',
      () => discardWithSavedAlias('staged'),
      TEST_TIMEOUT_MS,
    );
    it(
      'discards a legacy ready teardown with a saved data root alias',
      () => discardWithSavedAlias('legacy'),
      TEST_TIMEOUT_MS,
    );

    it.each(['checkoutName', 'storageKey'] as const)(
      'refuses an interrupted discard claiming another listed %s',
      async (key) => {
        const row = await createWorktree('removal/interrupted');
        const other = await createWorktree('removal/other');
        await interruptedArchive(row, 'prepare-teardown', 'fails');
        const file = path.join(
          getW5DestructiveLifecycleDir(),
          lifecycleJournalSlotName(PROJECT_ID, row.uuid),
        );
        const journal = await readDestructiveJournal(file);
        const checkout = checkoutOf(key === 'checkoutName' ? other : row);
        const identity = await readDirectoryStatIdentity(checkout);
        expect(identity).not.toBeNull();
        const owner = key === 'storageKey' ? other : row;
        const bytes = JSON.stringify({
          ...journal,
          operation: 'worktree-delete',
          steps: [{ phase: 'discard:target:live-checkout', state: 'pending' }],
          capturedKeys: {
            checkoutName: path.basename(checkout),
            storageKey: owner.storageKey ?? owner.uuid,
          },
          ownedPaths: [{ path: checkout, identity }],
        });
        await writeFile(file, bytes);
        effects.length = 0;
        const daemon = await describeDiscard(row);
        const desktop = await describeWorktreeDiscard(PROJECT_ID, row.uuid);
        const refused = {
          status: 'refused',
          refusal: { reason: 'evidence-mismatch' },
          targets: [],
        };
        expect({ daemon, desktop }).toMatchObject({
          daemon: refused,
          desktop: refused,
        });
        expect(await discard(row, 'any')).toMatchObject({
          status: 'refused',
          reason: 'evidence-mismatch',
        });
        expect(effects).toEqual([]);
        expect(await readFile(file, 'utf8')).toBe(bytes);
        expect(await rowIds()).toContain(row.uuid);
        expect(await exists(checkoutOf(row))).toBe(true);
        await expectUntouched(other);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['mixed-case checkout', 'unverifiable-target'],
      ['mixed-case storage', 'unverifiable-target'],
      ['reserved quarantine name', 'unverifiable-target'],
      ['migrated archive UUID', 'evidence-mismatch'],
      ['unlisted checkout', 'evidence-mismatch'],
      ['unlisted storage', 'evidence-mismatch'],
      ['conflict and unsafe storage', 'unverifiable-target'],
      ['conflict and malformed path', 'evidence-unreadable'],
    ] as const)(
      'both inspectors refuse interrupted discard with %s',
      async (fault, reason) => {
        const row = await createWorktree('removal/interrupted-keys');
        const other = await createWorktree('removal/listed-owner');
        if (fault === 'migrated archive UUID') {
          await relistWorktree(other.uuid, { storageKey: 'legacy-owner' });
        }
        await interruptedArchive(row, 'prepare-teardown', 'fails');
        const file = path.join(
          getW5DestructiveLifecycleDir(),
          lifecycleJournalSlotName(PROJECT_ID, row.uuid),
        );
        const journal = await readDestructiveJournal(file);
        let checkoutName = row.displayName;
        let storageKey = row.storageKey ?? row.uuid;
        let target = checkoutOf(row);
        if (fault === 'mixed-case checkout') {
          checkoutName = other.displayName.toUpperCase();
          target = checkoutOf(other);
        } else if (fault === 'mixed-case storage') {
          storageKey = 'Mixed-key';
          target = getArchivedContainerDir(PROJECT_ID, row.uuid);
          await mkdir(target, { recursive: true });
        } else if (fault === 'reserved quarantine name') {
          checkoutName = `.${other.displayName}.archive-quarantine`;
          target = path.join(path.dirname(checkoutOf(other)), checkoutName);
          await rename(checkoutOf(other), target);
        } else if (fault === 'migrated archive UUID') {
          storageKey = other.uuid;
          target = getArchivedContainerDir(PROJECT_ID, other.uuid);
          await mkdir(target, { recursive: true });
        } else if (fault === 'unlisted checkout') {
          checkoutName = 'unlisted-checkout';
          target = path.join(path.dirname(checkoutOf(row)), checkoutName);
          await mkdir(target, { recursive: true });
        } else if (fault === 'unlisted storage') {
          storageKey = 'unlisted-storage';
          target = getArchivedContainerDir(PROJECT_ID, storageKey);
          await mkdir(target, { recursive: true });
        } else {
          checkoutName = other.displayName;
          target = checkoutOf(other);
          if (fault === 'conflict and unsafe storage') storageKey = '..';
        }
        const identity = await readDirectoryStatIdentity(target);
        expect(identity).not.toBeNull();
        const saved =
          fault === 'conflict and malformed path' ? target + path.sep : target;
        const kind =
          fault === 'migrated archive UUID' ||
          fault === 'mixed-case storage' ||
          fault === 'unlisted storage'
            ? 'files-only-recovery'
            : 'live-checkout';
        const bytes = JSON.stringify({
          ...journal,
          operation: 'worktree-delete',
          steps: [{ phase: `discard:target:${kind}`, state: 'pending' }],
          capturedKeys: { checkoutName, storageKey },
          ownedPaths: [{ path: saved, identity }],
        });
        await writeFile(file, bytes);
        effects.length = 0;
        const daemon = await inspector.describeWorktreeDiscard({
          workspaceId: PROJECT_ID,
          worktreeId: row.uuid,
        });
        const desktop = await describeWorktreeDiscard(PROJECT_ID, row.uuid);
        expect({
          daemon: daemon.refusal?.reason ?? daemon.status,
          desktop: desktop.refusal?.reason ?? desktop.status,
        }).toEqual({ daemon: reason, desktop: reason });
        for (const result of [daemon, desktop])
          expect(result).toMatchObject({ status: 'refused', targets: [] });
        expect(await discard(row, 'any')).toMatchObject({
          status: 'refused',
          reason,
        });
        expect(effects).toEqual([]);
        expect(await readFile(file, 'utf8')).toBe(bytes);
        expect(await readDirectoryStatIdentity(target)).toBe(identity);
        expect(await rowIds()).toEqual(
          expect.arrayContaining([row.uuid, other.uuid]),
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'both inspectors describe an interrupted discard whose row has already left the list',
      async () => {
        const row = await createWorktree('removal/row-already-gone');
        const checkout = checkoutOf(row);
        await interruptedArchive(row, 'prepare-teardown', 'fails');
        const file = path.join(
          getW5DestructiveLifecycleDir(),
          lifecycleJournalSlotName(PROJECT_ID, row.uuid),
        );
        const journal = await readDestructiveJournal(file);
        const identity = await readDirectoryStatIdentity(checkout);
        expect(identity).not.toBeNull();
        const bytes = JSON.stringify({
          ...journal,
          operation: 'worktree-delete',
          steps: [
            { phase: 'discard:target:live-checkout', state: 'pending' },
            { phase: 'canonical-row-removal', state: 'done' },
          ],
          capturedKeys: {
            checkoutName: row.displayName,
            storageKey: row.storageKey ?? row.uuid,
          },
          ownedPaths: [{ path: checkout, identity }],
        });
        await writeFile(file, bytes);
        await updateWorkspaceWorktrees(PROJECT_ID, (rows) =>
          rows.filter((entry) => entry.uuid !== row.uuid),
        );
        expect(await rowIds()).not.toContain(row.uuid);

        const daemon = await inspector.describeWorktreeDiscard({
          workspaceId: PROJECT_ID,
          worktreeId: row.uuid,
        });
        const desktop = await describeWorktreeDiscard(PROJECT_ID, row.uuid);
        const discardable = {
          status: 'discardable',
          causes: ['interrupted-discard'],
          targets: [{ kind: 'live-checkout', identity }],
        };
        expect({ daemon, desktop }).toMatchObject({
          daemon: discardable,
          desktop: discardable,
        });
        expect(await readFile(file, 'utf8')).toBe(bytes);
        expect(await readDirectoryStatIdentity(checkout)).toBe(identity);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'both inspectors refuse a missing-row discard whose request ID is a listed storage key',
      async () => {
        const owner = await createWorktree('removal/listed-owner');
        const worktreeId = 'legacy-owner';
        await relistWorktree(owner.uuid, { storageKey: worktreeId });
        const rows = await readWorkspaceWorktrees(PROJECT_ID);
        expect(rows).toMatchObject([
          { uuid: owner.uuid, storageKey: worktreeId },
        ]);

        const target = getArchivedContainerDir(PROJECT_ID, worktreeId);
        await mkdir(target, { recursive: true });
        const identity = await readDirectoryStatIdentity(target);
        expect(identity).not.toBeNull();
        const file = path.join(
          getW5DestructiveLifecycleDir(),
          lifecycleJournalSlotName(PROJECT_ID, worktreeId),
        );
        await writeJson(file, {
          version: 1,
          operationId: '4a17df07-7333-4253-973c-c1e9026eb1a2',
          operation: 'worktree-delete',
          workspaceId: PROJECT_ID,
          worktreeId,
          createdAt: owner.createdAt,
          directoryIdentity: await readDirectoryStatIdentity(
            getWorkspaceDir(PROJECT_ID),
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
        } satisfies DestructiveRecoveryRecord);
        const bytes = await readFile(file, 'utf8');
        effects.length = 0;
        const daemon = await inspector.describeWorktreeDiscard({
          workspaceId: PROJECT_ID,
          worktreeId,
        });
        const desktop = await describeWorktreeDiscard(PROJECT_ID, worktreeId);
        const refused = {
          status: 'refused',
          refusal: { reason: 'evidence-mismatch' },
          targets: [],
        };
        expect({ daemon, desktop }).toMatchObject({
          daemon: refused,
          desktop: refused,
        });
        expect(await discard(owner, 'any', { worktreeId })).toMatchObject({
          status: 'refused',
          reason: 'evidence-mismatch',
        });
        expect(effects).toEqual([]);
        expect(await readFile(file, 'utf8')).toBe(bytes);
        expect(await readDirectoryStatIdentity(target)).toBe(identity);
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual(rows);
        await expectUntouched(owner);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'recovers files from an incomplete teardown under a saved alias',
      async () => {
        const row = await createWorktree('removal/recover-alias');
        const checkout = checkoutOf(row);
        const quarantine = path.join(
          path.dirname(checkout),
          `.${path.basename(checkout)}.archive-quarantine`,
        );
        await interruptedArchive(row, 'prepare-teardown', 'stops-after');
        const alias = path.join(root, 'saved-data');
        await symlink(await realpath(getDataDir()), alias, 'junction');
        await saveTeardownAlias(row, quarantine, (target) =>
          path.join(alias, path.relative(getDataDir(), target)),
        );
        const staged = getArchivedContainerGitStateStagedPath(
          PROJECT_ID,
          row.uuid,
        );
        const descriptor = recordOf(JSON.parse(await readFile(staged, 'utf8')));
        const { dev, ino, birthtimeMs } = await fs.lstat(quarantine);
        await writeJson(staged, {
          version: descriptor.version,
          status: 'capturing',
          repositories: descriptor.repositories,
          teardown: {
            ...recordOf(descriptor.teardown),
            quarantineIdentity: { dev, ino, birthtimeMs },
          },
        });
        const recovery = await archiveRecovery.readArchivedContainerRecovery(
          PROJECT_ID,
          row.uuid,
          row,
        );
        expect(recovery).toMatchObject({
          kind: 'files-only',
          source: 'partial',
        });
        if (!recovery) throw new Error('Missing recovery payload');
        const payload = path.join(
          path.dirname(staged),
          'recovery-files',
          recovery.payloadId,
        );
        expect(await readFile(path.join(payload, 'README.md'), 'utf8')).toBe(
          'base\n',
        );
        expect(await exists(quarantine)).toBe(true);
        expect(await exists(checkout)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    describe('with an aliased data root', () => {
      beforeAll(() => {
        aliasDataRoot = true;
      });
      afterAll(() => {
        aliasDataRoot = false;
      });

      it(
        'discards a plain checkout using the daemon confirmation',
        async () => {
          expect(getDataDir()).not.toBe(await realpath(getDataDir()));
          const row = await createWorktree('removal/alias-plain');
          const checkout = checkoutOf(row);
          await loseSource();
          const described = await describeDiscard(row);
          expect(described).toMatchObject({
            status: 'discardable',
            causes: ['source-gone'],
            targets: [
              { kind: 'live-checkout', path: await realpath(checkout) },
            ],
          });
          expect(await discard(row, confirmationOf(described))).toMatchObject({
            status: 'discarded',
            removed: ['live-checkout'],
          });
          expect(await exists(checkout)).toBe(false);
          expect(await rowIds()).not.toContain(row.uuid);
          expect(await journalOf(row)).toMatchObject({ state: 'completed' });
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'discards a staged teardown using the daemon confirmation',
        async () => {
          expect(getDataDir()).not.toBe(await realpath(getDataDir()));
          const row = await createWorktree('removal/alias-staged');
          const checkout = checkoutOf(row);
          const quarantine = path.join(
            path.dirname(checkout),
            `.${path.basename(checkout)}.archive-quarantine`,
          );
          await interruptedArchive(row, 'prepare-teardown', 'stops-after');
          expect(await exists(checkout)).toBe(false);
          const file = getArchivedContainerGitStateStagedPath(
            PROJECT_ID,
            row.uuid,
          );
          const original = await readFile(file, 'utf8');
          const descriptor = recordOf(JSON.parse(original));
          const teardown = recordOf(descriptor.teardown);
          expect(teardown).toMatchObject({
            canonicalPath: checkout,
            quarantinePath: quarantine,
          });
          const described = await describeDiscard(row);
          expect(described.refusal).toBeUndefined();
          expect(described.status).toBe('discardable');
          expect(described.causes).toContain('pending-checkout-quarantine');
          expect(described.targets).toContainEqual(
            expect.objectContaining({
              kind: 'git-quarantine',
              path: await realpath(quarantine),
            }),
          );

          for (const [key, target] of [
            ['canonicalPath', checkout],
            ['quarantinePath', quarantine],
          ] as const) {
            const parent = path.dirname(target);
            const traversal = [
              parent,
              '..',
              path.basename(parent),
              path.basename(target),
            ].join(path.sep);
            await writeJson(file, {
              ...descriptor,
              teardown: { ...teardown, [key]: traversal },
            });
            expect(await describeDiscard(row)).toMatchObject({
              status: 'refused',
              refusal: { reason: 'evidence-mismatch' },
            });
            expect(await exists(quarantine)).toBe(true);
          }
          await writeFile(file, original);

          expect(await discard(row, confirmationOf(described))).toMatchObject({
            status: 'discarded',
            removed: expect.arrayContaining(['git-quarantine']) as unknown,
          });
          expect(await exists(checkout)).toBe(false);
          expect(await exists(quarantine)).toBe(false);
          expect(await rowIds()).not.toContain(row.uuid);
          expect(await journalOf(row)).toMatchObject({ state: 'completed' });
        },
        TEST_TIMEOUT_MS,
      );
    });

    it(
      'refuses a live checkout when the discard root lookup fails',
      async () => {
        const row = await createWorktree('removal/unreadable-root');
        const readme = path.join(checkoutOf(row), 'README.md');
        const original = await readFile(readme, 'utf8');
        await loseSource();
        await expectUnreadableDiscardRoot(row, false);
        await expectUntouched(row);
        expect(await readFile(readme, 'utf8')).toBe(original);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a worktree whose source is gone is discarded: its checkout and row go, no teardown runs, and its journal completes',
      async () => {
        const row = await createWorktree('removal/gone');
        await loseSource();
        const described = await describeDiscard(row);
        expect(described).toMatchObject({
          status: 'discardable',
          causes: ['source-gone'],
          targets: [{ kind: 'live-checkout', reason: 'source-gone' }],
        });

        expect(await discard(row, confirmationOf(described))).toMatchObject({
          status: 'discarded',
          removed: ['live-checkout'],
        });
        expect(effects).toEqual(['drain live state']);
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(await rowIds()).not.toContain(row.uuid);
        expect(await archivedIds()).toEqual([]);
        expect(await journalOf(row)).toMatchObject({
          operation: 'worktree-delete',
          state: 'completed',
          outcome: { success: true, discard: { removed: ['live-checkout'] } },
        });
      },
      TEST_TIMEOUT_MS,
    );

    it.each(['desktop', 'core-daemon'] as const)(
      '%s refuses a first discard whose checkout another listed worktree uses',
      async (host) => {
        const row = await createWorktree('removal/shared');
        const other = await createWorktree('removal/shared-owner');
        await relistWorktree(other.uuid, { displayName: row.displayName });
        const shared = checkoutOf(other);
        expect(shared).toBe(checkoutOf(row));
        const work = path.join(shared, 'unsaved.txt');
        await writeFile(work, 'other work\n');
        const rows = await readWorkspaceWorktrees(PROJECT_ID);
        const inspect = (): ReturnType<typeof describeWorktreeDiscard> =>
          host === 'desktop'
            ? describeWorktreeDiscard(PROJECT_ID, row.uuid)
            : inspector.describeWorktreeDiscard({
                workspaceId: PROJECT_ID,
                worktreeId: row.uuid,
              });
        expect(await inspect()).toMatchObject({
          status: 'refused',
          refusal: { reason: 'no-broken-removal' },
        });

        await loseSource();
        const described = await inspect();
        let desktopRan = false;
        jest
          .spyOn(discardRoute, 'discardWorktreeThroughDaemon')
          .mockImplementationOnce((request, execute) => {
            const run: typeof execute = () => {
              desktopRan = true;
              return execute();
            };
            return host === 'desktop'
              ? run()
              : inspector.discardWorktree(request, run);
          });
        const result = await discard(row, described.confirmation);
        expect({
          described: described.refusal?.reason ?? described.status,
          result: result.reason ?? result.status,
          desktopRan,
          work: await contentsOf(work),
        }).toEqual({
          described: 'evidence-mismatch',
          result: 'evidence-mismatch',
          desktopRan: host === 'desktop',
          work: 'other work\n',
        });
        if (result.reason !== 'evidence-mismatch')
          throw new Error('Expected a shared folder refusal');
        const { worktreeDiscardCopy, worktreeDiscardRefusalCopy } =
          await import('@canopy/ui-shared/lib/worktree-discard-copy');
        const { worktreeRemovalRetryable } =
          await import('@canopy/app-state/worktree-discard');
        const message = worktreeDiscardRefusalCopy(result.reason);
        expect(message).toMatch(/another worktree.*same folder/i);
        const { lead, disconnectedWarning } = worktreeDiscardCopy(described);
        expect([lead, disconnectedWarning, message].join(' ')).not.toMatch(
          /try again|already gone/i,
        );
        expect(
          worktreeRemovalRetryable({
            phase: 'open',
            busy: false,
            offer: {
              workspaceId: PROJECT_ID,
              worktreeId: row.uuid,
              worktreeName: row.displayName,
              message,
              retry: jest.fn(),
            },
            description: described,
            error: { kind: 'refused', reason: result.reason },
          }),
        ).toBe(false);
        expect(effects).toEqual([]);
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual(rows);
        await expectUntouched(row);
        await expectUntouched(other);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses a first discard whose storage key another listed worktree uses, and still discards one with its own keys',
      async () => {
        const row = await createWorktree('removal/shared-key');
        const other = await createWorktree('removal/shared-key-owner');
        const separate = await createWorktree('removal/own-keys');
        for (const { uuid } of [row, other])
          await relistWorktree(uuid, { storageKey: 'legacy-owner' });
        const keys = (await readWorkspaceWorktrees(PROJECT_ID)).map(
          ({ uuid, storageKey }) => [uuid, storageKey],
        );
        expect(keys).toEqual([
          [separate.uuid, undefined],
          [row.uuid, 'legacy-owner'],
          [other.uuid, 'legacy-owner'],
        ]);
        await loseSource();
        const daemon = await inspector.describeWorktreeDiscard({
          workspaceId: PROJECT_ID,
          worktreeId: row.uuid,
        });
        const desktop = await describeWorktreeDiscard(PROJECT_ID, row.uuid);
        expect({
          daemon: daemon.refusal?.reason ?? daemon.status,
          desktop: desktop.refusal?.reason ?? desktop.status,
        }).toEqual({
          daemon: 'evidence-mismatch',
          desktop: 'evidence-mismatch',
        });
        expect(await discard(row, daemon.confirmation)).toMatchObject({
          status: 'refused',
          reason: 'evidence-mismatch',
        });
        expect(effects).toEqual([]);

        const described = await describeDiscard(separate);
        expect(described).toMatchObject({ status: 'discardable' });
        expect(
          await discard(separate, confirmationOf(described)),
        ).toMatchObject({ status: 'discarded', removed: ['live-checkout'] });
        expect(await rowIds()).not.toContain(separate.uuid);
        await expectUntouched(row);
        await expectUntouched(other);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a confirmation of another description is refused as changed, touching nothing',
      async () => {
        const row = await createWorktree('removal/changed');
        await loseSource();
        const described = await describeDiscard(row);

        expect(await discard(row, 'another-description')).toMatchObject({
          status: 'refused',
          reason: 'changed',
          description: { confirmation: confirmationOf(described) },
        });
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a worktree whose removal can finish has nothing to discard, touching nothing',
      async () => {
        const row = await createWorktree('removal/healthy');
        expect(await describeDiscard(row)).toMatchObject({
          status: 'refused',
          refusal: { reason: 'no-broken-removal' },
        });

        expect(await discard(row, 'any')).toMatchObject({
          status: 'refused',
          reason: 'no-broken-removal',
        });
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a worktree reserved by a split is refused as busy, touching nothing',
      async () => {
        const row = await createWorktree('removal/busy');
        await loseSource();
        const confirmation = confirmationOf(await describeDiscard(row));

        acquireSplitDestinationWorktreeClaim(PROJECT_ID, row.uuid);
        try {
          expect(await discard(row, confirmation)).toMatchObject({
            status: 'refused',
            reason: 'busy',
          });
        } finally {
          releaseSplitDestinationWorktreeClaim(PROJECT_ID, row.uuid);
        }
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive interrupted in its git capture keeps the discard available while its source is present',
      async () => {
        const row = await createWorktree('removal/retry');
        await interruptedArchive(row, 'prepare-teardown', 'fails');

        expect(await describeDiscard(row)).toMatchObject({
          status: 'discardable',
        });
        expect(await journalOf(row)).toMatchObject({
          state: 'recovery-required',
        });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'once that source is gone, the discard supersedes the interrupted archive and removes what it left',
      async () => {
        const row = await createWorktree('removal/supersede');
        await interruptedArchive(row, 'prepare-teardown', 'fails');
        await loseSource();
        const described = await describeDiscard(row);
        expect(described).toMatchObject({ status: 'discardable' });

        await checkDiscardRootBoundary(row, confirmationOf(described));
        expect(await discard(row, confirmationOf(described))).toMatchObject({
          status: 'discarded',
        });
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(await rowIds()).not.toContain(row.uuid);
        expect(await journalOf(row)).toMatchObject({ state: 'completed' });
      },
      TEST_TIMEOUT_MS,
    );
    it(
      'an archive stopped right after its quarantine move leaves the unverified quarantine discardable',
      async () => {
        const row = await createWorktree('removal/pending');
        await interruptedArchive(row, 'prepare-teardown', 'stops-after');

        const described = await describeDiscard(row);
        expect(described.status).toBe('discardable');
        expect(described.causes).toContain('pending-checkout-quarantine');
        const targets = Array.isArray(described.targets)
          ? described.targets
          : [];
        expect(
          targets.map((target: unknown) =>
            isRecord(target) ? target.kind : null,
          ),
        ).toContain('git-quarantine');
        expect(await exists(checkoutOf(row))).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive whose checkout removal failed is refused as retry-available while it can resume, touching nothing',
      async () => {
        const row = await createWorktree('removal/resume');
        failCheckoutRemovalOnce();
        await rejectionOf(
          invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
          }),
        );
        const journal = await journalOf(row);
        effects.length = 0;

        expect(await describeDiscard(row)).toMatchObject({
          status: 'refused',
          refusal: { reason: 'retry-available', retry: 'remove-worktree' },
        });
        expect(await discard(row, 'any')).toMatchObject({
          status: 'refused',
          reason: 'retry-available',
        });
        expect(effects).toEqual([]);
        expect(journal).toMatchObject({ state: 'recovery-required' });
        expect(await journalOf(row)).toEqual(journal);
        expect(await rowIds()).toContain(row.uuid);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive that refused a late file points its confirmed discard back to the archive once that file is moved out',
      async () => {
        const row = await createWorktree('removal/late-archive');
        const archive = (): Promise<unknown> =>
          invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
          });
        failCheckoutRemovalOnce();
        await rejectionOf(archive());
        const dir = checkoutOf(row);
        const quarantine = path.join(
          path.dirname(dir),
          `.${path.basename(dir)}.archive-quarantine`,
        );
        const late = path.join(quarantine, 'late.txt');
        atRemovalLock(() => writeFile(late, 'late edit\n'));
        await rejectionOf(archive());
        expect(await contentsOf(late)).toBe('late edit\n');
        const saved = path.join(root, 'saved.txt');
        await rename(late, saved);

        expect(
          await discard(row, confirmationOf(await describeDiscard(row))),
        ).toMatchObject({
          status: 'refused',
          reason: 'retry-available',
          description: {
            refusal: { reason: 'retry-available', retry: 'remove-worktree' },
          },
        });
        expect(await exists(quarantine)).toBe(true);
        await archive();
        expect(await exists(quarantine)).toBe(false);
        expect(await contentsOf(saved)).toBe('late edit\n');
      },
      TEST_TIMEOUT_MS,
    );

    describe('a project deletion stopped right after its quarantine move is verified at discard, before any journal write', () => {
      async function stoppedProjectDeletion(
        scenario: 'clean' | 'edited' | 'alias' | 'alias-edited' = 'clean',
      ): Promise<{
        row: WorktreeData;
        described: Record<string, unknown>;
        journal: Record<string, unknown> | null;
        quarantine: string;
      }> {
        const row = await createWorktree('removal/verify');
        if (scenario === 'edited')
          await writeFile(path.join(checkoutOf(row), 'README.md'), 'edited\n');
        await interruptedArchive(
          row,
          'prepare-teardown',
          'stops-after',
          'project-deletion',
        );
        const checkout = checkoutOf(row);
        const quarantine = path.join(
          path.dirname(checkout),
          `.${path.basename(checkout)}.archive-quarantine`,
        );
        if (scenario === 'alias' || scenario === 'alias-edited') {
          const alias = path.join(root, 'saved-data');
          await symlink(await realpath(getDataDir()), alias, 'junction');
          await saveTeardownAlias(row, quarantine, (target) =>
            path.join(alias, path.relative(getDataDir(), target)),
          );
          if (scenario === 'alias-edited')
            await writeFile(path.join(quarantine, 'README.md'), 'changed\n');
        }
        const described = await describeDiscard(row);
        expect(described).toMatchObject({
          status: 'discardable',
          verifyAtDiscard: 'quarantine-against-snapshots',
        });
        const journal = await journalOf(row);
        effects.length = 0;
        return { row, described, journal, quarantine };
      }

      it(
        'offers project deletion retry for matching snapshots under a saved alias',
        async () => {
          const { row, described, journal, quarantine } =
            await stoppedProjectDeletion('alias');
          expect(await discard(row, confirmationOf(described))).toMatchObject({
            status: 'refused',
            reason: 'retry-available',
            description: {
              refusal: { reason: 'retry-available', retry: 'delete-project' },
            },
          });
          expect(effects).toEqual([]);
          expect(await journalOf(row)).toEqual(journal);
          expect(await exists(quarantine)).toBe(true);
          const staged = getArchivedContainerGitStateStagedPath(
            PROJECT_ID,
            row.uuid,
          );
          const saved = path.join(root, 'saved-data');
          const descriptor = recordOf(
            JSON.parse(await readFile(staged, 'utf8')),
          );
          const savedPath = (target: string): string =>
            path.join(saved, path.relative(getDataDir(), target));
          expect(descriptor.teardown).toMatchObject({
            canonicalPath: savedPath(checkoutOf(row)),
            quarantinePath: savedPath(quarantine),
          });
          spies.push(
            jest
              .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
              .mockResolvedValue([]),
          );
          await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
          expect(await exists(quarantine)).toBe(false);
          expect(await exists(getWorkspaceDir(PROJECT_ID))).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'discards a changed quarantine after comparing snapshots under a saved alias',
        async () => {
          const { row, described, quarantine } =
            await stoppedProjectDeletion('alias-edited');
          expect(described.targets).toContainEqual(
            expect.objectContaining({
              kind: 'git-quarantine',
              path: await realpath(quarantine),
            }),
          );
          const result = await discard(row, confirmationOf(described));
          if (result.status === 'refused')
            throw new Error(
              `Changed quarantine refused: ${String(result.reason)}`,
            );
          expect(result.status).toBe('discarded');
          expect(result.removed).toContain('git-quarantine');
          expect(await exists(quarantine)).toBe(false);
          expect(await rowIds()).not.toContain(row.uuid);
          expect(await journalOf(row)).toMatchObject({ state: 'completed' });
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'snapshots that still match refuse it as retry-available, to retry the project deletion',
        async () => {
          const { row, described, journal } = await stoppedProjectDeletion();

          expect(await discard(row, confirmationOf(described))).toMatchObject({
            status: 'refused',
            reason: 'retry-available',
            description: {
              refusal: { reason: 'retry-available', retry: 'delete-project' },
            },
          });
          expect(effects).toEqual([]);
          expect(await journalOf(row)).toEqual(journal);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'snapshots it cannot read refuse it as source-unverified',
        async () => {
          const { row, journal } = await stoppedProjectDeletion('edited');
          loseArchivedSnapshots();
          const described = await describeDiscard(row);
          expect(described).toMatchObject({
            status: 'discardable',
            verifyAtDiscard: 'quarantine-against-snapshots',
          });

          expect(await discard(row, confirmationOf(described))).toMatchObject({
            status: 'refused',
            reason: 'source-unverified',
          });
          expect(effects).toEqual([]);
          expect(await journalOf(row)).toEqual(journal);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });

  describe('discard of a retained archive', () => {
    async function retainedWithSourceGone(): Promise<WorktreeData> {
      const row = await createWorktree('removal/retained');
      await invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        lockAfterArchive: true,
      });
      effects.length = 0;
      await loseSource();
      return row;
    }

    it(
      'refuses a retained archive when the discard root lookup fails',
      async () => {
        const row = await retainedWithSourceGone();
        const manifest = getArchivedContainerManifestPath(PROJECT_ID, row.uuid);
        const original = await readFile(manifest, 'utf8');
        await expectUnreadableDiscardRoot(row, true);
        expect(await archivedIds()).toEqual([row.uuid]);
        expect(await readFile(manifest, 'utf8')).toBe(original);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'is described only when asked for',
      async () => {
        const row = await retainedWithSourceGone();

        expect(await describeDiscard(row)).toMatchObject({
          status: 'refused',
        });
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'removes the archive whose source is gone, and nothing else',
      async () => {
        const row = await retainedWithSourceGone();
        const described = await describeDiscard(row, {
          retainedArchives: true,
        });
        expect(described).toMatchObject({
          status: 'discardable',
          targets: [{ kind: 'retained-archive' }],
        });

        expect(
          await discard(row, confirmationOf(described), {
            retainedArchives: true,
          }),
        ).toMatchObject({ status: 'discarded', removed: ['retained-archive'] });
        expect(effects).toEqual([]);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe("the discard channel's checks run first", () => {
    it.each([
      IPC_CHANNELS.worktreeDiscardDescribe,
      IPC_CHANNELS.worktreeDiscard,
    ])(
      '%s refuses a shared-container viewer scope',
      async (channel) => {
        const row = await createWorktree('removal/viewer');
        await loseSource();

        expect(
          await rejectionOf(
            invoke(channel, {
              projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
              worktreeId: row.uuid,
              confirmation: 'any',
            }),
          ),
        ).toContain(READ_ONLY_SCOPE_ERROR);
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses a discard without its confirmation before anything is read or touched',
      async () => {
        const row = await createWorktree('removal/unconfirmed');
        await loseSource();

        expect(
          await rejectionOf(
            invoke(IPC_CHANNELS.worktreeDiscard, {
              projectId: PROJECT_ID,
              worktreeId: row.uuid,
              confirmation: '',
            }),
          ),
        ).toContain('A worktree discard requires its confirmation.');
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses a malformed worktree id before anything is read',
      async () => {
        const row = await createWorktree('removal/malformed');
        await loseSource();

        await rejectionOf(
          invoke(IPC_CHANNELS.worktreeDiscard, {
            projectId: PROJECT_ID,
            worktreeId: '../one',
            confirmation: 'any',
          }),
        );
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('chats that cannot be deleted (CAN-11310)', () => {
    const chats = installServiceChats();
    beforeEach(() => {
      spies.push(
        jest
          .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
          .mockResolvedValue([]),
      );
    });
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
      const written: unknown = existsSync(registry)
        ? JSON.parse(await readFile(registry, 'utf8'))
        : {};
      const targets =
        isRecord(written) && isRecord(written.targets) ? written.targets : {};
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
      const own = { projectId: PROJECT_ID, worktreeId: row.uuid };
      const plan = await createTrackedPlan({
        ...own,
        source: 'claude',
        content: `# ${name}`,
      });
      await seedChat(own, `own-of-${name}`);
      return { row, scopes: { own, ...(await seedAside(name, own, plan.id)) } };
    }

    const removeProject = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
    const isListed = async (projectId = PROJECT_ID): Promise<boolean> =>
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
        workspaceId: PROJECT_ID,
        retainedArchives: true,
      });
      expect(offer).toMatchObject({ status: 'refused', items: [] });
      expect(offer.interruptedDeletion).toBeUndefined();
      expect(
        await readInFlightWorktreeDestructiveOperations(PROJECT_ID),
      ).toEqual([]);
      expect(await hasUnfinishedWorkspaceDeletion(PROJECT_ID)).toBe(false);
      expect(
        (await reportDestructiveRecovery()).filter(
          ({ operation }) => operation === 'workspace-delete',
        ),
      ).toEqual([]);
      await removeProject();
      await settleDetachedWork();
      expect(await isListed()).toBe(false);
    }

    const archive = (row: WorktreeData): Promise<unknown> =>
      invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        lockAfterArchive: true,
      });

    async function startAgain(...kept: Scope[]): Promise<void> {
      await restartServiceChats();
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
            (await listTrackedPlans(PROJECT_ID, first.row.uuid)).map(
              ({ id }) => id,
            ),
          ).toEqual(kind === 'review' ? [] : [first.scopes.plan.worktreeId]);
        };

        await whileRefused(first.scopes[kind], stop, () =>
          archiveSingleRepoWorktree({
            archiveTrigger: 'internal-rollback',
            workspaceId: PROJECT_ID,
            worktreeId: first.row.uuid,
            retainAsArchivedContainer: false,
          }),
        );
        await expectKept();
        await startAgain(first.scopes.own, first.scopes[kind]);
        await expectKept();

        const description = await describeDiscard(first.row);
        expect(description).toMatchObject({ status: 'discardable' });
        expect(
          await discard(first.row, confirmationOf(description)),
        ).toMatchObject({ status: 'discarded' });
        expect(await rowIds()).toEqual([second.row.uuid]);
        expect(await isStored(stuck)).toBe(false);
        expect(await said()).toEqual(chatsOf('second'));

        await archiveSingleRepoWorktree({
          archiveTrigger: 'internal-rollback',
          workspaceId: PROJECT_ID,
          worktreeId: second.row.uuid,
          retainAsArchivedContainer: false,
        });
        expect(await rowIds()).toEqual([]);
        expect(await said()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it.each(WIPE_STOPS)(
      'a plan stays when the deletion of its chat stops %s, and deleting it again removes both',
      async (stop) => {
        const { row, scopes } = await filled('first');
        const planId = scopes.plan.worktreeId;
        const remove = (): Promise<void> =>
          deleteTrackedPlanForIpc(runtime, USER, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            planId,
          });
        const plans = async (): Promise<string[]> =>
          (await listTrackedPlans(PROJECT_ID, row.uuid)).map(({ id }) => id);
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
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive stays while the chat of a plan deleted earlier cannot be deleted, and deleting the archive again removes every chat',
      async () => {
        const { row, scopes } = await filled('first');
        await archive(row);
        expect(await rowIds()).toEqual([]);
        registerArchivedContainerHandlers({
          dispatcher: runtime,
          resolveCaller: (): CanopyCallerDescriptor => USER,
        });
        const [{ id: containerId }] =
          await listArchivedContainerManifests(PROJECT_ID);
        const remove = (): Promise<unknown> =>
          invoke(IPC_CHANNELS.archivedContainersDelete, {
            projectId: PROJECT_ID,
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
      },
      TEST_TIMEOUT_MS,
    );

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
          expect(await whileRefused(scope, stop, removeProject)).toContain(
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
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['the list of code review chats', getCodeReviewRegistryFilePath],
      ['the list of plan chats', getPlanExploreRegistryFilePath],
      [
        'the plans of an archived worktree',
        async (): Promise<string> =>
          getArchivedContainerTrackedPlansPath(
            PROJECT_ID,
            (await listArchivedContainerManifests(PROJECT_ID))[0].id,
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

        expect(await rejectionOf(removeProject())).toContain(CHATS_KEPT);
        await settleDetachedWork();
        expect(await isListed()).toBe(true);
        expect(await said()).toEqual(chatsOf('old'));

        await writeFile(file, saved);
        await removeProjectAsOffered();
        expect(await said()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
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
          spies.push(drain);
          return Promise.resolve({
            repair: () => Promise.resolve(drain.mockRestore()),
          });
        },
      ],
      [
        'its plans cannot be read',
        'gone-of-first',
        (row: WorktreeData): Promise<Fault> =>
          damage(resolveTrackedPlansFilePath(PROJECT_ID, row.uuid)),
      ],
      [
        'the list of plan chats cannot be read',
        'gone-of-first',
        (): Promise<Fault> => damage(getPlanExploreRegistryFilePath()),
      ],
    ])(
      'a worktree removed without an archive stays with its chats while %s, one without such chats goes, and discarding the first later removes them',
      async (_what, keptChat, fail) => {
        const remove = (row: WorktreeData): Promise<unknown> =>
          archiveSingleRepoWorktree({
            archiveTrigger: 'internal-rollback',
            workspaceId: PROJECT_ID,
            worktreeId: row.uuid,
            retainAsArchivedContainer: false,
          });
        const empty = await createWorktree('stuck/empty');
        const without = await fail(empty);
        await remove(empty);
        await without.repair();
        expect(await rowIds()).toEqual([]);

        const { row, scopes } = await filled('first');
        const folders = Object.values(scopes).map((scope) =>
          chats().directoryOf(scope),
        );
        const fault = await fail(row);
        try {
          expect(await rejectionOf(remove(row))).toContain(CHATS_KEPT);
          await settleDetachedWork();
        } finally {
          await fault.repair();
        }
        await startAgain(scopes.own);
        expect(await rowIds()).toEqual([row.uuid]);
        expect(await said()).toContain(keptChat);

        const description = await describeDiscard(row);
        expect(await discard(row, confirmationOf(description))).toMatchObject({
          status: 'discarded',
        });
        expect(await rowIds()).toEqual([]);
        for (const folder of folders)
          expect(await isStored(folder)).toBe(false);
        expect(await said()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    describe('while a list cannot be read', () => {
      const OTHERS = ['gone-of-other', 'plan-of-other', 'review-of-other'];

      async function withoutChats(name: string): Promise<WorktreeData> {
        const row = await createWorktree(`empty/${name}`);
        await createTrackedPlan({
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          source: 'claude',
          content: `# ${name}`,
        });
        return row;
      }

      const lists = (): Promise<(string | null)[]> =>
        Promise.all(
          [
            getCodeReviewRegistryFilePath(),
            getPlanExploreRegistryFilePath(),
          ].map(contentsOf),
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
          (live: string): string =>
            resolveTrackedPlansFilePath(PROJECT_ID, live),
        ],
        [
          'the plans of an archived worktree',
          (_live: string, old: string): string =>
            getArchivedContainerTrackedPlansPath(PROJECT_ID, old),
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
        TEST_TIMEOUT_MS,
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

          await archiveSingleRepoWorktree({
            archiveTrigger: 'internal-rollback',
            workspaceId: PROJECT_ID,
            worktreeId: row.uuid,
            retainAsArchivedContainer: false,
          });
          expect(await rowIds()).toEqual([]);
          expect(await said()).toEqual(OTHERS);
          expect(await lists()).toEqual(before);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a project stays for the code review chat of a worktree that is already gone, and removes it once the list can be read',
        async () => {
          const scopes = await seedAside(
            'first',
            { projectId: PROJECT_ID, worktreeId: 'a-gone-worktree' },
            'plan-of-a-gone-worktree',
          );
          const stored = chats().directoryOf(scopes.review);
          const fault = await damage(getCodeReviewRegistryFilePath());
          expect(await rejectionOf(removeProject())).toContain(CHATS_KEPT);
          expect(await isListed()).toBe(true);
          expect(await isStored(stored)).toBe(true);

          await fault.repair();
          await removeProjectAsOffered();
          expect(await said()).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a project stays while its plans cannot be read and a plan chat has no known owner, and never deletes that chat',
        async () => {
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
            getArchivedContainerTrackedPlansPath(PROJECT_ID, old.uuid),
          );
          expect(await rejectionOf(removeProject())).toContain(CHATS_KEPT);
          expect(await isListed()).toBe(true);
          expect(await said()).toEqual(['nobody']);

          await fault.repair();
          await removeProjectAsOffered();
          expect(await said()).toEqual(['nobody']);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a plan without a chat is deleted although the list of plan chats cannot be read',
        async () => {
          const row = await withoutChats('live');
          await seedOther(row.uuid);
          await damage(getPlanExploreRegistryFilePath());
          const before = await lists();
          const [plan] = await listTrackedPlans(PROJECT_ID, row.uuid);

          await deleteTrackedPlanForIpc(runtime, USER, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            planId: plan.id,
          });
          expect(await listTrackedPlans(PROJECT_ID, row.uuid)).toEqual([]);
          expect(await said()).toEqual(OTHERS);
          expect(await lists()).toEqual(before);
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe('with a malformed plan ID', () => {
      async function malform(file: string, id: unknown): Promise<string> {
        const saved = await readFile(file, 'utf8');
        const list = recordOf(JSON.parse(saved));
        const [plan] = list.plans as Record<string, unknown>[];
        await writeJson(file, { ...list, plans: [{ ...plan, id }, plan] });
        return saved;
      }

      it.each(['Not_A_Plan_ID', 7])(
        'a project is deleted with the chats of its other plans (%p)',
        async (id) => {
          const old = await filled('old');
          await archive(old.row);
          await malform(
            getArchivedContainerTrackedPlansPath(PROJECT_ID, old.row.uuid),
            id,
          );
          await removeProjectAsOffered();
          expect(await said()).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a project is deleted although the list of plan chats holds one for it',
        async () => {
          const { row, scopes } = await filled('old');
          await archive(row);
          await register('Not_A_Plan_ID', scopes.own);
          await removeProjectAsOffered();
          expect(await said()).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a worktree is removed without an archive with the chats of its other plans',
        async () => {
          const { row } = await filled('first');
          await malform(
            resolveTrackedPlansFilePath(PROJECT_ID, row.uuid),
            'Not_A_Plan_ID',
          );
          await archiveSingleRepoWorktree({
            archiveTrigger: 'internal-rollback',
            workspaceId: PROJECT_ID,
            worktreeId: row.uuid,
            retainAsArchivedContainer: false,
          });
          expect(await rowIds()).toEqual([]);
          expect(await said()).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a project stays while the ID may stand for a stored plan chat with no known owner',
        async () => {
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
          const file = getArchivedContainerTrackedPlansPath(
            PROJECT_ID,
            row.uuid,
          );
          const saved = await malform(file, 'Plan-Of-Nobody');
          expect(await rejectionOf(removeProject())).toContain(CHATS_KEPT);
          expect(await isListed()).toBe(true);
          expect(await said()).toEqual([...chatsOf('old'), 'nobody'].sort());

          await writeFile(file, saved);
          await removeProjectAsOffered();
          expect(await said()).toEqual(['nobody']);
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe('a Cowork project', () => {
      const removeNotes = (): Promise<unknown> =>
        invoke(IPC_CHANNELS.chatProjectDelete, {
          projectId: NOTES,
          chatDisposition: 'delete',
        });

      async function filledNotes(): Promise<Scope> {
        await createNotesProject();
        await refreshWorkspaceRegistries();
        await activateWorkEntryWorkspace(NOTES);
        const { entry } = await createWorkEntry(NOTES, {
          title: 'Second task',
          seedPanelLayoutMode: false,
        });
        const second = { projectId: NOTES, worktreeId: entry.id };
        await seedChat({ projectId: NOTES, worktreeId: 'task-a' }, 'first');
        await seedChat(second, 'second');
        expect(await said()).toEqual(['first', 'second']);
        return second;
      }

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
          expect(await exists(getWorkspaceDir(NOTES))).toBe(false);
          expect(await said()).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'keeps the record of its stopped deletion when a second one is refused, and a third removes it',
        async () => {
          const second = await filledNotes();
          await whileRefused(second, 'at the start', removeNotes);
          const [record] = await unfinishedDeletions(NOTES);
          effects.length = 0;
          const guard = pairedWhile(() => !effects.includes(`stop ${NOTES}`));
          expect(await refusalOf(removeNotes())).toMatchObject(REVOKED);
          guard.mockRestore();
          await expectKept(second);
          expect(await unfinishedDeletions(NOTES)).toEqual([record]);

          await removeNotes();
          expect(await isListed(NOTES)).toBe(false);
          expect(await said()).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'is deleted when an earlier deletion stopped while it removed the files of the project',
        async () => {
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
          spies.push(purge);
          expect(await rejectionOf(removeNotes())).toContain(
            'A file is in use',
          );
          purge.mockRestore();
          const [record] = await unfinishedDeletions(NOTES);
          expect(record.steps.at(-1)).toMatchObject({
            phase: 'workspace-non-w5-children-removal',
            state: 'pending',
          });
          expect(await isListed(NOTES)).toBe(true);

          await removeNotes();
          expect(await isListed(NOTES)).toBe(false);
          expect(await exists(getWorkspaceDir(NOTES))).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'is still refused once an earlier deletion had begun to remove it from the list of projects',
        async () => {
          await filledNotes();
          const removal = jest
            .spyOn(workspaceRecords, 'applyWorkspaceIndexRemoval')
            .mockRejectedValueOnce(new Error('The index was not written'));
          spies.push(removal);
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
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'is the only project that its deletion removes, also when its ID is the older ID of another project',
        async () => {
          const createdAt = '2026-09-01T00:00:00.000Z';
          const filesOf = async (
            folder: string,
          ): Promise<Record<string, string>> => {
            const files: Record<string, string> = {};
            for (const entry of await readdir(folder, {
              recursive: true,
              withFileTypes: true,
            }).catch(() => []))
              if (entry.isFile()) {
                const file = path.join(entry.parentPath, entry.name);
                files[path.relative(folder, file)] = await readFile(
                  file,
                  'base64',
                );
              }
            return files;
          };
          spies.push(
            jest
              .spyOn(chatHistoryRoute, 'scaffoldChatHistoryOnDaemon')
              .mockResolvedValue(undefined),
            jest
              .spyOn(chatPluginRoute, 'relocateChatPluginDir')
              .mockResolvedValue('absent'),
          );
          await writeJson(getChatProjectProjectFilePath(PROJECT_ID), {
            version: 1,
            id: PROJECT_ID,
            name: 'Removal',
            createdAt,
          });
          await writeJson(getChatProjectChatTabsFilePath(PROJECT_ID), {
            version: 1,
            activeTabId: 'older',
            tabs: [chat('older')],
          });
          try {
            await migrateStandaloneChatToCowork();
            const older = `${PROJECT_ID}-2`;
            expect(getCoworkWorkspaceIdForLegacyChatProject(PROJECT_ID)).toBe(
              older,
            );
            await removeProject();
            await settleDetachedWork();
            expect(await isListed()).toBe(false);

            const index = recordOf(
              JSON.parse(await readFile(getWorkspaceIndexFilePath(), 'utf8')),
            );
            const listed: unknown[] = Array.isArray(index.workspaces)
              ? index.workspaces
              : [];
            await writeJson(getWorkspaceIndexFilePath(), {
              ...index,
              workspaces: [
                ...listed,
                {
                  id: PROJECT_ID,
                  name: 'Removal',
                  type: 'cowork',
                  color: 'blue',
                  collapsed: false,
                  order: listed.length,
                },
              ],
            });
            await writeJson(getWorkspaceConfigPath(PROJECT_ID), {
              version: 1,
              type: 'cowork',
              cowork: { createdAt },
            });
            await refreshWorkspaceRegistries();
            await activateWorkEntryWorkspace(PROJECT_ID);
            await seedChat(
              { projectId: PROJECT_ID, worktreeId: 'home' },
              'newer',
            );
            registerChatProjectHandlers({
              dispatcher: runtime,
              resolveCaller: (): CanopyCallerDescriptor => USER,
            });
            spies.push(
              jest
                .spyOn(agentSession, 'destroyWorktreeSessions')
                .mockResolvedValue(undefined),
            );
            expect(await isListed(older)).toBe(true);
            expect(await isListed()).toBe(true);
            expect(await said()).toEqual(['newer', 'older']);
            const saved = await filesOf(getWorkspaceDir(older));
            expect(Object.keys(saved)).toContain(
              path.join('chats', 'home.json'),
            );

            await invoke(IPC_CHANNELS.chatProjectDelete, {
              projectId: PROJECT_ID,
              chatDisposition: 'delete',
            });
            await settleDetachedWork();

            expect({
              older: await filesOf(getWorkspaceDir(older)),
              olderIsListed: await isListed(older),
              isListed: await isListed(),
              chats: await said(),
            }).toEqual({
              older: saved,
              olderIsListed: true,
              isListed: false,
              chats: ['older'],
            });
          } finally {
            coworkMigrationMapTestExports.resetCache();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it.each<[string, unknown, 'fulfilled' | 'rejected']>([
        ['is deleted', undefined, 'fulfilled'],
        [
          "has a Task and can't be deleted",
          {
            version: 1,
            entries: [{ id: 'home', createdAt: '2026-09-01T00:00:00.000Z' }],
          },
          'rejected',
        ],
        ["has a Task list that can't be read", 'damaged', 'rejected'],
      ])(
        'leaves the old chats of "Home", open and archived, when "Standalone chat" has the ID of the old single chats and %s',
        async (_what, tasks, status) => {
          const deleted = 'standalone-chat';
          const slot = { projectId: 'home', worktreeId: 'home' };
          const createdAt = '2026-09-01T00:00:00.000Z';
          await createNotesProject();
          await writeJson(getWorkspaceIndexFilePath(), {
            version: 1,
            workspaces: [
              [deleted, 'Standalone chat'],
              [slot.projectId, 'Home'],
            ].map(([id, name], order) => ({
              id,
              name,
              type: 'cowork',
              color: 'blue',
              collapsed: false,
              order,
            })),
          });
          for (const id of [deleted, slot.projectId])
            await writeJson(getWorkspaceConfigPath(id), {
              version: 1,
              type: 'cowork',
              cowork: { createdAt },
            });
          await refreshWorkspaceRegistries();
          await activateWorkEntryWorkspace(deleted);
          await seedChat(slot, 'open');
          await chats().repository.transact(
            slot,
            [
              {
                type: 'archive.upserted',
                entry: {
                  tab: chat('archived'),
                  archivedAt: createdAt,
                  turnCount: 1,
                },
              },
            ],
            { source: 'renderer-command', mutationId: 'seed-archived' },
          );
          const oldChatsOfHome = async (): Promise<unknown> => ({
            texts: await said(),
            lists: await chats()
              .repository.getState(slot)
              .then(
                ({ tabsFile, archivesFile }) => ({
                  open: tabsFile.tabs.map(({ id }) => id),
                  archived: archivesFile.archived.map(({ tab }) => tab.id),
                }),
                () => 'gone',
              ),
            trash: await listArchivedContainerManifests(slot.projectId),
          });
          const both = {
            texts: ['archived', 'open'],
            lists: { open: ['open'], archived: ['archived'] },
            trash: [],
          };
          expect(await oldChatsOfHome()).toEqual(both);
          if (tasks !== undefined)
            await writeJson(getWorkspaceWorkEntriesFilePath(deleted), tasks);

          const [deletion] = await Promise.allSettled([
            invoke(IPC_CHANNELS.chatProjectDelete, {
              projectId: deleted,
              chatDisposition: 'delete',
            }),
          ]);
          await settleDetachedWork();
          expect({
            status: deletion.status,
            home: await oldChatsOfHome(),
            homeIsListed: await isListed(slot.projectId),
            isListed: await isListed(deleted),
            hasFolder: await exists(getWorkspaceDir(deleted)),
            hasTaskList: await exists(getWorkspaceWorkEntriesFilePath(deleted)),
          }).toEqual({
            status,
            home: both,
            homeIsListed: true,
            isListed: status === 'rejected',
            hasFolder: status === 'rejected',
            hasTaskList: status === 'rejected',
          });
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'has its old chats, its Task and its expired archive after two starts, its opening and the clean-up by age when it has the ID of the old single chats',
        async () => {
          const older = 'standalone-chat';
          const task = 'task-b';
          const createdAt = '2026-09-01T00:00:00.000Z';
          await createNotesProject();
          await writeJson(getWorkspaceIndexFilePath(), {
            version: 1,
            workspaces: [
              [older, 'Standalone chat'],
              [NOTES, 'Notes'],
            ].map(([id, name], order) => ({
              id,
              name,
              type: 'cowork',
              color: 'blue',
              collapsed: false,
              order,
            })),
          });
          for (const id of [older, NOTES])
            await writeJson(getWorkspaceConfigPath(id), {
              version: 1,
              type: 'cowork',
              cowork: { createdAt, archiveRetentionDays: 7 },
            });
          await writeJson(getWorkspaceWorkEntriesFilePath(older), {
            version: 1,
            entries: [{ id: task, title: 'Plan the trip', createdAt }],
          });
          const saveChat = (file: string, id: string): Promise<void> =>
            writeJson(file, { version: 1, activeTabId: id, tabs: [chat(id)] });
          await saveChat(
            getWorkspaceChatTabsFilePath(older, task),
            'in-the-task',
          );
          await saveChat(
            getWorkspaceChatTabsFilePath(older, 'home'),
            'in-the-old-place',
          );
          const archivedAt = '2026-09-02T00:00:00.000Z';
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
          await addSingleChat(older);
          await writeJson(
            path.join(getWorkspaceDir(older), 'chat-archives', 'home.json'),
            {
              version: 1,
              archived: [{ tab: chat('put-away'), archivedAt, turnCount: 1 }],
            },
          );
          const addExpired = async (projectId: string): Promise<void> => {
            const id = 'task-in-the-trash';
            await writeJson(getArchivedContainerManifestPath(projectId, id), {
              version: 1,
              kind: 'work-entry',
              projectId,
              id,
              name: 'Old task',
              createdAt,
              archivedAt,
              expiresAt: '2026-09-09T00:00:00.000Z',
              retentionDays: 7,
              chatCount: 1,
              archivedChatCount: 0,
              executionCount: 0,
            });
            await saveChat(
              getArchivedContainerChatsPath(projectId, id),
              'in-the-archive',
            );
          };
          await addExpired(older);
          await refreshWorkspaceRegistries();
          await activateWorkEntryWorkspace(older);

          const refusedSplits: string[] = [];
          spies.push(
            jest.spyOn(console, 'error').mockImplementation(() => undefined),
            jest
              .spyOn(terminalDrivenChat, 'claudeTerminalTurnStates')
              .mockResolvedValue(() => undefined),
            jest
              .spyOn(flatSplitRoute, 'createFlatSplitRoute')
              .mockImplementation(() => ({
                isDaemon: (): boolean => true,
                copy: async (
                  projectId,
                ): ReturnType<flatSplitRoute.FlatSplitRoute['copy']> => {
                  try {
                    await serviceChats.copyOldBotChats(projectId);
                  } catch (error) {
                    refusedSplits.push(projectId);
                    throw error;
                  }
                  return { outcome: 'copied', entries: [], failedChatIds: [] };
                },
                retire: (): ReturnType<
                  flatSplitRoute.FlatSplitRoute['retire']
                > =>
                  Promise.resolve({
                    outcome: 'retired',
                    retiredChatIds: [],
                    keptChatIds: [],
                    failedChatIds: [],
                    withdrawnEntryIds: [],
                  }),
              })),
          );
          const start = async (): Promise<void> => {
            await restartServiceChats();
            await refreshWorkspaceRegistries();
            await migrateStandaloneChatToCowork();
            await migrateCoworkChatsToWorkEntries();
            await flatChatSplitTestExports.settled();
            await Promise.allSettled(
              [task, 'home'].map((worktreeId) =>
                serviceChats.snapshot({ projectId: older, worktreeId }),
              ),
            );
            await settleDetachedWork();
          };
          const open = async (): Promise<void> => {
            await addSingleChat(NOTES);
            await serviceChats.openProject(NOTES);
            expect(await exists(singleChat(NOTES))).toBe(false);
            await serviceChats.openProject(older);
          };
          const removeExpiredInApp = async (): Promise<void> => {
            const { applyArchivedContainerRetention } =
              await import('../archived-container-retention');
            await addExpired(NOTES);
            await applyArchivedContainerRetention();
            await settleDetachedWork();
            expect(await listArchivedContainerManifests(NOTES)).toEqual([]);
          };
          const removeExpiredInService = async (): Promise<void> => {
            await addExpired(NOTES);
            expect(
              await sweepExpiredWorkEntryArchives(
                {
                  dataRoot: await realpath(getDataDir()),
                  platform: hostPlatformOperatingSystem(),
                  locks: new KeyedAsyncLock(),
                },
                new AbortController().signal,
              ),
            ).toBe('settled');
            expect(await listArchivedContainerManifests(NOTES)).toEqual([]);
          };
          const chatsAndArchive = async (): Promise<Record<string, string>> =>
            Object.fromEntries(
              Object.entries(await filesOf(getWorkspaceDir(older))).filter(
                ([file]) =>
                  /^(?:chats|chat-archives|chat-history|archived-containers)[\\/]/.test(
                    file,
                  ),
              ),
            );
          const saved = await chatsAndArchive();
          expect(Object.keys(saved)).toHaveLength(6);
          const expectKept = async (): Promise<void> => {
            expect(await chatsAndArchive()).toMatchObject(saved);
            expect((await listWorkEntries(older)).map(({ id }) => id)).toEqual([
              task,
            ]);
          };

          const retryDelaysMs =
            flatChatSplitTestExports.retryDelaysMs.splice(0);
          try {
            for (const starts of [1, 2]) {
              await start();
              expect(refusedSplits).toHaveLength(starts);
              await expectKept();
              await open();
              await expectKept();
              await removeExpiredInApp();
              await expectKept();
              await removeExpiredInService();
              await expectKept();
            }
          } finally {
            flatChatSplitTestExports.retryDelaysMs.push(...retryDelaysMs);
            coworkMigrationMapTestExports.resetCache();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'stays when its deletion is asked for by its older ID',
        async () => {
          await filledNotes();
          await writeCoworkMigrationMap({ 'older-notes': NOTES });
          try {
            expect(
              await rejectionOf(
                invoke(IPC_CHANNELS.chatProjectDelete, {
                  projectId: 'older-notes',
                  chatDisposition: 'delete',
                }),
              ),
            ).toContain('Chat project not found');
            expect(await isListed(NOTES)).toBe(true);
            expect(await said()).toEqual(['first', 'second']);
          } finally {
            coworkMigrationMapTestExports.resetCache();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it.each([
        'finished',
        'stopped after the project had left the list',
      ] as const)(
        'is the only project that goes when its deletion %s and is asked for again, also when its ID is the older ID of another project',
        async (first) => {
          const other = `${NOTES}-2`;
          const filesOfOther = async (): Promise<Record<string, string>> => {
            const files: Record<string, string> = {};
            for (const entry of await readdir(getWorkspaceDir(other), {
              recursive: true,
              withFileTypes: true,
            }))
              if (entry.isFile()) {
                const file = path.join(entry.parentPath, entry.name);
                files[file] = await readFile(file, 'base64');
              }
            return files;
          };
          await createNotesProject();
          await writeJson(getWorkspaceIndexFilePath(), {
            version: 1,
            workspaces: [NOTES, other].map((id, order) => ({
              id,
              name: 'Notes',
              type: 'cowork',
              color: 'blue',
              collapsed: false,
              order,
            })),
          });
          await writeJson(getWorkspaceConfigPath(other), {
            version: 1,
            type: 'cowork',
            cowork: { createdAt: '2026-09-01T00:00:00.000Z' },
          });
          await refreshWorkspaceRegistries();
          await activateWorkEntryWorkspace(NOTES);
          await activateWorkEntryWorkspace(other);
          await seedChat({ projectId: NOTES, worktreeId: 'home' }, 'chosen');
          await seedChat({ projectId: other, worktreeId: 'home' }, 'other');
          expect(await saidOnDisk(getWorkspaceDir(other))).toEqual(['other']);
          const saved = await filesOfOther();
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
              spies.push(purge);
              expect(await rejectionOf(removeNotes())).toContain(
                'A file is in use',
              );
              purge.mockRestore();
            }
            await settleDetachedWork();
            expect(await isListed(NOTES)).toBe(false);

            const [again] = await Promise.allSettled([removeNotes()]);
            await settleDetachedWork();
            expect({
              other: await filesOfOther().catch(() => 'gone'),
              otherIsListed: await isListed(other),
              again: again.status,
            }).toEqual({
              other: saved,
              otherIsListed: true,
              again: 'rejected',
            });
          } finally {
            coworkMigrationMapTestExports.resetCache();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'leaves another project as it is when a window still shows the deleted project with its older ID',
        async () => {
          const other = `${NOTES}-2`;
          const home = path.join(getWorkspaceDir(other), 'home');
          await createNotesProject();
          await writeJson(getWorkspaceIndexFilePath(), {
            version: 1,
            workspaces: [NOTES, other].map((id, order) => ({
              id,
              name: 'Notes',
              type: 'cowork',
              color: 'blue',
              collapsed: false,
              order,
            })),
          });
          await writeJson(getWorkspaceConfigPath(other), {
            version: 1,
            type: 'cowork',
            cowork: { createdAt: '2026-09-01T00:00:00.000Z' },
          });
          const files = {
            note: path.join(getCoworkManagedSubdir(home, 'notes'), 'plan.md'),
            prompt: path.join(
              getCoworkManagedSubdir(home, 'prompts'),
              'plan.md',
            ),
            attachment: path.join(
              getCoworkManagedSubdir(home, 'attachments'),
              'plan.txt',
            ),
            instructions: path.join(home, 'CLAUDE.md'),
            settings: getWorkspaceConfigPath(other),
          };
          for (const [kind, file] of Object.entries(files)) {
            if (kind === 'settings') continue;
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, `# Plan\nThe ${kind} of ${other}`);
          }
          const saved = async (): Promise<Record<string, string>> => {
            const contents: Record<string, string> = {};
            for (const [kind, file] of Object.entries(files))
              contents[kind] = await readFile(file, 'utf8').catch(() => 'gone');
            return contents;
          };
          await refreshWorkspaceRegistries();
          await activateWorkEntryWorkspace(NOTES);
          const { registerWorkspaceItemHandlers } =
            await import('../../ipc/workspace-items');
          registerWorkspaceItemHandlers({
            dispatcher: runtime,
            resolveCaller: (): CanopyCallerDescriptor => USER,
          });
          await writeCoworkMigrationMap({ [NOTES]: other });
          try {
            await removeNotes();
            await settleDetachedWork();
            expect(await isListed(NOTES)).toBe(false);
            const before = await saved();
            expect(Object.values(before)).not.toContain('gone');

            const projectId = NOTES;
            const text = { title: 'Plan', content: 'changed' };
            const requests: [channel: string, request: unknown][] = [
              [
                IPC_CHANNELS.workspaceNotesSave,
                { projectId, noteId: 'plan', ...text },
              ],
              [
                IPC_CHANNELS.workspacePromptsSave,
                { projectId, promptId: 'plan', ...text },
              ],
              [
                IPC_CHANNELS.workspaceNotesDelete,
                { projectId, noteId: 'plan' },
              ],
              [
                IPC_CHANNELS.workspacePromptsDelete,
                { projectId, promptId: 'plan' },
              ],
              [
                IPC_CHANNELS.workspaceAttachmentsDelete,
                { projectId, worktreeId: 'task-a', filename: 'plan.txt' },
              ],
              [IPC_CHANNELS.chatProjectUpdate, { projectId, name: 'Changed' }],
              [
                IPC_CHANNELS.chatProjectSaveClaudeMd,
                { projectId, content: 'changed', revision: 'loaded' },
              ],
              [IPC_CHANNELS.chatProjectTemplateShareRevoke, { projectId }],
            ];
            const refused: string[] = [];
            for (const [channel, request] of requests) {
              const [answer] = await Promise.allSettled([
                invoke(channel, request),
              ]);
              if (
                answer.status === 'rejected' &&
                String(answer.reason).includes(
                  'because it belongs to another project',
                )
              )
                refused.push(channel);
            }
            await settleDetachedWork();
            expect(await saved()).toEqual(before);
            expect(refused).toEqual(requests.map(([channel]) => channel));

            const itemId = encodeWorkspaceItemId({
              kind: 'note',
              workspaceId: NOTES,
              worktreeId: null,
              name: 'plan',
            });
            if (itemId === null) throw new Error('The note has no item ID');
            const { revision } = await runtime.query(
              'core.workspace.item.get',
              { itemId },
              {
                caller: { ...USER, grants: [CORE_WORKSPACE_ITEM_GRANTS.read] },
              },
            );
            const [direct] = await Promise.allSettled([
              runtime.instruction(
                'core.workspace.item.delete',
                { itemId, expectedRevision: revision },
                {
                  caller: {
                    ...USER,
                    grants: [CORE_WORKSPACE_ITEM_GRANTS.write],
                  },
                  metadata: { idempotencyKey: 'delete-the-plan' },
                },
              ),
            ]);
            expect(await saved()).toEqual(before);
            expect(direct).toMatchObject({
              reason: {
                payload: { code: 'core.workspace.item.readOnlyScope' },
              },
            });

            const { registerWorkspaceTypes } =
              await import('../workspace-registry');
            const known: Parameters<typeof registerWorkspaceTypes>[0][] = [
              new Map<string, 'single-repo'>(),
              new Map([[NOTES, 'single-repo']]),
            ];
            coworkMigrationMapTestExports.resetCache();
            for (const types of known) {
              registerWorkspaceTypes(types);
              const [unread] = await Promise.allSettled([
                invoke(IPC_CHANNELS.workspaceAttachmentsDelete, {
                  projectId,
                  worktreeId: 'task-a',
                  filename: 'plan.txt',
                }),
              ]);
              expect(await saved()).toEqual(before);
              expect(
                unread.status === 'rejected'
                  ? String(unread.reason)
                  : 'removed',
              ).toContain('because it belongs to another project');
            }
            await refreshWorkspaceRegistries();
            await writeCoworkMigrationMap({ [NOTES]: other });

            await invoke(IPC_CHANNELS.workspaceNotesDelete, {
              projectId: other,
              noteId: 'plan',
            });
            expect(await saved()).toEqual({ ...before, note: 'gone' });
          } finally {
            coworkMigrationMapTestExports.resetCache();
          }
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'takes the old review and plan chats of a Task along when an archive of that Task is there too',
        async () => {
          const task = await filledNotes();
          await seedAside('task', task, 'plan-of-the-task');
          await writeJson(
            getArchivedContainerManifestPath(NOTES, task.worktreeId),
            {
              version: 1,
              kind: 'work-entry',
              projectId: NOTES,
              id: task.worktreeId,
              name: 'Second task',
              createdAt: '2026-09-01T00:00:00.000Z',
              archivedAt: '2026-09-02T00:00:00.000Z',
              expiresAt: '2099-01-01T00:00:00.000Z',
              retentionDays: 7,
              chatCount: 0,
              archivedChatCount: 0,
              executionCount: 0,
            },
          );
          expect(await listArchivedContainerManifests(NOTES)).toMatchObject([
            { id: task.worktreeId, kind: 'work-entry' },
          ]);
          await removeNotes();
          await settleDetachedWork();
          expect(await isListed(NOTES)).toBe(false);
          expect(await said()).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });

  describe('core.worktree.archive revision', () => {
    it(
      'refuses a stale revision as a conflict before any effect',
      async () => {
        const row = await createWorktree('removal/stale');
        const read = await readForWire(row);

        await expect(
          archiveOnTheWire(row, {
            ...read,
            expectedRevision: read.expectedRevision + 1,
          }),
        ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
        expect(effects).toEqual([]);
        await expectUntouched(row);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'does not compare the revision again on a repeat of a finished archive',
      async () => {
        const row = await createWorktree('removal/repeat');
        const read = await readForWire(row);
        await archiveOnTheWire(row, read);
        effects.length = 0;

        await expect(archiveOnTheWire(row, read)).resolves.toBeDefined();
        expect(effects).toEqual([]);
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'does not compare the revision on a cleanup recovery of an interrupted archive',
      async () => {
        const row = await createWorktree('removal/recovery');
        failCheckoutRemovalOnce();
        await rejectionOf(
          invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
          }),
        );
        const read = await readForWire(row);

        await expect(
          archiveOnTheWire(row, {
            ...read,
            expectedRevision: read.expectedRevision + 1,
          }),
        ).resolves.toBeDefined();
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('CAN-9905: an archive that cannot check its watchers', () => {
    const store = jest.requireMock<typeof WatcherStoreRoute>(
      '../daemon-watcher-store-route',
    );
    const watchers = getAppAdvisorWatcherService();
    const fenced = 'This scope is being removed or archived.';

    beforeEach(() => {
      spies.push(
        jest
          .spyOn(backgroundContext, 'backgroundExecutionContextEnabled')
          .mockReturnValue(false),
      );
    });

    afterEach(() => {
      watchers.shutdown();
    });

    function wakeup(
      row: WorktreeData,
      toolUseId: string,
    ): Promise<AppAdvisorWatcherSummary> {
      return watchers.createLocalWatcher(
        {
          kind: 'scheduled_wakeup',
          delaySeconds: toolUseId === 'existing' ? 1800 : 3600,
          scheduledFor: '',
        },
        { projectId: PROJECT_ID, worktreeId: row.uuid, chatId: 'fence-chat' },
        toolUseId,
        { chatTurn: true },
      );
    }

    async function armWakeup(row: WorktreeData): Promise<string> {
      const { id } = await wakeup(row, 'after');
      await watchers.deleteWatcher(id);
      return 'armed';
    }

    async function expectFailedArchive(
      layout: string,
      row: WorktreeData,
      failure: Error,
      rollbackFailure?: Error,
    ): Promise<void> {
      const removed = jest.fn();
      const abandoned = jest.fn();
      const release = jest.fn(
        (_target: unknown, options?: { retryOnFailure: true }) => {
          if (rollbackFailure) {
            const read = jest
              .spyOn(store, 'readWatcherStore')
              .mockRejectedValueOnce(rollbackFailure);
            spies.push(read);
          }
          return watchers.releaseLocalScopeFence(PROJECT_ID, row.uuid, options);
        },
      );
      const ports = {
        steps: {
          step: (
            _phase: string,
            run: () => Promise<unknown>,
          ): Promise<unknown> => run(),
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
            watchers.cancelLocalScope(PROJECT_ID, row.uuid),
          releaseWatcherFence: release,
          captureDeletionUsage: removed,
          turnDiffRepos: removed,
          verifyWriters: removed,
        },
      };
      const request = {
        workspaceId: PROJECT_ID,
        worktreeId: row.uuid,
        containerId: 'fence',
        host: {},
        row: null,
        expectedCreatedAt: row.createdAt,
      };
      await expect(
        runAsLocalFenceHolder(() =>
          layout === 'single-repository'
            ? archiveSingleRepoWorktreeInCore(
                ports as unknown as Parameters<
                  typeof archiveSingleRepoWorktreeInCore
                >[0],
                request,
              )
            : archiveMultiRepoWorktreeInCore(
                ports as unknown as Parameters<
                  typeof archiveMultiRepoWorktreeInCore
                >[0],
                request,
              ),
        ),
      ).rejects.toBe(failure);
      expect(removed).not.toHaveBeenCalled();
      expect(abandoned).toHaveBeenCalledTimes(1);
      expect(abandoned).toHaveBeenCalledWith({
        workspaceId: PROJECT_ID,
        worktreeId: row.uuid,
        createdAt: row.createdAt,
      });
      expect(release).toHaveBeenCalledTimes(1);
      if (rollbackFailure)
        await expect(release.mock.results[0]?.value).rejects.toBe(
          rollbackFailure,
        );
    }

    it.each(['single-repository', 'multi-repository'])(
      'lowers the watcher fence again, so a %s worktree can still schedule wakeups',
      async (layout) => {
        const row = await createWorktree(`removal/fence-${layout}`);
        try {
          await watchers.cancelLocalScope(PROJECT_ID, row.uuid);
          await expect(wakeup(row, 'fenced')).rejects.toThrow(fenced);
          await watchers.releaseLocalScopeFence(PROJECT_ID, row.uuid);

          const failure = new Error('The service is away.');
          const read = jest
            .spyOn(store, 'readWatcherStore')
            .mockRejectedValueOnce(failure);
          spies.push(read);
          await expectFailedArchive(layout, row, failure);
          expect(read).toHaveBeenCalledTimes(1);
          await expect(armWakeup(row)).resolves.toBe('armed');
        } finally {
          watchers.shutdown();
        }
      },
      TEST_TIMEOUT_MS,
    );

    async function expectWatchRestoredAfterReconnect(
      layout: string,
      earlierPass: 'none' | 'held',
    ): Promise<void> {
      const row = await createWorktree(
        `removal/rollback-${earlierPass}-${layout}`,
      );
      const existing = await wakeup(row, 'existing');
      const destination = {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        chatId: 'fence-chat',
      };
      const health = daemonHealth.createElectronDaemonHealth({
        warn: jest.fn(),
        info: jest.fn(),
      });
      health.setConsumerEnabled('pipelines', true);
      spies.push(
        jest
          .spyOn(daemonHealth, 'getElectronDaemonHealth')
          .mockReturnValue(health),
      );
      let onChange: (listed: AppAdvisorWatcherSummary[]) => void = () =>
        undefined;
      let finishEarlierPass = (): void => undefined;
      watchers.configure(
        {
          getMainWindow: () => null,
          getAppAdvisorWindow: () => null,
          ensureAppAdvisorWindow: () => Promise.reject(new Error('No window.')),
          sendAppAdvisorWindowCommand: () => undefined,
          sendChatWindowCommand: () => false,
          deliverWatcherMessage: () =>
            Promise.reject(new Error('Unexpected delivery.')),
          onChange: (listed) => onChange(listed),
        },
        { deferStartupRecovery: true },
      );
      try {
        await watchers.reconcileAtStartup();
        if (earlierPass === 'held') {
          const finished = new Promise<void>((resolve) => {
            finishEarlierPass = resolve;
          });
          const resume =
            watchers.resumeHeldChatWatcherDeliveries.bind(watchers);
          const held = new Promise<void>((resolve) => {
            spies.push(
              jest
                .spyOn(watchers, 'resumeHeldChatWatcherDeliveries')
                .mockImplementation(async () => {
                  resolve();
                  await finished;
                  await resume();
                }),
            );
          });
          health.observe({ kind: 'unreachable', reason: 'host_unavailable' });
          health.observe({ kind: 'reached' });
          await held;
        }
        const failure = new Error('Disconnected during cancellation.');
        const commit = store.commitWatcherStore;
        const write = jest
          .spyOn(store, 'commitWatcherStore')
          .mockImplementationOnce(async (...args) => {
            await commit(...args);
            health.observe({ kind: 'lost' });
            throw failure;
          });
        spies.push(write);
        await expectFailedArchive(
          layout,
          row,
          failure,
          new Error('Rollback read failed.'),
        );
        expect(write).toHaveBeenCalledTimes(1);
        await expect(wakeup(row, 'blocked')).rejects.toThrow(fenced);
        expect(await watchers.list(destination)).toEqual([]);

        const restored = new Promise<void>((resolve, reject) => {
          onChange = (listed): void => {
            if (listed.some(({ id }) => id === existing.id)) resolve();
          };
          watchers.list(destination).then(onChange, reject);
        });
        health.observe({ kind: 'reached' });
        if (earlierPass === 'held') {
          await watchers.drain();
          expect(await watchers.list(destination)).toEqual([]);
          finishEarlierPass();
        }
        await restored;
        expect(await watchers.list(destination)).toMatchObject([
          { id: existing.id },
        ]);
        await expect(armWakeup(row)).resolves.toBe('armed');
      } finally {
        finishEarlierPass();
        watchers.shutdown();
        health.stop();
        await watchers.drain();
      }
    }

    it.each(['single-repository', 'multi-repository'])(
      'keeps the %s cancellation error and restores the watch after a failed rollback read',
      (layout) => expectWatchRestoredAfterReconnect(layout, 'none'),
      TEST_TIMEOUT_MS,
    );

    it.each(['single-repository', 'multi-repository'])(
      'restores the watch of a failed %s archive when the reconnect arrives during an earlier recovery pass',
      (layout) => expectWatchRestoredAfterReconnect(layout, 'held'),
      TEST_TIMEOUT_MS,
    );

    it.each(['watcher cancellation', 'Git capture'])(
      'keeps the first error and restores the watch when a fresh archive fails at its %s and the rollback read fails too',
      async (stage) => {
        const row = await createWorktree(
          `removal/capture-${stage === 'Git capture' ? 'git' : 'watchers'}`,
        );
        const existing = await wakeup(row, 'existing');
        const destination = {
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          chatId: 'fence-chat',
        };
        watchers.configure(
          {
            getMainWindow: () => null,
            getAppAdvisorWindow: () => null,
            ensureAppAdvisorWindow: () =>
              Promise.reject(new Error('No window.')),
            sendAppAdvisorWindowCommand: () => undefined,
            sendChatWindowCommand: () => false,
            deliverWatcherMessage: () =>
              Promise.reject(new Error('Unexpected delivery.')),
          },
          { deferStartupRecovery: true },
        );
        try {
          await watchers.reconcileAtStartup();
          const failure = new Error(`Failed at the ${stage}.`);
          if (stage === 'Git capture')
            setArchivedContainerGitIoExecutorForTests(() =>
              Promise.reject(failure),
            );
          else {
            const commit = store.commitWatcherStore;
            spies.push(
              jest
                .spyOn(store, 'commitWatcherStore')
                .mockImplementationOnce(async (...args) => {
                  await commit(...args);
                  throw failure;
                }),
            );
          }
          const lower = watchers.releaseLocalScopeFence.bind(watchers);
          const rollbackFailure = new Error('Rollback read failed.');
          const release = jest
            .spyOn(watchers, 'releaseLocalScopeFence')
            .mockImplementationOnce((...args) => {
              spies.push(
                jest
                  .spyOn(store, 'readWatcherStore')
                  .mockRejectedValueOnce(rollbackFailure),
              );
              return lower(...args);
            });
          spies.push(release);

          const { archiveSingleRepoWorktree } =
            await import('../worktree-service');
          await expect(
            archiveSingleRepoWorktree({
              workspaceId: PROJECT_ID,
              worktreeId: row.uuid,
              expectedCreatedAt: row.createdAt,
            }),
          ).rejects.toThrow(failure.message);
          await expect(release.mock.results[0]?.value).rejects.toBe(
            rollbackFailure,
          );
          expect(await exists(checkoutOf(row))).toBe(true);
          expect(await rowIds()).toContain(row.uuid);

          const deadline = Date.now() + 15_000;
          let listed = await watchers.list(destination);
          while (listed.length === 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            listed = await watchers.list(destination);
          }
          expect(listed).toMatchObject([{ id: existing.id }]);
          await expect(armWakeup(row)).resolves.toBe('armed');
        } finally {
          setArchivedContainerGitIoExecutorForTests();
          watchers.shutdown();
          await watchers.drain();
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'appAdvisorWatcherDelete keeps the watcher when a paired device is unpaired before the first write (CAN-9912)',
      async () => {
        const row = await createWorktree('removal/unpaired-watcher');
        const { id } = await wakeup(row, 'existing');
        spies.push(
          jest.spyOn(watchers, 'configure').mockImplementation(() => undefined),
          jest
            .spyOn(store, 'serveWatcherControlRequests')
            .mockImplementation(() => undefined),
        );
        const { registerAppAdvisorWatcherHandlers } =
          await import('../../ipc/app-advisor-watchers');
        registerAppAdvisorWatcherHandlers({
          getMainWindow: () => null,
          getAppAdvisorWindow: () => null,
        } as never);
        const listed = async (): Promise<string[]> =>
          (
            await watchers.list({
              projectId: PROJECT_ID,
              worktreeId: row.uuid,
              chatId: 'fence-chat',
            })
          ).map((watcher) => watcher.id);
        const remove = (): Promise<unknown> =>
          invoke(IPC_CHANNELS.appAdvisorWatcherDelete, { watcherId: id });
        expect(await listed()).toEqual([id]);
        let asked = false;
        const guard = pairedWhile(() => {
          const paired = !asked;
          asked = true;
          return paired;
        });

        expect(await remove()).toEqual({
          ok: false,
          error: 'The paired session no longer authorizes this change.',
        });
        expect(await listed()).toEqual([id]);

        guard.mockRestore();
        expect(await remove()).toEqual({ ok: true });
        expect(await listed()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('T3a: Auto Delete', () => {
    it(
      'a failed teardown keeps the worktree untouched and asks for attention at the teardown',
      async () => {
        const row = await createWorktree('removal/auto-failed');
        failing.add('teardown');

        expect(await autoDelete(row, 'error')).toMatchObject({
          status: 'attention',
          recovery: {
            intent: 'delete',
            stoppingPoint: { phase: 'teardown-script' },
            subject: { workspaceId: PROJECT_ID, worktreeId: row.uuid },
          },
        });
        expect(effects).toEqual(['cancel setup', 'run teardown']);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a target refused before the archive runs no teardown',
      async () => {
        const row = await createWorktree('removal/auto-refused');

        await expect(
          withSplitClaim(row, () => autoDelete(row, 'error')),
        ).rejects.toThrow('reserved by an active project split');
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );
  });

  registerAutoDeleteDaemonChatsSuite({
    projectId: PROJECT_ID,
    timeoutMs: TEST_TIMEOUT_MS,
    createWorktree,
    archiveFromApp: (row) =>
      invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
      }),
    checkoutOf,
    rowIds,
    rowOf: async (row) =>
      (await readWorkspaceWorktrees(PROJECT_ID)).find(
        ({ uuid }) => uuid === row.uuid,
      ),
    archivedIds,
  });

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
        words: await Promise.all(
          files.map((file) =>
            readFile(file, 'utf8').catch(() => 'The file is gone'),
          ),
        ),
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
    const plans = await import('../plan-persistence');
    let made: string[] = [];
    const failing = jest
      .spyOn(plans, 'installRestoredTrackedPlans')
      .mockImplementationOnce(async () => {
        const rows = await readWorkspaceWorktrees(projectId, {
          persistRemovalCleanup: false,
        });
        made = rows.map(({ uuid }) => uuid);
        throw new Error('The restore stopped');
      });
    spies.push(failing);
    await expect(restoreArchivedContainer(projectId, row.uuid)).rejects.toThrow(
      'The restore stopped',
    );
    failing.mockRestore();
    await settleDetachedWork();
    expect(made).toEqual([row.uuid]);
    expect(await readWorkspaceWorktrees(projectId)).toEqual([]);
    expect(await chatsAside()).toEqual(before);

    const ledger = await import('../../ledger/lifecycle');
    spies.push(
      jest
        .spyOn(ledger, 'recordLedgerRestoreIntent')
        .mockResolvedValue('recorded'),
    );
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
    installServiceChats();

    it.each<[string, 2 | 3]>([
      ['its Git state', 2],
      ['its files only', 3],
    ])(
      'when a restore of %s fails, and the next restore ends with them',
      async (_, version) => {
        const row = await createWorktree('chats-aside/restore');
        await writeFile(path.join(checkoutOf(row), 'new.txt'), 'New work\n');
        if (version === 3) git(checkoutOf(row), ['add', '-N', 'new.txt']);
        await expectChatsAsideAfterFailedRestore(PROJECT_ID, row, version, () =>
          invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            repoPath: repo,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
            lockAfterArchive: true,
          }),
        );
      },
      TEST_TIMEOUT_MS,
    );

    it.each(['is not marked as restored', 'cannot be read'])(
      'when the app removes the worktree and the record of the archive %s, and the removal ends',
      async (state) => {
        const row = await createWorktree('chats-aside/removal');
        const owner = { projectId: PROJECT_ID, worktreeId: row.uuid };
        const chatsAside = await addChatsAside(PROJECT_ID, row.uuid);
        const before = await chatsAside();
        await createTrackedPlan({
          ...owner,
          source: 'claude',
          content: '# Plan of the worktree',
        });
        await writeJson(
          getArchivedContainerManifestPath(PROJECT_ID, row.uuid),
          {
            version: state === 'cannot be read' ? 99 : 1,
            kind: 'worktree',
            projectId: PROJECT_ID,
            id: row.uuid,
            name: 'Shared ID',
            createdAt: row.createdAt,
            archivedAt: row.createdAt,
            expiresAt: '2099-01-01T00:00:00.000Z',
            retentionDays: 7,
            chatCount: 0,
            archivedChatCount: 0,
            executionCount: 0,
          },
        );
        await archiveSingleRepoWorktree({
          archiveTrigger: 'internal-rollback',
          workspaceId: PROJECT_ID,
          worktreeId: row.uuid,
          retainAsArchivedContainer: false,
        });
        await settleDetachedWork();
        expect(await rowIds()).toEqual([]);
        expect(
          await listTrackedPlans(owner.projectId, owner.worktreeId),
        ).toEqual([]);
        expect(await chatsAside()).toEqual(before);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('T3b: project deletion archives each worktree with its teardown', () => {
    beforeEach(() => {
      spies.push(
        jest
          .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
          .mockResolvedValue([]),
      );
    });

    it(
      'a failed teardown refuses the deletion step-free: nothing removed, no recovery owed, and a retry succeeds',
      async () => {
        const row = await createWorktree('removal/project-failed');
        failing.add('teardown');

        expect(
          await rejectionOf(
            invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
          ),
        ).toContain('Project deletion teardown failed: teardown exploded');
        expect(effects).toEqual(['cancel setup', 'run teardown']);
        await expectUntouched(row);

        failing.clear();
        effects.length = 0;
        await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
        expect(effects).toEqual([
          'cancel setup',
          'run teardown',
          'drain live state',
        ]);
        expect(await exists(checkoutOf(row))).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a deletion refused before the archive runs no teardown',
      async () => {
        const row = await createWorktree('removal/project-refused');

        expect(
          await rejectionOf(
            withSplitClaim(row, () =>
              invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
            ),
          ),
        ).toContain(
          'Cannot delete a project while one of its worktrees is being split.',
        );
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a deletion is refused before any archive when two worktrees use one checkout',
      async () => {
        const separate = await createWorktree('removal/project-separate');
        const row = await createWorktree('removal/project-shared');
        const { other, work } = await shareCheckout(row);

        const answer = await sharedRefusalOf(
          invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
        );
        expect({
          answer,
          work: await contentsOf(work),
          rows: (await rowIds()).sort(),
          effects: [...effects],
          archived: await archivedIds(),
        }).toEqual({
          answer: 'refused',
          work: 'other work\n',
          rows: [separate.uuid, row.uuid, other.uuid].sort(),
          effects: [],
          archived: [],
        });
        await expectUntouched(separate);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    describe('with an archive that lost its record', () => {
      const isListed = async (): Promise<boolean> =>
        (await readAllSidebarItems()).items.some(({ id }) => id === PROJECT_ID);
      const deletesTheProject = (): Promise<unknown> =>
        invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });

      async function archivedWithout(
        branchName: string,
        replace?: (record: string) => Promise<void> | void,
      ): Promise<() => Promise<{ files: string[]; references: string }>> {
        const row = await createWorktree(branchName);
        await writeFile(path.join(checkoutOf(row), 'unsaved.txt'), 'work\n');
        await invoke(IPC_CHANNELS.worktreeArchive, {
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          expectedCreatedAt: row.createdAt,
        });
        const manifest = getArchivedContainerManifestPath(PROJECT_ID, row.uuid);
        await rm(manifest);
        await replace?.(manifest);
        const folder = getArchivedContainerDir(PROJECT_ID, row.uuid);
        return async () => ({
          files: await Promise.all(
            (await readdir(folder, { recursive: true }))
              .sort()
              .map(
                async (name) =>
                  `${name} ${await readFile(path.join(folder, name), 'base64').catch(() => 'no file')}`,
              ),
          ),
          references: git(repo, [
            'for-each-ref',
            `refs/app/archived-containers/${PROJECT_ID}/${row.uuid}/`,
          ]),
        });
      }

      it(
        'a person can delete the project',
        async () => {
          await archivedWithout('removal/record-lost');
          await deletesTheProject();
          expect(await exists(getWorkspaceDir(PROJECT_ID))).toBe(false);
          expect(await isListed()).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it.each<
        [
          string,
          ((record: string) => Promise<void> | void) | undefined,
          RegExp,
          () => Promise<unknown>,
        ]
      >([
        [
          'a deletion that no person ordered',
          undefined,
          /no such file.*container\.json/,
          (): Promise<void> =>
            deleteWorkspaceById(PROJECT_ID, 'shared_container_fork'),
        ],
        [
          'the deletion by a person when the record is damaged',
          (record): Promise<void> => writeFile(record, '{'),
          /JSON/,
          deletesTheProject,
        ],
        [
          'the deletion by a person when the record is a link to nothing',
          (record): Promise<void> => symlink(`${record}.gone`, record),
          /no such file.*container\.json/,
          deletesTheProject,
        ],
        [
          'the deletion by a person when the place of the record cannot be looked at',
          (record): void => {
            const { lstat } = fs;
            spies.push(
              jest.spyOn(fs, 'lstat').mockImplementation((entry, options) =>
                entry === record
                  ? Promise.reject(
                      Object.assign(new Error('EACCES: not allowed'), {
                        code: 'EACCES',
                      }),
                    )
                  : lstat(entry, options),
              ),
            );
          },
          /EACCES/,
          deletesTheProject,
        ],
      ])(
        '%s stops, and the archive stays with its Git references',
        async (_name, replace, reason, remove) => {
          const state = await archivedWithout('removal/record-kept', replace);
          const before = await state();
          expect(before.references).not.toBe('');
          await expect(remove()).rejects.toThrow(reason);
          expect(await state()).toEqual(before);
          expect(await isListed()).toBe(true);
        },
        TEST_TIMEOUT_MS,
      );
    });

    const MEMBERS = 'members';

    async function createMembersWorktree(): Promise<{ worktreeId: string }> {
      await mkdir(path.join(root, 'api'));
      await mkdir(path.join(root, 'web'));
      const api = createRepository(path.join(root, 'api'));
      const web = createRepository(path.join(root, 'web'));
      const teardown = { teardown: 'echo down' };
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: MEMBERS,
            name: 'Members',
            type: 'multi-repo',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      });
      await writeJson(getWorkspaceConfigPath(MEMBERS), {
        version: 1,
        type: 'multi-repo',
        repos: [
          { id: 'api', name: 'api', repoPath: api, scripts: teardown },
          { id: 'web', name: 'web', repoPath: web, scripts: teardown },
        ],
        scripts: {
          'before-teardown': 'echo before',
          'after-teardown': 'echo after',
        },
      });
      const created = recordOf(
        await invoke(IPC_CHANNELS.workspaceCreateWorktree, {
          workspaceId: MEMBERS,
          branchName: 'topic',
        }),
      );
      await settleDetachedWork();
      return { worktreeId: String(created.id) };
    }

    it(
      'a multi-repo archive is refused while another listed worktree uses its checkout, keeping both and the files',
      async () => {
        const { worktreeId } = await createMembersWorktree();
        const listed = (): Promise<WorktreeData[]> =>
          readWorkspaceWorktrees(MEMBERS);
        const find = async (id: string): Promise<WorktreeData> => {
          const found = (await listed()).find((entry) => entry.uuid === id);
          if (!found) throw new Error(`No persisted row for ${id}`);
          return found;
        };
        const row = await find(worktreeId);
        const { work } = await shareCheckout(
          row,
          MEMBERS,
          async (branchName) => {
            const created = recordOf(
              await invoke(IPC_CHANNELS.workspaceCreateWorktree, {
                workspaceId: MEMBERS,
                branchName,
              }),
            );
            await settleDetachedWork();
            return find(String(created.id));
          },
        );
        const member = path.join(path.dirname(work), 'repos', 'api', 'new.txt');
        await writeFile(member, 'member work\n');
        const rows = await listed();

        const answer = await sharedRefusalOf(
          invoke(IPC_CHANNELS.workspaceArchiveWorktree, {
            workspaceId: MEMBERS,
            worktreeId,
            expectedCreatedAt: row.createdAt,
          }),
        );
        expect({
          answer,
          work: await contentsOf(work),
          member: await contentsOf(member),
          rows: await listed(),
          effects: [...effects],
        }).toEqual({
          answer: 'refused',
          work: 'other work\n',
          member: 'member work\n',
          rows,
          effects: [],
        });
      },
      TEST_TIMEOUT_MS,
    );

    async function stopAtCheckoutRemoval(
      prepare?: (pkg: string) => Promise<void>,
    ): Promise<{
      row: WorktreeData;
      quarantine: string;
    }> {
      const row = await createWorktree('removal/project-stopped');
      const dir = checkoutOf(row);
      await writeFile(path.join(dir, 'notes.txt'), 'captured work\n');
      await writeFile(
        path.join(dir, '.gitignore'),
        'ignored.txt\nnode_modules/\n',
      );
      const store = path.join(root, 'store');
      await mkdir(path.join(store, 'moved'), { recursive: true });
      await writeFile(path.join(store, 'index.js'), 'package\n');
      await writeFile(path.join(store, 'moved', 'old.txt'), 'late edit\n');
      const pkg = path.join(dir, 'node_modules', 'pkg');
      await mkdir(pkg, { recursive: true });
      await link(path.join(store, 'index.js'), path.join(pkg, 'index.js'));
      await writeFile(path.join(pkg, 'package.json'), '{}\n');
      await writeFile(path.join(pkg, '.gitattributes'), '* text=auto\n');
      await prepare?.(pkg);
      failCheckoutRemovalOnce();
      await rejectionOf(
        invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
      );
      const quarantine = path.join(
        path.dirname(dir),
        `.${path.basename(dir)}.archive-quarantine`,
      );
      expect(await contentsOf(path.join(quarantine, 'notes.txt'))).toBe(
        'captured work\n',
      );
      return { row, quarantine };
    }

    it(
      'a deletion stopped while removing a checkout is finished only by another project deletion, as the discard description says',
      async () => {
        const { row } = await stopAtCheckoutRemoval();
        const refusal = { reason: 'retry-available', retry: 'delete-project' };

        expect(await describeDiscard(row)).toMatchObject({
          status: 'refused',
          refusal,
        });
        expect(
          await invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
            typedRefusal: true,
          }),
        ).toMatchObject({
          success: false,
          refusal: { reason: 'recovery-required', discard: { refusal } },
        });
        expect(await rowIds()).toContain(row.uuid);

        await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        expect(await isWorkspaceIndexed(PROJECT_ID)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['README.md', 'before retry'],
      ['new.txt', 'before retry'],
      ['ignored.txt', 'before retry'],
      ['moved/old.txt', 'before retry'],
      ['notes.txt', 'at the removal lock'],
      ['README.md', 'after Git compared it under the removal lock'],
    ])(
      'retrying project deletion preserves a late write to %s in the verified quarantine (%s)',
      async (name, when) => {
        const { row, quarantine } = await stopAtCheckoutRemoval();
        const file = path.join(quarantine, name);
        const edit = (): Promise<void> =>
          name === 'moved/old.txt'
            ? rename(path.join(root, 'store', 'moved'), path.dirname(file))
            : writeFile(file, 'late edit\n');
        if (when === 'before retry') {
          if (name === 'new.txt') await rm(path.join(quarantine, 'README.md'));
          await edit();
        } else if (when === 'at the removal lock') {
          atRemovalLock(edit);
        } else {
          atRemovalLock(() => {
            const { lstat } = fs;
            let saved = false;
            spies.push(
              jest
                .spyOn(fs, 'lstat')
                .mockImplementation(async (entry, options) => {
                  if (entry === file && !saved) {
                    saved = true;
                    await edit();
                  }
                  return lstat(entry, options);
                }),
            );
          });
        }

        expect(
          await rejectionOf(
            invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
          ),
        ).toContain('An interrupted archive needs manual recovery');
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
      TEST_TIMEOUT_MS,
    );

    it.each(['README.md', '.gitignore'])(
      'retrying project deletion finishes a quarantine that still holds ignored files from before it stopped (%s already removed)',
      async (removed) => {
        const { quarantine } = await stopAtCheckoutRemoval();
        await rm(path.join(quarantine, removed));
        const elsewhere = path.join(root, 'store', 'elsewhere.js');
        await link(path.join(root, 'store', 'index.js'), elsewhere);
        expect(
          await contentsOf(
            path.join(quarantine, 'node_modules', 'pkg', 'index.js'),
          ),
        ).toBe('package\n');

        await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
        expect(await exists(quarantine)).toBe(false);
        expect(await contentsOf(elsewhere)).toBe('package\n');
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        expect(await isWorkspaceIndexed(PROJECT_ID)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    const OLD = new Date(1_000_000_000_000);

    async function linkOldPair(pkg: string): Promise<void> {
      const artifact = path.join(pkg, 'artifact');
      await writeFile(artifact, 'old bytes\n');
      await utimes(artifact, OLD, OLD);
      await link(artifact, path.join(pkg, 'alias'));
    }

    async function sealOldDirectory(pkg: string): Promise<void> {
      const sealed = path.join(pkg, 'sealed');
      await mkdir(sealed);
      await writeFile(path.join(sealed, 'old.txt'), 'old bytes\n');
      await utimes(sealed, OLD, OLD);
      await chmod(sealed, 0o555);
    }

    function saveWhileHashing(pkg: string, file: string): () => boolean {
      const { open } = fs;
      let saved = false;
      spies.push(
        jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
          if (
            !saved &&
            (args[0] === path.join(pkg, 'artifact') ||
              args[0] === path.join(pkg, 'alias'))
          ) {
            saved = true;
            await writeFile(file, 'late edit\n');
          }
          return open(...args);
        }),
      );
      return () => saved;
    }

    const removeArtifact = (pkg: string): Promise<void> =>
      rm(path.join(pkg, 'artifact'));
    const unseal = (pkg: string): Promise<void> =>
      chmod(path.join(pkg, 'sealed'), 0o755);

    it.each([
      ['removed one of two old hard links', linkOldPair, removeArtifact],
      ['made an old directory writable', sealOldDirectory, unseal],
    ])(
      'retrying project deletion finishes when the stopped removal had %s',
      async (_what, prepare, stop) => {
        const { quarantine } = await stopAtCheckoutRemoval(prepare);
        await stop(path.join(quarantine, 'node_modules', 'pkg'));

        await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
        expect(await exists(quarantine)).toBe(false);
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        expect(await isWorkspaceIndexed(PROJECT_ID)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      [
        'the removed hard link',
        'alias',
        linkOldPair,
        async (pkg: string): Promise<void> => {
          await writeFile(path.join(pkg, 'artifact'), 'late edit\n');
          await removeArtifact(pkg);
          await utimes(path.join(pkg, 'alias'), OLD, OLD);
        },
      ],
      [
        'the remaining hard link',
        'alias',
        linkOldPair,
        async (pkg: string): Promise<void> => {
          await removeArtifact(pkg);
          await writeFile(path.join(pkg, 'alias'), 'late edit\n');
          await utimes(path.join(pkg, 'alias'), OLD, OLD);
        },
      ],
      [
        'a file beside the remaining hard link while that is hashed',
        'package.json',
        linkOldPair,
        async (pkg: string): Promise<void> => {
          await removeArtifact(pkg);
          atRemovalLock(() => {
            saveWhileHashing(pkg, path.join(pkg, 'package.json'));
          });
        },
      ],
      [
        'a file in the directory made writable',
        'sealed/old.txt',
        sealOldDirectory,
        async (pkg: string): Promise<void> => {
          await unseal(pkg);
          const file = path.join(pkg, 'sealed', 'old.txt');
          await writeFile(file, 'late edit\n');
          await utimes(file, OLD, OLD);
        },
      ],
    ])(
      'retrying project deletion keeps a late write to %s, even with an old modification time',
      async (_what, name, prepare, save) => {
        const { quarantine } = await stopAtCheckoutRemoval(prepare);
        const pkg = path.join(quarantine, 'node_modules', 'pkg');
        await save(pkg);

        expect(
          await rejectionOf(
            invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
          ),
        ).toContain('An interrupted archive needs manual recovery');
        expect(await contentsOf(path.join(pkg, name))).toBe('late edit\n');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'project deletion keeps a tracked file saved while it hashes old hard links before the removal',
      async () => {
        const row = await createWorktree('removal/save-while-hashing');
        const dir = checkoutOf(row);
        await writeFile(path.join(dir, '.gitignore'), 'node_modules/\n');
        const pkg = path.join('node_modules', 'pkg');
        await mkdir(path.join(dir, pkg), { recursive: true });
        await linkOldPair(path.join(dir, pkg));
        const quarantine = path.join(
          path.dirname(dir),
          `.${path.basename(dir)}.archive-quarantine`,
        );
        const file = path.join(quarantine, 'README.md');
        const saved = saveWhileHashing(path.join(quarantine, pkg), file);

        await rejectionOf(
          invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
        );
        expect(saved()).toBe(true);
        expect(await contentsOf(file)).toBe('late edit\n');
        expect(await rowIds()).toContain(row.uuid);
      },
      TEST_TIMEOUT_MS,
    );

    async function refusedLateIgnoredFile(): Promise<{
      row: WorktreeData;
      quarantine: string;
      late: string;
    }> {
      const { row, quarantine } = await stopAtCheckoutRemoval();
      const late = path.join(quarantine, 'node_modules', 'pkg', 'late.js');
      await writeFile(late, 'late edit\n');
      await rejectionOf(
        invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
      );
      expect(await contentsOf(late)).toBe('late edit\n');
      return { row, quarantine, late };
    }

    it(
      'a late ignored file is kept until its discard is confirmed, and then the project can be deleted',
      async () => {
        const { row, quarantine, late } = await refusedLateIgnoredFile();
        const described = await describeDiscard(row);
        expect(described.status).toBe('discardable');
        expect(described.targets).toContainEqual(
          expect.objectContaining({ kind: 'git-quarantine', path: quarantine }),
        );

        expect(await discard(row, 'another-description')).toMatchObject({
          status: 'refused',
          reason: 'changed',
        });
        expect(await contentsOf(late)).toBe('late edit\n');

        const discarded = await discard(row, confirmationOf(described));
        expect(discarded.status).toBe('discarded');
        expect(discarded.removed).toContain('git-quarantine');
        expect(await exists(quarantine)).toBe(false);
        expect(await rowIds()).not.toContain(row.uuid);
        await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        expect(await isWorkspaceIndexed(PROJECT_ID)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'once a late ignored file is moved out, the discard refuses and another project deletion finishes',
      async () => {
        const { row, quarantine, late } = await refusedLateIgnoredFile();
        const saved = path.join(root, 'saved.js');
        await rename(late, saved);

        expect(
          await discard(row, confirmationOf(await describeDiscard(row))),
        ).toMatchObject({
          status: 'refused',
          reason: 'retry-available',
          description: {
            refusal: { reason: 'retry-available', retry: 'delete-project' },
          },
        });
        expect(await exists(quarantine)).toBe(true);

        await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
        expect(await exists(quarantine)).toBe(false);
        expect(await contentsOf(saved)).toBe('late edit\n');
      },
      TEST_TIMEOUT_MS,
    );

    async function membersWithOldFiles(): Promise<{
      dir: string;
      quarantine: string;
    }> {
      const { worktreeId } = await createMembersWorktree();
      const dir = getWorktreeDir(MEMBERS, worktreeId);
      for (const member of ['api', 'web']) {
        const checkout = path.join(dir, 'repos', member);
        await writeFile(path.join(checkout, '.gitignore'), 'ignored.txt\n');
        await writeFile(path.join(checkout, 'ignored.txt'), 'old\n');
      }
      await writeFile(path.join(dir, 'root-notes.txt'), 'old\n');
      return {
        dir,
        quarantine: path.join(
          path.dirname(dir),
          `.${path.basename(dir)}.archive-quarantine`,
        ),
      };
    }

    async function stopMembersAtCheckoutRemoval(
      quarantine: string,
    ): Promise<void> {
      failCheckoutRemovalOnce();
      expect(
        await rejectionOf(
          invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS }),
        ),
      ).not.toContain('An interrupted archive needs manual recovery');
      expect(await contentsOf(path.join(quarantine, 'root-notes.txt'))).toBe(
        'old\n',
      );
    }

    it.each([
      ['repos/api/README.md', 'the first try'],
      ['root-notes.txt', 'the first try'],
      ['root-notes.txt', 'a retry'],
    ])(
      'deleting a multi-repo project keeps a save to %s made while %s compares a clone beside the checkouts with its copy',
      async (name, when) => {
        const { dir, quarantine } = await membersWithOldFiles();
        const clone = path.join(dir, 'repos', 'scratch');
        git(root, ['clone', '-q', path.join(root, 'api', 'app'), clone]);
        const last = path.join(quarantine, 'zz-last.txt');
        await writeFile(path.join(dir, 'zz-last.txt'), 'old\n');
        if (when === 'a retry') await stopMembersAtCheckoutRemoval(quarantine);
        const file = path.join(quarantine, name);
        const { open } = fs;
        let saved = false;
        spies.push(
          jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
            if (
              args[0] === last &&
              !saved &&
              (when === 'the first try' ||
                !(await exists(path.join(quarantine, 'repos', 'web'))))
            ) {
              saved = true;
              await writeFile(file, 'late edit\n');
            }
            return open(...args);
          }),
        );

        await rejectionOf(
          invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS }),
        );
        expect(saved).toBe(true);
        expect(await contentsOf(file)).toBe('late edit\n');
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        expect(await isWorkspaceIndexed(MEMBERS)).toBe(true);

        await rm(file);
        await invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS });
        expect(await exists(quarantine)).toBe(false);
        expect(await isWorkspaceIndexed(MEMBERS)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'retrying a multi-repo project deletion keeps both checkouts when one has a late edit',
      async () => {
        const { quarantine } = await membersWithOldFiles();
        await stopMembersAtCheckoutRemoval(quarantine);
        const late = path.join(quarantine, 'repos', 'web', 'ignored.txt');
        await writeFile(late, 'late edit\n');

        await rejectionOf(
          invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS }),
        );
        expect(await contentsOf(late)).toBe('late edit\n');
        expect(
          await contentsOf(
            path.join(quarantine, 'repos', 'api', 'ignored.txt'),
          ),
        ).toBe('old\n');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'retrying a multi-repo project deletion finishes with ignored member files and workspace root files from before it stopped',
      async () => {
        const { quarantine } = await membersWithOldFiles();
        await stopMembersAtCheckoutRemoval(quarantine);

        await invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS });
        expect(await exists(quarantine)).toBe(false);
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        expect(await isWorkspaceIndexed(MEMBERS)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'retrying project deletion finishes a partly removed quarantine when the remaining files match',
      async () => {
        const { quarantine } = await stopAtCheckoutRemoval();
        await rm(path.join(quarantine, 'README.md'));

        await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
        expect(await exists(quarantine)).toBe(false);
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        expect(await isWorkspaceIndexed(PROJECT_ID)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a failing member teardown still runs the others, then refuses before the root teardown and removes nothing',
      async () => {
        const { worktreeId } = await createMembersWorktree();
        const memberRows = async (): Promise<string[]> =>
          (await readWorkspaceWorktrees(MEMBERS)).map((entry) => entry.uuid);
        expect(await memberRows()).toEqual([worktreeId]);
        effects.length = 0;
        failing.add('teardown api');

        expect(
          await rejectionOf(
            invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS }),
          ),
        ).toContain('Project deletion teardown failed: teardown api exploded');
        expect(effects.slice(0, 2)).toEqual([
          'cancel setup',
          'run before-teardown',
        ]);
        expect(effects.slice(2).sort()).toEqual([
          'run teardown api',
          'run teardown web',
        ]);
        expect(await exists(getWorktreeDir(MEMBERS, worktreeId))).toBe(true);
        expect(await memberRows()).toEqual([worktreeId]);
      },
      TEST_TIMEOUT_MS,
    );

    describe('a paired device that is unpaired during its delete', () => {
      async function indexed(workspaceId: string): Promise<boolean> {
        const { isWorkspaceIndexed } = await import('../workspace-deletion');
        return isWorkspaceIndexed(workspaceId);
      }

      const journalFiles = async (): Promise<string[]> =>
        (await readdir(getW5DestructiveLifecycleDir())).sort();

      it(
        'project:delete is refused when the device is unpaired during the teardown, and this computer can still delete the project',
        async () => {
          const row = await createWorktree('removal/unpaired-project');
          const guard = pairedWhile(
            () => !effects.includes('drain live state'),
          );

          expect(
            await refusalOf(
              invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
            ),
          ).toMatchObject(REVOKED);
          expect(effects).toEqual([
            'cancel setup',
            'run teardown',
            'drain live state',
          ]);
          await expectUntouched(row);
          expect(await archivedIds()).toEqual([]);
          expect(await indexed(PROJECT_ID)).toBe(true);
          expect(await readWorkspaceDestructiveRecoveries(PROJECT_ID)).toEqual(
            [],
          );

          guard.mockRestore();
          await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
          expect(await exists(checkoutOf(row))).toBe(false);
          expect(await indexed(PROJECT_ID)).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'project:delete of a project with no worktrees is refused when the device is unpaired before the project is removed',
        async () => {
          let paired = true;
          pairedWhile(() => paired);
          spies.push(
            jest
              .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
              .mockImplementation(() => {
                paired = false;
                return Promise.resolve([]);
              }),
          );

          expect(
            await refusalOf(
              invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID }),
            ),
          ).toMatchObject(REVOKED);
          expect(paired).toBe(false);
          expect(await indexed(PROJECT_ID)).toBe(true);
          expect(await exists(getWorkspaceConfigPath(PROJECT_ID))).toBe(true);
          expect(await readWorkspaceDestructiveRecoveries(PROJECT_ID)).toEqual(
            [],
          );
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'project:delete finishes when the device is unpaired after the first worktree is archived',
        async () => {
          await createWorktree('removal/unpaired-first');
          await createWorktree('removal/unpaired-second');
          const drains = (): number =>
            effects.filter((effect) => effect === 'drain live state').length;
          pairedWhile(() => drains() < 2);

          await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
          expect(drains()).toBe(2);
          expect(await indexed(PROJECT_ID)).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'project:delete from a device that stays paired deletes the project',
        async () => {
          const row = await createWorktree('removal/paired-project');
          pairedWhile(() => true);

          await invoke(IPC_CHANNELS.projectDelete, { projectId: PROJECT_ID });
          expect(await exists(checkoutOf(row))).toBe(false);
          expect(await indexed(PROJECT_ID)).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'workspace:delete is refused when the device is unpaired during the teardown',
        async () => {
          const { worktreeId } = await createMembersWorktree();
          effects.length = 0;
          pairedWhile(() => !effects.includes('run after-teardown'));

          expect(
            await refusalOf(
              invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS }),
            ),
          ).toMatchObject(REVOKED);
          expect(effects).toContain('run after-teardown');
          expect(effects).not.toContain('drain live state');
          expect(await exists(getWorktreeDir(MEMBERS, worktreeId))).toBe(true);
          expect(
            (await readWorkspaceWorktrees(MEMBERS)).map((entry) => entry.uuid),
          ).toEqual([worktreeId]);
          expect(await listArchivedContainerManifests(MEMBERS)).toEqual([]);
          expect(await indexed(MEMBERS)).toBe(true);
          expect(await readWorkspaceDestructiveRecoveries(MEMBERS)).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'workspace:delete from a device that stays paired deletes the project',
        async () => {
          const { worktreeId } = await createMembersWorktree();
          pairedWhile(() => true);

          await invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MEMBERS });
          expect(await exists(getWorktreeDir(MEMBERS, worktreeId))).toBe(false);
          expect(await indexed(MEMBERS)).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'worktree:discard is refused when the device is unpaired during the teardown, the interrupted archive stays as it was, and this computer can still discard it',
        async () => {
          const row = await createWorktree('removal/unpaired-discard');
          await interruptedArchive(row, 'prepare-teardown', 'fails');
          await loseSource();
          const described = await describeDiscard(row);
          const journal = await journalOf(row);
          const files = await journalFiles();
          expect(journal).toMatchObject({ state: 'recovery-required' });
          effects.length = 0;
          const guard = pairedWhile(
            () => !effects.includes('drain live state'),
          );

          expect(
            await refusalOf(discard(row, confirmationOf(described))),
          ).toMatchObject(REVOKED);
          expect(effects).toEqual(['drain live state']);
          expect(await exists(checkoutOf(row))).toBe(true);
          expect(await rowIds()).toContain(row.uuid);
          expect(await journalOf(row)).toEqual(journal);
          expect(await journalFiles()).toEqual(files);

          guard.mockRestore();
          expect(
            await discard(row, confirmationOf(await describeDiscard(row))),
          ).toMatchObject({ status: 'discarded' });
          expect(await exists(checkoutOf(row))).toBe(false);
          expect(await rowIds()).not.toContain(row.uuid);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'worktree:discard of a retained archive is refused when the device is unpaired before the archive is removed',
        async () => {
          const row = await createWorktree('removal/unpaired-retained');
          await invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
            lockAfterArchive: true,
          });
          await loseSource();
          const described = await describeDiscard(row, {
            retainedArchives: true,
          });
          let paired = true;
          pairedWhile(() => paired);
          spies.push(
            jest
              .spyOn(discardRoute, 'discardWorktreeThroughDaemon')
              .mockImplementation((request, execute) =>
                inspector.discardWorktree(request, () => {
                  paired = false;
                  return execute();
                }),
              ),
          );

          expect(
            await refusalOf(
              discard(row, confirmationOf(described), {
                retainedArchives: true,
              }),
            ),
          ).toMatchObject(REVOKED);
          expect(paired).toBe(false);
          expect(await archivedIds()).toEqual([row.uuid]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'worktree:discard from a device that stays paired discards the worktree',
        async () => {
          const row = await createWorktree('removal/paired-discard');
          await loseSource();
          const described = await describeDiscard(row);
          pairedWhile(() => true);

          expect(await discard(row, confirmationOf(described))).toMatchObject({
            status: 'discarded',
            removed: ['live-checkout'],
          });
          expect(await rowIds()).not.toContain(row.uuid);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'chat-project:delete is refused when the device is unpaired while the chats stop, and its tasks stay usable',
        async () => {
          const tasks = await createNotesProject();
          const saved = await readFile(tasks, 'utf8');
          pairedWhile(() => !effects.includes('stop task-a'));

          expect(
            await refusalOf(
              invoke(IPC_CHANNELS.chatProjectDelete, {
                projectId: NOTES,
                chatDisposition: 'delete',
              }),
            ),
          ).toMatchObject(REVOKED);
          expect(effects).toContain('stop task-a');
          expect(await indexed(NOTES)).toBe(true);
          expect(await readFile(tasks, 'utf8')).toBe(saved);
          expect(await readdir(getWorkspaceDir(NOTES))).not.toContain(
            '.work-entries.retired',
          );
          expect(await readWorkspaceDestructiveRecoveries(NOTES)).toEqual([]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'chat-project:delete from a device that stays paired deletes the project',
        async () => {
          const tasks = await createNotesProject();
          pairedWhile(() => true);

          await invoke(IPC_CHANNELS.chatProjectDelete, {
            projectId: NOTES,
            chatDisposition: 'delete',
          });
          expect(await indexed(NOTES)).toBe(false);
          expect(await exists(tasks)).toBe(false);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'chat-project:delete keeps a project whose repositories were not all confirmed, before and after its chats stop',
        async () => {
          await createNotesProject();
          const projectDir = path.join(getWorkspaceDir(NOTES), 'home');
          await mkdir(projectDir);
          const keepRepository = async (name: string): Promise<void> => {
            cpSync(repo, path.join(projectDir, name), { recursive: true });
            await writeFile(path.join(projectDir, name, 'draft.txt'), name);
          };
          const deleteNotes = (paths?: string[]): Promise<string> =>
            rejectionOf(
              invoke(IPC_CHANNELS.chatProjectDelete, {
                projectId: NOTES,
                chatDisposition: 'delete',
                ...(paths && { confirmedRepositories: { paths } }),
              }),
            );
          const expectKept = async (names: string[]): Promise<void> => {
            expect(await indexed(NOTES)).toBe(true);
            expect(await readWorkspaceDestructiveRecoveries(NOTES)).toEqual([]);
            for (const name of names) {
              const kept = path.join(projectDir, name);
              expect(git(kept, ['rev-parse', 'HEAD'])).toBe(
                git(repo, ['rev-parse', 'HEAD']),
              );
              expect(await contentsOf(path.join(kept, 'draft.txt'))).toBe(name);
            }
          };
          await keepRepository('api');

          expect(await deleteNotes()).toContain('api');
          expect(effects).toEqual([]);
          await expectKept(['api']);

          let late = false;
          pairedWhile(() => {
            if (!late && effects.includes('stop task-a')) {
              late = true;
              cpSync(repo, path.join(projectDir, 'late'), { recursive: true });
            }
            return true;
          });
          expect(await deleteNotes(['api'])).toContain('late');
          expect(effects).toContain('stop task-a');
          await writeFile(path.join(projectDir, 'late', 'draft.txt'), 'late');
          await expectKept(['api', 'late']);

          effects.length = 0;
          let checksAfterStop = 0;
          pairedWhile(
            () => !effects.includes(`stop ${NOTES}`) || ++checksAfterStop < 2,
          );
          await deleteNotes(['api', 'late']);
          expect(checksAfterStop).toBe(2);
          await expectKept(['api', 'late']);

          const configPath = path.join(
            getWorkspaceDir(NOTES),
            'workspace.json',
          );
          const config = await readFile(configPath, 'utf8');
          const unavailable = 'configuration is unavailable';
          pairedWhile(() => true);
          effects.length = 0;
          await writeFile(configPath, '{');
          expect(await deleteNotes(['api', 'late'])).toContain(unavailable);
          expect(effects).toEqual([]);
          await writeFile(configPath, config);
          await expectKept(['api', 'late']);

          let checksWhileUnreadable = 0;
          pairedWhile(() => {
            if (!effects.includes(`stop ${NOTES}`)) return true;
            if (++checksWhileUnreadable === 1) {
              cpSync(repo, path.join(projectDir, 'unseen'), {
                recursive: true,
              });
              writeFileSync(configPath, '{');
            } else writeFileSync(configPath, config);
            return true;
          });
          expect(await deleteNotes(['api', 'late'])).toContain(unavailable);
          expect(checksWhileUnreadable).toBe(1);
          await writeFile(configPath, config);
          await writeFile(
            path.join(projectDir, 'unseen', 'draft.txt'),
            'unseen',
          );
          await expectKept(['api', 'late', 'unseen']);

          const locked = path.join(projectDir, 'locked');
          await mkdir(locked);
          effects.length = 0;
          pairedWhile(() => {
            if (effects.includes(`stop ${NOTES}`)) chmodSync(locked, 0o000);
            return true;
          });
          const unfinished = await deleteNotes([
            'api',
            'late',
            'unseen',
          ]).finally(() => chmodSync(locked, 0o755));
          expect(effects).toContain(`stop ${NOTES}`);
          expect(unfinished).toContain("couldn't be fully checked");
          expect(unfinished).toContain('Try again.');
          expect(unfinished).not.toContain('Update the app');
          await expectKept(['api', 'late', 'unseen']);
        },
        TEST_TIMEOUT_MS,
      );

      function pairedOnArrivalOnly(): { mockRestore(): void } {
        let asked = false;
        return pairedWhile(() => {
          const paired = !asked;
          asked = true;
          return paired;
        });
      }

      describe('archived-containers:delete', () => {
        const archiveRefs = (): string =>
          git(repo, [
            'for-each-ref',
            '--format=%(refname) %(objectname)',
            `refs/app/archived-containers/${PROJECT_ID}/`,
          ]);

        async function archivedWorktree(): Promise<() => Promise<unknown>> {
          const row = await createWorktree('removal/unpaired-archive');
          await invoke(IPC_CHANNELS.worktreeArchive, {
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
            lockAfterArchive: true,
          });
          const [manifest] = await listArchivedContainerManifests(PROJECT_ID);
          if (!manifest) throw new Error('The worktree was not archived');
          registerArchivedContainerHandlers({
            dispatcher: runtime,
            resolveCaller: (): CanopyCallerDescriptor => USER,
          });
          return () =>
            invoke(IPC_CHANNELS.archivedContainersDelete, {
              projectId: PROJECT_ID,
              containerId: manifest.id,
            });
        }

        it(
          'is refused when the device is unpaired before the archive is removed, and this computer can still delete it',
          async () => {
            const deleteArchive = await archivedWorktree();
            const archived = await archivedIds();
            const refs = archiveRefs();
            expect(refs).not.toBe('');
            let paired = true;
            const guard = pairedWhile(() => paired);
            const storage = jest.requireMock<typeof ArchiveStorage>(
              '../daemon-archive-storage-route',
            );
            const prepare = storage.prepareArchiveStorageTarget;
            spies.push(
              jest
                .spyOn(storage, 'prepareArchiveStorageTarget')
                .mockImplementation((manifest) => {
                  paired = false;
                  return prepare(manifest);
                }),
            );

            expect(await refusalOf(deleteArchive())).toMatchObject(REVOKED);
            expect(paired).toBe(false);
            expect(await archivedIds()).toEqual(archived);
            expect(archiveRefs()).toBe(refs);

            guard.mockRestore();
            expect(await deleteArchive()).toEqual({ deleted: true });
            expect(await archivedIds()).toEqual([]);
          },
          TEST_TIMEOUT_MS,
        );

        it(
          'finishes when the device is unpaired after the first write',
          async () => {
            const deleteArchive = await archivedWorktree();
            pairedWhile(() => archiveRefs() !== '');

            expect(await deleteArchive()).toEqual({ deleted: true });
            expect(archiveRefs()).toBe('');
            expect(await archivedIds()).toEqual([]);
          },
          TEST_TIMEOUT_MS,
        );
      });

      it(
        'workspace:remove-repo is refused when the device is unpaired before the project is saved, and this computer can still remove the repo',
        async () => {
          await createMembersWorktree();
          const settings = getWorkspaceConfigPath(MEMBERS);
          const saved = await readFile(settings, 'utf8');
          const remove = (): Promise<unknown> =>
            invoke(IPC_CHANNELS.workspaceRemoveRepo, {
              workspaceId: MEMBERS,
              repoId: 'api',
            });
          const guard = pairedOnArrivalOnly();

          expect(await refusalOf(remove())).toMatchObject(REVOKED);
          expect(await readFile(settings, 'utf8')).toBe(saved);

          guard.mockRestore();
          await remove();
          expect(JSON.parse(await readFile(settings, 'utf8'))).toMatchObject({
            repos: [{ id: 'web' }],
          });
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'workspace:convert-type is refused both ways when the device is unpaired before the first write, and this computer can still convert',
        async () => {
          const settings = getWorkspaceConfigPath(PROJECT_ID);
          const repoSettings = getCanopyJsonPath(repo);
          const typeOf = async (): Promise<unknown> =>
            recordOf(JSON.parse(await readFile(settings, 'utf8'))).type;
          const convert = (targetType: string): Promise<unknown> =>
            invoke(IPC_CHANNELS.workspaceConvertType, {
              workspaceId: PROJECT_ID,
              targetType,
              claudeMdMode: 'unchanged',
            });
          let guard = pairedOnArrivalOnly();

          expect(await refusalOf(convert('multi-repo'))).toMatchObject(REVOKED);
          expect(await typeOf()).toBe('single-repo');
          expect(await exists(repoSettings)).toBe(false);
          expect(await exists(path.join(repo, '.gitignore'))).toBe(false);

          guard.mockRestore();
          await convert('multi-repo');
          expect(await typeOf()).toBe('multi-repo');
          const saved = await readFile(repoSettings, 'utf8');
          guard = pairedOnArrivalOnly();

          expect(await refusalOf(convert('single-repo'))).toMatchObject(
            REVOKED,
          );
          expect(await typeOf()).toBe('multi-repo');
          expect(await readFile(repoSettings, 'utf8')).toBe(saved);

          guard.mockRestore();
          await convert('single-repo');
          expect(await typeOf()).toBe('single-repo');
        },
        TEST_TIMEOUT_MS,
      );

      describe('chat:reset-to-point', () => {
        const LOST = {
          name: 'ChatSendAuthorizationRevokedError',
          message: 'The paired session no longer authorizes this change.',
        };
        const target = {
          projectId: PROJECT_ID,
          chatId: 'chat-a',
          userMessageId: 'message-a',
        };

        it(
          'restores no checkout when the device is unpaired while the current files are read',
          async () => {
            const row = await createWorktree('removal/unpaired-reset');
            const checkout = checkoutOf(row);
            const tree = git(checkout, ['rev-parse', 'HEAD^{tree}']);
            const saved: ChatTabsFile = {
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
            };
            let paired = true;
            const guard = pairedWhile(() => paired);
            spies.push(
              jest
                .spyOn(chatTabsReader, 'readChatTabsFile')
                .mockResolvedValue(saved),
              jest
                .spyOn(gitTreeSnapshot, 'captureWorkingTreeSha')
                .mockImplementation(() => {
                  paired = false;
                  return Promise.resolve(tree);
                }),
              jest
                .spyOn(checkoutWrites, 'routeCoreSnapshotRestore')
                .mockImplementation(() => {
                  effects.push('restore checkout');
                  return Promise.reject(new Error('stop after the restore'));
                }),
            );
            const reset = { ...target, worktreeId: row.uuid };
            const assertCanRemove = remoteBridgeRemovalCheck(event.sender);

            await expect(
              resetChatToPoint({
                ...reset,
                ...(assertCanRemove && { assertCanRemove }),
              }),
            ).rejects.toMatchObject(LOST);
            expect(paired).toBe(false);
            expect(effects).not.toContain('restore checkout');

            guard.mockRestore();
            await expect(resetChatToPoint(reset)).rejects.toThrow(
              'stop after the restore',
            );
            expect(effects).toContain('restore checkout');
          },
          TEST_TIMEOUT_MS,
        );

        it('sends core-daemon no reset when the device is unpaired while the app connects', async () => {
          let paired = true;
          pairedWhile(() => paired);
          const instruction = jest.fn(() => Promise.resolve({ tab: {} }));
          const options = {
            route: () => 'daemon' as const,
            session: (): Promise<never> => {
              paired = false;
              return Promise.resolve({ instruction } as never);
            },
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

      describe('a delete core-daemon runs', () => {
        const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
        const caller = (): CanopyCallerDescriptor => USER;

        async function connectDaemon(): Promise<
          jest.Mock<Promise<unknown>, [operation: string]>
        > {
          const instruction = jest.fn<Promise<unknown>, [operation: string]>(
            () => Promise.resolve({ response: { ok: true } }),
          );
          const client = {
            instruction,
            signal: new AbortController().signal,
            manifest: {
              has: (kind: string): boolean => kind === 'operations',
            },
          };
          const canonicalDataRoot = await realpath(getDataDir());
          spies.push(
            jest
              .spyOn(daemonHealth.getElectronDaemonHealth(), 'isLatched')
              .mockReturnValue(false),
            jest
              .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
              .mockResolvedValue({
                authorityId: 'local-desktop',
                canonicalDataRoot,
              }),
            jest
              .spyOn(daemonAccess, 'getElectronDaemonConnections')
              .mockReturnValue({
                get: () => Promise.resolve({ client, signal: client.signal }),
              } as never),
            jest
              .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
              .mockResolvedValue(undefined),
            jest
              .spyOn(githubPoller, 'startPolling')
              .mockImplementation(() => undefined),
            jest
              .spyOn(automationsService, 'getAutomationsService')
              .mockReturnValue({
                setCloudScheduleRemote: () => undefined,
                setCloudScheduleHost: () => undefined,
                configure: () => undefined,
              } as never),
          );
          const { registerWorkspaceItemHandlers } =
            await import('../../ipc/workspace-items');
          const { registerLocalMemoryHandlers } =
            await import('../../ipc/local-memory');
          const { registerPersonalOrganizationUpgradeHandlers } =
            await import('../../ipc/personal-organization-upgrade');
          const { registerGitHubHandlers } = await import('../../ipc/github');
          registerWorkspaceItemHandlers({
            dispatcher: {
              query: () => Promise.resolve({ revision: 3 }),
              instruction,
            } as never,
            resolveCaller: caller,
          });
          registerLocalMemoryHandlers();
          registerPersonalOrganizationUpgradeHandlers();
          registerGitHubHandlers(() => null, {
            dispatcher: runtime,
            resolveCaller: caller,
          });
          return instruction;
        }

        it.each([
          [
            IPC_CHANNELS.githubSplitPrDiscard,
            'core.pullRequest.splitWorkflow.discard',
            { projectId: PROJECT_ID, worktreeId: 'task' },
          ],
          [
            IPC_CHANNELS.personalOrganizationUpgradeConvert,
            'core.workspace.personalUpgrade.convert',
            {
              operationId: ORGANIZATION,
              organizationId: ORGANIZATION,
              workspaceIds: [PROJECT_ID],
            },
          ],
          [
            IPC_CHANNELS.workspaceNotesDelete,
            'core.workspace.item.delete',
            { projectId: PROJECT_ID, noteId: 'plan' },
          ],
          [
            IPC_CHANNELS.workspacePromptsDelete,
            'core.workspace.item.delete',
            { projectId: PROJECT_ID, promptId: 'review' },
          ],
          [
            IPC_CHANNELS.workspaceAttachmentsDelete,
            'core.workspace.item.delete',
            {
              projectId: PROJECT_ID,
              worktreeId: 'task',
              filename: 'shot.png',
            },
          ],
          [
            IPC_CHANNELS.localMemoryDeleteItem,
            'core.memory.item.delete',
            { scope: 'user', fileKey: 'a.md', itemId: 'a', revision: '1' },
          ],
          [
            IPC_CHANNELS.localMemoryDeleteFile,
            'core.memory.document.delete',
            { scope: 'user', fileKey: 'a.md', revision: '1' },
          ],
        ])(
          '%s sends nothing when the device is unpaired before the request',
          async (channel, operation, request) => {
            const instruction = await connectDaemon();
            const guard = pairedOnArrivalOnly();

            expect(await refusalOf(invoke(channel, request))).toMatchObject(
              REVOKED,
            );
            expect(instruction).not.toHaveBeenCalled();

            guard.mockRestore();
            pairedWhile(() => true);
            await invoke(channel, request).catch(() => undefined);
            expect(instruction.mock.calls.map(([sent]) => sent)).toEqual([
              operation,
            ]);
          },
          TEST_TIMEOUT_MS,
        );

        it(
          'automations:delete sends nothing when the device is unpaired before the request',
          async () => {
            const instruction = await connectDaemon();
            const store = jest.requireMock<typeof AutomationDaemon>(
              '../daemon-automation-store-route',
            );
            spies.push(
              jest
                .spyOn(store, 'serveAutomationManage')
                .mockImplementation(() => undefined),
            );
            const { registerAutomationsHandlers } =
              await import('../../ipc/automations');
            registerAutomationsHandlers({
              getMainWindow: () => null,
              getAppAdvisorWindow: () => null,
              openAppAdvisorWindow: () =>
                Promise.reject(new Error('No window in this golden.')),
              ensureAppAdvisorWindow: () =>
                Promise.reject(new Error('No window in this golden.')),
              sendAppAdvisorWindowCommand: () => undefined,
            });
            const remove = (): Promise<unknown> =>
              invoke(IPC_CHANNELS.automationsDelete, { id: 'automation-a' });
            const guard = pairedOnArrivalOnly();

            expect(await remove()).toEqual({
              ok: false,
              error: 'The paired session no longer authorizes this change.',
            });
            expect(instruction).not.toHaveBeenCalled();

            guard.mockRestore();
            pairedWhile(() => true);
            await remove();
            expect(instruction.mock.calls.map(([sent]) => sent)).toEqual([
              'core.automation.manage.delete',
            ]);
          },
          TEST_TIMEOUT_MS,
        );
      });
    });
  });

  it(
    'the next start retires the browser profile of a worktree without a row',
    async () => {
      const row = await createWorktree('browser/a');
      const start = async (): Promise<BrowserProfileService> => {
        const service = new BrowserProfileService(
          process.env.CANOPY_DATA_DIR ?? '',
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
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
        });
        return task?.lifecycle;
      };
      await (await start()).resolve(PROJECT_ID, row.uuid);
      expect(await lifecycle()).toBe('active');
      await writeJson(getWorkspaceWorktreesFilePath(PROJECT_ID), {
        version: 2,
        worktrees: [],
      });
      expect(await lifecycle()).toBe('retired');
    },
    TEST_TIMEOUT_MS,
  );

  describe('archive and delete from the app or the wire run no teardown (D-4(a))', () => {
    it(
      "the app's archive and core.worktree.delete each drain live state, then remove the checkout and keep an archive",
      async () => {
        const archived = await createWorktree('removal/app-archive');
        const deleted = await createWorktree('removal/wire-delete');
        const storage = jest.requireMock<typeof ArchiveStorage>(
          '../daemon-archive-storage-route',
        );
        const publish = storage.publishArchiveInDaemon;
        const commits = jest
          .spyOn(storage, 'publishArchiveInDaemon')
          .mockImplementationOnce(async (request) => {
            await publish(request);
            throw new Error('Lost reply after archive publication');
          });
        spies.push(commits);

        await invoke(IPC_CHANNELS.worktreeArchive, {
          projectId: PROJECT_ID,
          worktreeId: archived.uuid,
          expectedCreatedAt: archived.createdAt,
          lockAfterArchive: true,
        });
        const archiveEffects = [...effects];
        effects.length = 0;
        await deleteOnTheWire(deleted);
        const deleteEffects = [...effects];
        expect(
          commits.mock.calls.map(([request]) => request.operation),
        ).toEqual(['core.worktree.archive', 'core.worktree.delete']);

        expect({ archive: archiveEffects, delete: deleteEffects }).toEqual({
          archive: ['drain live state'],
          delete: ['drain live state'],
        });
        expect(await exists(checkoutOf(archived))).toBe(false);
        expect(await exists(checkoutOf(deleted))).toBe(false);
        expect((await archivedIds()).sort()).toEqual(
          [archived.uuid, deleted.uuid].sort(),
        );
      },
      TEST_TIMEOUT_MS,
    );

    const appRemoval =
      (lockAfterArchive: boolean) =>
      (row: WorktreeData): Promise<unknown> =>
        invoke(IPC_CHANNELS.worktreeArchive, {
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          expectedCreatedAt: row.createdAt,
          lockAfterArchive,
        });
    const wireArchive = async (row: WorktreeData): Promise<unknown> =>
      archiveOnTheWire(row, await readForWire(row));
    const removals: [string, (row: WorktreeData) => Promise<unknown>][] = [
      ["the app's archive", appRemoval(true)],
      ["the app's Delete", appRemoval(false)],
      ['core.worktree.archive', wireArchive],
      ['core.worktree.delete', deleteOnTheWire],
    ];

    it.each(removals)(
      '%s, refused at admission, drains and removes nothing',
      async (_, remove) => {
        const row = await createWorktree('removal/refused-at-admission');

        expect(
          await rejectionOf(withSplitClaim(row, () => remove(row))),
        ).toContain('reserved by an active project split');
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it.each(removals)(
      '%s is refused while another listed worktree uses its checkout, keeping both and the files',
      async (_, remove) => {
        const row = await createWorktree('removal/shared-removal');
        const { other, work } = await shareCheckout(row);
        const rows = await readWorkspaceWorktrees(PROJECT_ID);

        const answer = await sharedRefusalOf(remove(row));
        expect({
          answer,
          work: await contentsOf(work),
          rows: (await rowIds()).sort(),
          effects: [...effects],
          archived: await archivedIds(),
        }).toEqual({
          answer: 'refused',
          work: 'other work\n',
          rows: [row.uuid, other.uuid].sort(),
          effects: [],
          archived: [],
        });
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual(rows);
        await expectUntouched(row);
        await expectUntouched(other);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'the check before a removal refuses a shared checkout and leaves the others to the background service',
      async () => {
        const checked = jest
          .spyOn(removalAdmission, 'checkWorktreeRemovalAdmissionInDaemon')
          .mockResolvedValue({ status: 'admitted' });
        spies.push(checked);
        const separate = await createWorktree('removal/shared-separate');
        const row = await createWorktree('removal/shared-check');
        await shareCheckout(row);
        const check = async (
          worktreeIds: string[],
        ): Promise<Record<string, unknown>> =>
          recordOf(
            await invoke(IPC_CHANNELS.worktreeCheckRemovalAdmission, {
              workspaceId: PROJECT_ID,
              worktreeIds,
              expectedKind: 'single-repo',
            }),
          );

        const refused = await check([separate.uuid, row.uuid]);
        expect(refused).toMatchObject({
          status: 'refused',
          worktreeId: row.uuid,
          reason: 'checkout-shared',
        });
        expect(String(refused.message)).toContain('uses the same folder');
        expect(checked).not.toHaveBeenCalled();
        expect(await check([separate.uuid])).toEqual({ status: 'admitted' });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a worktree whose shared checkout is already gone still leaves the list, and the other stays',
      async () => {
        const row = await createWorktree('removal/shared-gone');
        const { other, work } = await shareCheckout(row);
        await rm(path.dirname(work), { recursive: true });
        git(repo, ['worktree', 'prune']);

        await deleteOnTheWire(row);
        expect(await rowIds()).toEqual([other.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive that already moved its checkout aside still finishes when another listed worktree has its name',
      async () => {
        const row = await createWorktree('removal/shared-resumed');
        const other = await createWorktree('removal/shared-resumed-owner');
        const checkout = checkoutOf(row);
        const aside = path.join(
          path.dirname(checkout),
          `.${path.basename(checkout)}.archive-quarantine`,
        );
        failCheckoutRemovalOnce();
        await rejectionOf(appRemoval(true)(row));
        await relistWorktree(other.uuid, { displayName: row.displayName });
        expect(checkoutOf(other)).toBe(checkout);
        expect(await exists(checkout)).toBe(false);
        expect(await exists(aside)).toBe(true);

        await appRemoval(true)(row);
        expect(await rowIds()).toEqual([other.uuid]);
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "a legacy storage key that is another worktree's checkout name does not refuse a removal",
      async () => {
        const row = await createWorktree('removal/legacy-key');
        const other = await createWorktree('removal/legacy-key-name');
        const data = getWorktreeDataDir(PROJECT_ID, row.uuid);
        await mkdir(data, { recursive: true });
        await relistWorktree(row.uuid, { storageKey: other.displayName });
        const legacyData = getWorktreeDataDir(PROJECT_ID, row.uuid);
        expect(path.basename(legacyData)).toBe(other.displayName);
        await rename(data, legacyData);
        const checkout = checkoutOf(row);

        await appRemoval(true)(row);
        expect(await exists(checkout)).toBe(false);
        expect(await rowIds()).toEqual([other.uuid]);
        await expectUntouched(other);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['core.worktree.archive', wireArchive, 'archived'],
      ['core.worktree.delete', deleteOnTheWire, 'deleted'],
    ] as const)(
      '%s refuses a list written before the commit log, before any effect',
      async (_, remove, verb) => {
        const row = await createWorktree('removal/unlogged-list');
        const refused = `This worktree's revision can't be verified yet, so it wasn't ${verb}.`;
        const list = getWorkspaceWorktreesFilePath(PROJECT_ID);
        await writeFile(list, `${await readFile(list, 'utf8')}\n`);
        expect(await rejectionOf(remove(row))).toContain(refused);
        await closeW5Store?.();
        const log = path.join(root, 'data', 'w5', 'commit-log.sqlite');
        for (const suffix of ['', '-wal', '-shm'])
          await rm(`${log}${suffix}`, { force: true });
        closeW5Store = await installRoutedW5GoldenStore();
        expect(await rejectionOf(remove(row))).toContain(refused);

        expect(effects).toEqual([]);
        expect(await exists(checkoutOf(row))).toBe(true);
        expect(await rowIds()).toContain(row.uuid);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('a start of the app with a worktree folder that is missing or cannot be read', () => {
    const chats = installServiceChats();
    interface Work {
      row: WorktreeData;
      checkout: string;
      away: string;
      ignored: string;
      before: unknown;
    }
    const savedOf = async (id: string): Promise<unknown> => ({
      ...recordOf(await appStateOf(id, PROJECT_ID)),
      chats: (
        await chats().repository.getState(
          { projectId: PROJECT_ID, worktreeId: id },
          { chatIds: ['chat-kept'] },
        )
      ).tabsFile.tabs.map((tab) => ({ id: tab.id, messages: tab.messages })),
      summary: await readWorktreeSummary(PROJECT_ID, id),
    });

    async function worktreeWithWork(name: string): Promise<Work> {
      const row = await createWorktree(name);
      const checkout = checkoutOf(row);
      const ignored = path.join(checkout, '.env');
      await writeFile(path.join(checkout, '.gitignore'), '.env\n');
      await writeFile(ignored, 'only copy');
      await chats().repository.transact(
        { projectId: PROJECT_ID, worktreeId: row.uuid },
        [{ type: 'tab.created', tab: chat('chat-kept') }],
        { source: 'renderer-command', mutationId: `seed-${row.uuid}` },
      );
      await writeWorktreeSummarySnapshot(PROJECT_ID, row.uuid, {
        title: 'Kept summary',
        description: 'What the worktree does',
        highlights: ['One'],
        generatedAt: row.createdAt,
        turnCountAtGeneration: 1,
        lastFullRefreshAt: row.createdAt,
        lastFullRefreshTurnCount: 1,
      });
      const before = await savedOf(row.uuid);
      expect(JSON.stringify(before)).toContain('said in chat-kept');
      expect(before).toMatchObject({ summary: { title: 'Kept summary' } });
      return {
        row,
        checkout,
        ignored,
        before,
        away: path.join(root, `away-${path.basename(checkout)}`),
      };
    }

    async function start(): Promise<void> {
      await reconcileGitPendingWorktrees();
      await settleDetachedWork();
    }

    async function expectKept(...works: Work[]): Promise<void> {
      expect((await rowIds()).sort()).toEqual(
        works.map(({ row }) => row.uuid).sort(),
      );
      expect(await archivedIds()).toEqual([]);
      for (const { row, before } of works)
        expect(await savedOf(row.uuid)).toEqual(before);
    }

    it(
      'keeps the worktree while its folder is missing, and it works when the folder is back',
      async () => {
        const work = await worktreeWithWork('start/missing');
        const rows = await readWorkspaceWorktrees(PROJECT_ID);
        await rename(work.checkout, work.away);
        await start();
        await expectKept(work);
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual(rows);
        await rename(work.away, work.checkout);
        await start();
        await expectKept(work);
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual(rows);
        expect(await contentsOf(work.ignored)).toBe('only copy');
        expect(git(work.checkout, ['status', '--porcelain'])).toContain(
          '.gitignore',
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps each worktree while the folder of all checkouts is away or closed, at three starts',
      async () => {
        const works = [
          await worktreeWithWork('start/disk-1'),
          await worktreeWithWork('start/disk-2'),
        ];
        const rows = await readWorkspaceWorktrees(PROJECT_ID);
        const checkouts = path.dirname(works[0].checkout);
        const away = path.join(root, 'checkouts-away');
        await rename(checkouts, away);
        for (let count = 0; count < 3; count += 1) await start();
        await expectKept(...works);
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual(rows);
        await rename(away, checkouts);
        await fs.chmod(checkouts, 0o000);
        await start().finally(() => fs.chmod(checkouts, 0o755));
        await expectKept(...works);
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual(rows);
        for (const { ignored } of works)
          expect(await contentsOf(ignored)).toBe('only copy');
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['Archive', {}],
      ['Delete', { deleteWithoutRetentionIfMissing: true }],
    ])(
      '%s by a person takes a worktree without its folder out of the list',
      async (_, request) => {
        const work = await worktreeWithWork('start/person');
        await rm(work.checkout, { recursive: true });
        expect(await exists(work.checkout)).toBe(false);
        expect(await rowIds()).toEqual([work.row.uuid]);
        await invoke(IPC_CHANNELS.worktreeArchive, {
          projectId: PROJECT_ID,
          worktreeId: work.row.uuid,
          expectedCreatedAt: work.row.createdAt,
          ...request,
        });
        await settleDetachedWork();
        expect(await rowIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it.each<[string, (work: Work) => Promise<void>]>([
      [
        'its folder is missing',
        ({ checkout, away }): Promise<void> => rename(checkout, away),
      ],
      [
        'Git does not list its folder',
        async ({ checkout, away }): Promise<void> => {
          await rename(checkout, away);
          git(repo, ['worktree', 'prune']);
          await rename(away, checkout);
        },
      ],
    ])(
      'an unfinished worktree of an older version keeps its files, its entry and its chat when %s',
      async (_, take) => {
        const work = await worktreeWithWork('start/older');
        await updateWorkspaceWorktrees(PROJECT_ID, (rows) =>
          rows.map((row): WorktreeData => ({
            ...row,
            setupPhase: 'git-pending',
            creation: undefined,
          })),
        );
        const [{ setupPhase, ...entry }] =
          await readWorkspaceWorktrees(PROJECT_ID);
        expect({ setupPhase, creation: entry.creation }).toEqual({
          setupPhase: 'git-pending',
        });
        await take(work);
        for (let count = 0; count < 2; count += 1) {
          await start();
          await expectKept(work);
          const [row] = await readWorkspaceWorktrees(PROJECT_ID);
          expect(row.healthIssue).toMatchObject({ status: 'broken' });
          expect(row).toEqual({
            ...entry,
            splitRecoveryRequired: true,
            healthIssue: row.healthIssue,
          });
        }
        const folder = (await exists(work.away)) ? work.away : work.checkout;
        expect(await contentsOf(path.join(folder, '.env'))).toBe('only copy');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an unfinished creation without its folder keeps its row and asks for a review',
      async () => {
        const work = await worktreeWithWork('start/creation');
        await rename(work.checkout, work.away);
        await updateWorkspaceWorktrees(PROJECT_ID, (rows) =>
          rows.map((row): WorktreeData => ({
            ...row,
            setupPhase: 'git-pending',
            creation: {
              operationId: 'create-1',
              state: 'pending',
              phase: 'reserved',
              checkouts: [
                { repositoryPath: repo, checkoutPath: work.checkout },
              ],
            },
          })),
        );
        const [reserved] = await readWorkspaceWorktrees(PROJECT_ID);
        expect(reserved.creation).toMatchObject({ state: 'pending' });
        await start();
        await expectKept(work);
        const [row] = await readWorkspaceWorktrees(PROJECT_ID);
        expect(row.healthIssue).toMatchObject({ status: 'broken' });
        expect(row).toEqual({
          ...reserved,
          creation: { ...reserved.creation, state: 'recovery-required' },
          healthIssue: row.healthIssue,
        });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a failed split without its folder keeps its row',
      async () => {
        const work = await worktreeWithWork('start/recovery');
        await rename(work.checkout, work.away);
        await updateWorkspaceWorktrees(PROJECT_ID, (rows) =>
          rows.map((row): WorktreeData => ({
            ...row,
            splitRecoveryRequired: true,
          })),
        );
        await start();
        await expectKept(work);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('a Git registration that has no worktree in the list and no folder', () => {
    installServiceChats();
    const listed = (): string[] =>
      git(repo, ['worktree', 'list', '--porcelain'])
        .split('\n')
        .filter((line) => line.startsWith('worktree '))
        .slice(1)
        .map((line) => path.basename(line))
        .sort();

    async function abandon(
      name: string,
      { folderName = name, branch = true } = {},
    ): Promise<string> {
      const folder = getWorktreeDir(PROJECT_ID, folderName);
      await mkdir(path.dirname(folder), { recursive: true });
      git(repo, [
        'worktree',
        'add',
        ...(branch ? ['-b', `work/${name}`] : ['--detach']),
        folder,
        'main',
      ]);
      const listedFolder = await realpath(folder);
      await rm(folder, { recursive: true });
      return listedFolder;
    }

    const ask = (name: string): Promise<string> =>
      invoke(IPC_CHANNELS.worktreeCreate, {
        projectId: PROJECT_ID,
        existingBranch: `work/${name}`,
      }).then(async () => {
        await settleDetachedWork();
        return 'made';
      }, String);
    const inUse: unknown = expect.stringContaining(
      'Another worktree has this branch checked out',
    );

    async function settingsText(folder: string): Promise<string> {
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
      const { issues } = await read({
        workspaceId: PROJECT_ID,
        claudeCompatRequired: false,
        bindOrganizationHooks: false,
      });
      return issues
        .filter(({ recovery }) => recovery?.checkoutPath === folder)
        .map(({ title, message }) => `${title}. ${message}`)
        .join();
    }

    it(
      'stays at three starts, with and without a branch',
      async () => {
        await abandon('one');
        await abandon('two', { branch: false });
        for (let start = 0; start < 3; start += 1) {
          await reconcileGitPendingWorktrees();
          await settleDetachedWork();
          expect(listed()).toEqual(['one', 'two']);
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'stays when a person asks for its branch, and the request is refused',
      async () => {
        await abandon('one');
        await abandon('two');
        expect(await ask('one')).toEqual(inUse);
        expect(await rowIds()).toEqual([]);
        expect(listed()).toEqual(['one', 'two']);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'stays when a workflow asks for its branch, and the refusal names the folder',
      async () => {
        const folder = await abandon('one');
        const error = await workflowErrorFor(PROJECT_ID, 'work/one');
        expect(error).toContain(
          `Branch "work/one" is already checked out at ${folder}`,
        );
        expect(await rowIds()).toEqual([]);
        expect(listed()).toEqual(['one']);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'project settings name its branch and its folder and give no command, with and without the folder',
      async () => {
        const folder = await abandon('one');
        const text = await settingsText(folder);
        await mkdir(folder);
        expect(await settingsText(folder)).toBe(text);
        expect(text).toContain(`work/one: ${folder}.`);
        expect(text).toContain('If its folder is missing, put the folder back');
        expect(text).toContain("remove the entry from Git's worktree list");
        expect(text).not.toMatch(/git -C|worktree remove/);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'stays while the folder of all worktrees is away, at a start and when a person asks for its branch',
      async () => {
        const folder = await abandon('one');
        await rm(path.dirname(folder), { recursive: true });
        await reconcileGitPendingWorktrees();
        expect(listed()).toEqual(['one']);
        expect(await ask('one')).toEqual(inUse);
        expect(listed()).toEqual(['one']);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['a branch of its own', { branchName: 'work/restored' }],
      ['the branch with the name of the worktree', {}],
    ])(
      'stays when an archive is restored that had its branch, and the restore takes a name with a suffix (%s)',
      async (_, requested: { branchName?: string }) => {
        await invoke(IPC_CHANNELS.worktreeCreate, {
          projectId: PROJECT_ID,
          ...requested,
        });
        await settleDetachedWork();
        const [row] = await readWorkspaceWorktrees(PROJECT_ID);
        const branch = row.branchName;
        await invoke(IPC_CHANNELS.worktreeArchive, {
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          expectedCreatedAt: row.createdAt,
        });
        const [archive] = await listArchivedContainerManifests(PROJECT_ID);
        const folder = getWorktreeDir(PROJECT_ID, 'one');
        expect(archive.branchName).toBe(requested.branchName);
        git(repo, ['worktree', 'add', '-B', branch, folder, 'main']);
        await rm(folder, { recursive: true });
        const { warnings } = await restoreArchivedContainer(
          PROJECT_ID,
          archive.id,
        );
        await settleDetachedWork();
        const [restored] = await readWorkspaceWorktrees(PROJECT_ID);
        expect(git(checkoutOf(restored), ['branch', '--show-current'])).toBe(
          `${branch}-2`,
        );
        expect(warnings.join()).toContain(
          `Local branch "${branch}" could not be reused because it is already checked out in another Git worktree;`,
        );
        expect(listed()).toContain('one');
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('an app archive that opts into teardown runs it inside the archive, after admission', () => {
    function archiveWithTeardown(
      row: WorktreeData,
      request: Record<string, unknown> = {},
    ): Promise<unknown> {
      return invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        lockAfterArchive: true,
        typedRefusal: true,
        runTeardown: true,
        ...request,
      });
    }

    it(
      'runs the teardown once, then drains live state and keeps an archive',
      async () => {
        const row = await createWorktree('removal/teardown-archive');

        expect(await archiveWithTeardown(row)).toMatchObject({
          success: true,
        });
        expect(effects).toEqual([
          'cancel setup',
          'run teardown',
          'drain live state',
        ]);
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "the app's Delete (an unlocked archive) runs the teardown once before it drains",
      async () => {
        const row = await createWorktree('removal/teardown-delete');

        expect(
          await archiveWithTeardown(row, { lockAfterArchive: false }),
        ).toMatchObject({ success: true });
        expect(effects).toEqual([
          'cancel setup',
          'run teardown',
          'drain live state',
        ]);
        expect(await exists(checkoutOf(row))).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a failed teardown rejects with nothing removed and no recovery owed, and a retry archives',
      async () => {
        const row = await createWorktree('removal/teardown-failed');
        failing.add('teardown');

        expect(await rejectionOf(archiveWithTeardown(row))).toContain(
          'Archive teardown failed: teardown exploded',
        );
        expect(effects).toEqual(['cancel setup', 'run teardown']);
        await expectUntouched(row);
        expect(await archivedIds()).toEqual([]);

        failing.clear();
        effects.length = 0;
        expect(await archiveWithTeardown(row)).toMatchObject({
          success: true,
        });
        expect(effects).toEqual([
          'cancel setup',
          'run teardown',
          'drain live state',
        ]);
        expect(await exists(checkoutOf(row))).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive refused by a split claim runs no teardown',
      async () => {
        const row = await createWorktree('removal/teardown-split');

        expect(
          await rejectionOf(
            withSplitClaim(row, () => archiveWithTeardown(row)),
          ),
        ).toContain('reserved by an active project split');
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive refused because the branch changed since confirmation runs no teardown',
      async () => {
        const row = await createWorktree('removal/teardown-confirmed');
        git(checkoutOf(row), ['branch', '-m', 'removal/teardown-moved']);

        expect(
          await refusalOf(
            archiveWithTeardown(row, {
              expectedBranchName: 'removal/teardown-confirmed',
            }),
          ),
        ).toMatchObject({ code: 'external.worktree_branch_changed' });
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive of another incarnation runs no teardown and removes nothing',
      async () => {
        const row = await createWorktree('removal/teardown-incarnation');

        expect(
          await archiveWithTeardown(row, {
            expectedCreatedAt: '2000-01-01T00:00:00.000Z',
          }),
        ).toMatchObject({
          success: false,
          refusal: { reason: 'not-found' },
        });
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a malformed opt-in is refused before any effect',
      async () => {
        const row = await createWorktree('removal/teardown-malformed');

        expect(
          await rejectionOf(archiveWithTeardown(row, { runTeardown: 'yes' })),
        ).toContain('Invalid runTeardown');
        expect(effects).toEqual([]);
        await expectUntouched(row);
      },
      TEST_TIMEOUT_MS,
    );

    const MEMBERS = 'members-archive';

    async function createMembersWorktree(): Promise<WorktreeData> {
      await mkdir(path.join(root, 'api'));
      await mkdir(path.join(root, 'web'));
      const api = createRepository(path.join(root, 'api'));
      const web = createRepository(path.join(root, 'web'));
      const teardown = { teardown: 'echo down' };
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: MEMBERS,
            name: 'Members',
            type: 'multi-repo',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      });
      await writeJson(getWorkspaceConfigPath(MEMBERS), {
        version: 1,
        type: 'multi-repo',
        repos: [
          { id: 'api', name: 'api', repoPath: api, scripts: teardown },
          { id: 'web', name: 'web', repoPath: web, scripts: teardown },
        ],
        scripts: {
          'before-teardown': 'echo before',
          'after-teardown': 'echo after',
        },
      });
      const created = recordOf(
        await invoke(IPC_CHANNELS.workspaceCreateWorktree, {
          workspaceId: MEMBERS,
          branchName: 'topic',
        }),
      );
      await settleDetachedWork();
      const worktreeId = String(created.id);
      const row = (await readWorkspaceWorktrees(MEMBERS)).find(
        (entry) => entry.uuid === worktreeId,
      );
      if (!row) throw new Error(`No persisted row for ${worktreeId}`);
      effects.length = 0;
      return row;
    }

    function archiveMembers(row: WorktreeData): Promise<unknown> {
      return invoke(IPC_CHANNELS.workspaceArchiveWorktree, {
        workspaceId: MEMBERS,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        lockAfterArchive: true,
        typedRefusal: true,
        runTeardown: true,
      });
    }

    it(
      'a paired device unpaired before its archive runs is refused before any effect',
      async () => {
        const row = await createWorktree('removal/unpaired-gone');
        Object.assign(event.sender, { id: 7 });
        spies.push(
          {
            mockRestore: (): void => {
              Reflect.deleteProperty(event.sender, 'id');
            },
          },
          jest
            .spyOn(bridgeWindow, 'listGoneRemoteBridgeIds')
            .mockReturnValue([7]),
        );

        expect(await refusalOf(archiveWithTeardown(row))).toMatchObject(
          REVOKED,
        );
        expect(effects).toEqual([]);
        await expectUntouched(row);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a paired device unpaired before the teardown is refused and nothing is removed',
      async () => {
        const row = await createWorktree('removal/unpaired-admission');
        let paired = true;
        pairedWhile(() => paired);
        const prepare = browserLifecycle.prepareTaskBrowserRetirement;
        spies.push(
          jest
            .spyOn(browserLifecycle, 'prepareTaskBrowserRetirement')
            .mockImplementation((...args) => {
              paired = false;
              return prepare(...args);
            }),
        );

        expect(await refusalOf(archiveWithTeardown(row))).toMatchObject(
          REVOKED,
        );
        expect(paired).toBe(false);
        expect(effects).toEqual([]);
        await expectUntouched(row);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['teardown script', 'run teardown', ['cancel setup', 'run teardown']],
      [
        'live state teardown',
        'drain live state',
        ['cancel setup', 'run teardown', 'drain live state'],
      ],
    ])(
      'a paired device unpaired during the %s is refused before the first write, and this computer can still archive',
      async (_name, lostAt, seen) => {
        const row = await createWorktree('removal/unpaired-teardown');
        const guard = pairedWhile(() => !effects.includes(lostAt));

        expect(await refusalOf(archiveWithTeardown(row))).toMatchObject(
          REVOKED,
        );
        expect(effects).toEqual(seen);
        await expectUntouched(row);
        expect(await archivedIds()).toEqual([]);

        guard.mockRestore();
        effects.length = 0;
        expect(await archiveWithTeardown(row)).toMatchObject({ success: true });
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an archive finishes when the paired device is unpaired after the first write',
      async () => {
        const row = await createWorktree('removal/unpaired-late');
        let paired = true;
        pairedWhile(() => paired);
        const real = jest.requireMock<typeof ArchiveIoRunner>(
          '../../archive/desktop-archive-io-runner',
        ).runArchiveIoRequest;
        setArchivedContainerGitIoExecutorForTests((request, signal) => {
          if (request.type === 'prepare-teardown') paired = false;
          return real(request, signal);
        });

        expect(await archiveWithTeardown(row)).toMatchObject({ success: true });
        expect(paired).toBe(false);
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a multi-repo archive is refused when the paired device is unpaired before the first write',
      async () => {
        const row = await createMembersWorktree();
        pairedWhile(() => !effects.includes('drain live state'));

        expect(await refusalOf(archiveMembers(row))).toMatchObject(REVOKED);
        expect(effects).toContain('drain live state');
        expect(await exists(getWorktreeDir(MEMBERS, row.uuid))).toBe(true);
        expect(
          (await readWorkspaceWorktrees(MEMBERS)).map((entry) => entry.uuid),
        ).toEqual([row.uuid]);
        expect(await listArchivedContainerManifests(MEMBERS)).toEqual([]);
        expect(await readWorkspaceDestructiveRecoveries(MEMBERS)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "the multi-repo channel runs each member's teardown between the root scripts, then archives",
      async () => {
        const row = await createMembersWorktree();
        const worktreeId = row.uuid;

        expect(await archiveMembers(row)).toMatchObject({ success: true });
        expect(effects.slice(0, 2)).toEqual([
          'cancel setup',
          'run before-teardown',
        ]);
        expect(effects.slice(2, 4).sort()).toEqual([
          'run teardown api',
          'run teardown web',
        ]);
        expect(effects.slice(4)).toEqual([
          'run after-teardown',
          'drain live state',
        ]);
        expect(await exists(getWorktreeDir(MEMBERS, worktreeId))).toBe(false);
        expect(
          (await listArchivedContainerManifests(MEMBERS)).map(
            (manifest) => manifest.originalWorktree?.uuid ?? manifest.id,
          ),
        ).toEqual([worktreeId]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  const auditDayFile = (): string =>
    getAgentObservabilityAuditDayFilePath('2026-01-01');

  async function seedObservability(
    workspaceId: string,
    rows: readonly WorktreeData[],
  ): Promise<void> {
    await mkdir(path.dirname(auditDayFile()), { recursive: true });
    await writeFile(
      auditDayFile(),
      rows
        .map(
          (row) =>
            `${JSON.stringify({
              id: `audit-${row.uuid}`,
              eventType: 'worktree_chat',
              startedAt: '2026-01-01T00:00:00.000Z',
              projectId: workspaceId,
              worktreeId: row.uuid,
            })}\n`,
        )
        .join(''),
    );
  }

  async function observabilityKept(row: WorktreeData): Promise<boolean> {
    return ((await contentsOf(auditDayFile())) ?? '').includes(row.uuid);
  }

  const VOLATILE =
    /(\\?")(operationId|createdAt|displayName|confirmation|revision|referenceId|occurredAt)\1:(?:\1[^"\\]*\1|\d+)/g;

  function installRemovalBroadcastTrace(): {
    reset(): void;
    snapshot(expected?: readonly string[]): Promise<string[]>;
  } {
    const channels: string[] = [];
    const events = new EventEmitter();
    const archived = IPC_CHANNELS.archivedContainersChanged;
    const count = (list: readonly string[]): number =>
      list.filter((channel) => channel === archived).length;

    beforeEach(() => {
      channels.length = 0;
      spies.push(
        jest
          .spyOn(windowSend, 'sendToAllWindows')
          .mockImplementation((channel) => {
            channels.push(channel);
            if (channel === archived) events.emit(archived);
          }),
      );
    });

    return {
      reset(): void {
        channels.length = 0;
      },
      async snapshot(expected: readonly string[] = []): Promise<string[]> {
        const signal = AbortSignal.timeout(5_000);
        try {
          while (count(channels) < count(expected))
            await once(events, archived, { signal });
        } catch (error) {
          if (
            !signal.aborted ||
            !isRecord(error) ||
            error.name !== 'AbortError' ||
            error.cause !== signal.reason
          )
            throw error;
          return [...channels];
        }

        const publication = channels.indexOf(archived);
        if (publication < 0) return [...channels];
        const afterPublication = channels.slice(publication + 1);
        const diskUsageChanges = afterPublication.filter(
          (channel) => channel === archived,
        );
        return [
          ...channels.slice(0, publication + 1),
          ...diskUsageChanges,
          ...afterPublication.filter((channel) => channel !== archived),
        ];
      },
    };
  }

  describe('CAN-4737 D1a: a single-repo removal keeps its trace when its orchestration moves into core', () => {
    interface RemovalTrace {
      journal: string[];
      effects: string[];
      broadcasts: string[];
      answer: unknown;
      left: {
        checkout: boolean;
        row: boolean;
        archived: boolean;
        branch: boolean;
        journal: boolean;
        observability: boolean;
      };
    }
    const journal: string[] = [];
    const broadcasts = installRemovalBroadcastTrace();

    beforeEach(() => {
      journal.length = 0;
      const positions = new Map<string, number>();
      const write = destructiveJournalTransport.write.bind(
        destructiveJournalTransport,
      );
      spies.push(
        jest
          .spyOn(destructiveJournalTransport, 'write')
          .mockImplementation((params) => {
            if (params.change.kind === 'put') {
              const record = JSON.parse(params.change.bytes) as {
                operationId: string;
                operation: string;
                steps: { phase: string; state: string }[];
              };
              for (const step of record.steps) {
                const phase = step.phase.startsWith('child:')
                  ? 'child'
                  : step.phase;
                const key = `${record.operationId} ${step.phase}`;
                const entry = `${record.operation} ${phase} ${step.state}`;
                const at = positions.get(key);
                if (at === undefined) {
                  positions.set(key, journal.length);
                  journal.push(entry);
                } else journal[at] = entry;
              }
            }
            return write(params);
          }),
      );
    });

    function branchExists(name: string): boolean {
      try {
        git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
        return true;
      } catch {
        return false;
      }
    }

    function stable(value: unknown, row: WorktreeData): unknown {
      return JSON.parse(
        JSON.stringify(value)
          .split(row.uuid)
          .join('<worktree>')
          .split(root)
          .join('<root>')
          .replace(
            VOLATILE,
            (_match, quote: string, key: string) =>
              `${quote}${key}${quote}:${quote}<${key}>${quote}`,
          ),
      ) as unknown;
    }

    async function traceOf(
      name: string,
      row: WorktreeData,
      branch: string,
      removal: () => Promise<unknown>,
    ): Promise<RemovalTrace> {
      const answer = await removal().then(
        (value: unknown) => ({ resolved: value }),
        (error: unknown) => ({
          rejected: error instanceof Error ? error.message : String(error),
        }),
      );
      await settleDetachedWork();
      return {
        journal: [...journal],
        effects: [...effects],
        broadcasts: await broadcasts.snapshot(TRACES[name]?.broadcasts),
        answer: stable(answer, row),
        left: {
          checkout: await exists(checkoutOf(row)),
          row: (await rowIds()).includes(row.uuid),
          archived: (await archivedIds()).includes(row.uuid),
          branch: branchExists(branch),
          journal: (await journalOf(row)) !== null,
          observability: await observabilityKept(row),
        },
      };
    }

    function archiveFromApp(
      row: WorktreeData,
      request: Record<string, unknown> = {},
    ): Promise<unknown> {
      return invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        lockAfterArchive: true,
        typedRefusal: true,
        ...request,
      });
    }

    const TRACES: Record<string, RemovalTrace> = {
      'an app archive with its teardown': {
        journal: [
          'worktree-archive teardown-script done',
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['cancel setup', 'run teardown', 'drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [],
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: false,
          journal: true,
          observability: true,
        },
      },
      "the app's Delete": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [],
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: true,
          journal: true,
          observability: true,
        },
      },
      "the app's Delete with its branch": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [],
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: false,
          journal: true,
          observability: true,
        },
      },
      "the wire's archive": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
          'workspace:worktrees-updated',
        ],
        answer: {
          resolved: {
            worktreeId: '<worktree>',
            workspaceId: 'removal',
            name: 'trace/wire-archive',
            state: 'archived',
            baseBranch: null,
            branch: 'trace/wire-archive',
            createdAt: '<createdAt>',
            uuid: '<worktree>',
            displayName: '<displayName>',
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: false,
          journal: true,
          observability: true,
        },
      },
      "the wire's keyed delete": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
          'workspace:worktrees-updated',
        ],
        answer: {
          resolved: {
            operationId: '<operationId>',
            kind: 'core.worktree.delete',
            status: 'completed',
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: false,
          journal: true,
          observability: true,
        },
      },
      'Auto Delete with a tolerated failing teardown': {
        journal: [
          'worktree-archive teardown-script done',
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['cancel setup', 'run teardown', 'drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        answer: {
          resolved: {
            status: 'success',
            warnings: ['Auto Delete teardown failed: teardown exploded'],
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: true,
          journal: true,
          observability: true,
        },
      },
      'Auto Delete with a failing teardown it does not tolerate': {
        journal: ['worktree-archive teardown-script pending'],
        effects: ['cancel setup', 'run teardown'],
        broadcasts: [],
        answer: {
          resolved: {
            status: 'attention',
            recovery: {
              version: 1,
              code: 'external.worktree_recovery_required',
              intent: 'delete',
              subject: {
                workspaceId: 'removal',
                worktreeId: '<worktree>',
                createdAt: '<createdAt>',
              },
              evidence: {
                kind: 'journal',
                operation: 'worktree-archive',
                operationId: '<operationId>',
                attribution: 'subject',
              },
              stoppingPoint: {
                phase: 'teardown-script',
                state: 'pending',
              },
              check: 'unknown',
              retained: {
                checkout: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                stagedCopy: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                gitSnapshot: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                committedArchive: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                chats: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
              },
              actions: {
                retry: {
                  eligible: false,
                  reason: 'unavailable',
                },
                finishArchive: {
                  eligible: false,
                  reason: 'unavailable',
                },
                discard: {
                  eligible: false,
                  reason: 'unavailable',
                },
                keepWorktree: {
                  eligible: false,
                  reason: 'future-capability',
                },
              },
              destination: {
                kind: 'recovery',
              },
            },
            fresh: true,
          },
        },
        left: {
          checkout: true,
          row: true,
          archived: false,
          branch: true,
          journal: false,
          observability: true,
        },
      },
      'an app archive whose teardown fails': {
        journal: ['worktree-archive teardown-script pending'],
        effects: ['cancel setup', 'run teardown'],
        broadcasts: [],
        answer: {
          rejected:
            '{"v":1,"appError":{"code":"app.unexpected","referenceId":"<referenceId>","copy":{"title":"Something went wrong.","description":"Reload to get back to a working state."},"occurredAt":"<occurredAt>","detail":{"name":"AutoArchiveTeardownFailedError","message":"Archive teardown failed: teardown exploded"},"source":"ipc:worktree:archive","recordedBy":"main","kind":"defect"},"legacy":"AutoArchiveTeardownFailedError: Archive teardown failed: teardown exploded"}',
        },
        left: {
          checkout: true,
          row: true,
          archived: false,
          branch: true,
          journal: false,
          observability: true,
        },
      },
      'an app archive whose live drain fails': {
        journal: ['worktree-archive live-state-teardown pending'],
        effects: [],
        broadcasts: [],
        answer: {
          resolved: {
            success: false,
            warnings: [],
            refusal: {
              reason: 'recovery-required',
              message:
                'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.',
              discard: {
                version: 1,
                workspaceId: 'removal',
                worktreeId: '<worktree>',
                createdAt: '<createdAt>',
                status: 'refused',
                causes: [],
                sources: [
                  {
                    repoId: '__single_repo__',
                    path: '<root>/repos/app',
                    state: 'available',
                  },
                ],
                targets: [],
                alsoDeleted: [],
                preserved: ['source-working-files', 'branches'],
                mayRemain: [],
                refusal: {
                  reason: 'retry-available',
                  retry: 'remove-worktree',
                },
                confirmation: '<confirmation>',
              },
              recovery: {
                version: 1,
                code: 'external.worktree_recovery_retryable',
                intent: 'archive',
                subject: {
                  workspaceId: 'removal',
                  worktreeId: '<worktree>',
                  createdAt: '<createdAt>',
                },
                evidence: {
                  kind: 'journal',
                  operation: 'worktree-archive',
                  operationId: '<operationId>',
                  attribution: 'subject',
                },
                stoppingPoint: {
                  phase: 'live-state-teardown',
                  state: 'pending',
                },
                check: 'unknown',
                retained: {
                  checkout: {
                    presence: 'present',
                    verification: 'verified',
                  },
                  stagedCopy: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                  gitSnapshot: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                  committedArchive: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                  chats: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                },
                actions: {
                  retry: {
                    eligible: true,
                  },
                  finishArchive: {
                    eligible: false,
                    reason: 'not-admitted',
                  },
                  discard: {
                    eligible: false,
                    reason: 'not-admitted',
                  },
                  keepWorktree: {
                    eligible: true,
                  },
                  setAside: {
                    eligible: true,
                  },
                },
                destination: {
                  kind: 'recovery',
                },
                diagnosis: {
                  operationId: '<operationId>',
                  revision: '<revision>',
                  copies: 1,
                  slot: 'same-operation',
                  rawState: 'recovery-required',
                  verdict: 'keep-worktree',
                  check: 'pre-quarantine-listed-live',
                },
              },
            },
          },
        },
        left: {
          checkout: true,
          row: true,
          archived: false,
          branch: true,
          journal: true,
          observability: true,
        },
      },
      'an app archive confirmed for a branch that changed': {
        journal: [],
        effects: [],
        broadcasts: [],
        answer: {
          rejected:
            '{"v":1,"appError":{"code":"external.worktree_branch_changed","referenceId":"<referenceId>","copy":{"title":"Couldn\'t remove this worktree.","description":"Its branch changed after you confirmed. Check the branch, then confirm again."},"occurredAt":"<occurredAt>","detail":{"name":"WorktreeBranchChangedError","message":"Cannot safely archive the worktree because its branch changed after deletion was confirmed for \\"trace/elsewhere\\".","status":409},"source":"ipc:worktree:archive","recordedBy":"main","kind":"external","recovery":"start_over"},"legacy":"WorktreeBranchChangedError: Cannot safely archive the worktree because its branch changed after deletion was confirmed for \\"trace/elsewhere\\"."}',
        },
        left: {
          checkout: true,
          row: true,
          archived: false,
          branch: true,
          journal: false,
          observability: true,
        },
      },
      'an app archive whose checkout removal fails once': {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal pending',
        ],
        effects: ['drain live state'],
        broadcasts: [],
        answer: {
          resolved: {
            success: false,
            warnings: [],
            refusal: {
              reason: 'recovery-required',
              message:
                'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.',
              discard: {
                version: 1,
                workspaceId: 'removal',
                worktreeId: '<worktree>',
                createdAt: '<createdAt>',
                status: 'refused',
                causes: [],
                sources: [
                  {
                    repoId: '__single_repo__',
                    path: '<root>/repos/app',
                    state: 'available',
                  },
                ],
                targets: [],
                alsoDeleted: [],
                preserved: ['source-working-files', 'branches'],
                mayRemain: [],
                refusal: {
                  reason: 'retry-available',
                  retry: 'remove-worktree',
                },
                confirmation: '<confirmation>',
              },
              recovery: {
                version: 1,
                code: 'external.worktree_recovery_retryable',
                intent: 'archive',
                subject: {
                  workspaceId: 'removal',
                  worktreeId: '<worktree>',
                  createdAt: '<createdAt>',
                },
                evidence: {
                  kind: 'journal',
                  operation: 'worktree-archive',
                  operationId: '<operationId>',
                  attribution: 'subject',
                },
                stoppingPoint: {
                  phase: 'git-worktree-removal',
                  state: 'pending',
                },
                check: 'unknown',
                retained: {
                  checkout: {
                    presence: 'absent',
                    verification: 'unknown',
                  },
                  stagedCopy: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                  gitSnapshot: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                  committedArchive: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                  chats: {
                    presence: 'unknown',
                    verification: 'unknown',
                  },
                },
                actions: {
                  retry: {
                    eligible: true,
                  },
                  finishArchive: {
                    eligible: false,
                    reason: 'not-admitted',
                  },
                  discard: {
                    eligible: false,
                    reason: 'not-admitted',
                  },
                  keepWorktree: {
                    eligible: false,
                    reason: 'future-capability',
                  },
                  setAside: {
                    eligible: true,
                  },
                },
                destination: {
                  kind: 'recovery',
                },
                diagnosis: {
                  operationId: '<operationId>',
                  revision: '<revision>',
                  copies: 1,
                  slot: 'same-operation',
                  rawState: 'recovery-required',
                  verdict: 'retry',
                  check: 'existing-retry-admission',
                },
              },
            },
          },
        },
        left: {
          checkout: false,
          row: true,
          archived: false,
          branch: true,
          journal: true,
          observability: true,
        },
      },
      'an internal rollback that keeps no archive': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: false,
          branch: false,
          journal: true,
          observability: false,
        },
      },
      'an import rollback that deletes its branch': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: false,
          branch: false,
          journal: true,
          observability: false,
        },
      },
      "the wire's keyed delete of a checkout already gone": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive file-quarantine done',
          'worktree-archive provider-capture done',
          'worktree-archive retained-git-cleanup done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
          'workspace:worktrees-updated',
        ],
        answer: {
          resolved: {
            operationId: '<operationId>',
            kind: 'core.worktree.delete',
            status: 'completed',
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: true,
          journal: true,
          observability: true,
        },
      },
      'an app archive of a checkout the Git snapshot refuses': {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture failed',
          'worktree-archive file-quarantine done',
          'worktree-archive provider-capture done',
          'worktree-archive retained-git-cleanup done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [
              'Recovered remaining files without Git history or staging. Branches were preserved.',
            ],
          },
        },
        left: {
          checkout: false,
          row: false,
          archived: true,
          branch: true,
          journal: true,
          observability: true,
        },
      },
      'Auto Delete of a worktree touched since its eligibility': {
        journal: [],
        effects: [],
        broadcasts: [],
        answer: {
          rejected: 'Auto Delete eligibility changed before deletion',
        },
        left: {
          checkout: true,
          row: true,
          archived: false,
          branch: true,
          journal: false,
          observability: true,
        },
      },
      'a retained archive whose branch changes during it': {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
        ],
        effects: [],
        broadcasts: [],
        answer: {
          rejected:
            'Cannot safely archive the worktree because its branch changed after deletion was confirmed for "trace/renamed-retained".',
        },
        left: {
          checkout: true,
          row: true,
          archived: false,
          branch: true,
          journal: true,
          observability: true,
        },
      },
      'an archive without a container whose branch changes during it': {
        journal: ['worktree-delete live-state-teardown done'],
        effects: [],
        broadcasts: [],
        answer: {
          rejected:
            'Cannot safely archive the worktree because its branch changed after deletion was confirmed for "trace/renamed-unretained".',
        },
        left: {
          checkout: true,
          row: true,
          archived: false,
          branch: true,
          journal: true,
          observability: true,
        },
      },
    };

    interface TraceCase {
      name: string;
      branch: string;
      removal: (row: WorktreeData) => Promise<unknown>;
      arrange?: (row: WorktreeData) => Promise<void> | void;
    }
    function renameDuringDrain(row: WorktreeData): {
      observabilityMode: 'live-service';
      liveServices: { cleanupLiveState: () => Promise<void> };
    } {
      return {
        observabilityMode: 'live-service',
        liveServices: {
          cleanupLiveState: (): Promise<void> => {
            git(checkoutOf(row), ['checkout', '-q', '-b', 'trace/renamed']);
            return Promise.resolve();
          },
        },
      };
    }
    async function archiveDirectly(
      row: WorktreeData,
      options: {
        expectedBranchName?: string;
        retainAsArchivedContainer?: boolean;
        observabilityMode?: 'live-service';
        liveServices?: { cleanupLiveState: () => Promise<void> };
      },
    ): Promise<unknown> {
      const { archiveSingleRepoWorktree } = await import('../worktree-service');
      return archiveSingleRepoWorktree({
        ...options,
        workspaceId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
      });
    }
    async function archiveInternally(
      row: WorktreeData,
      options: {
        archiveTrigger: 'internal-rollback' | 'import';
        deleteBranch?: boolean;
      },
    ): Promise<unknown> {
      const { archiveSingleRepoWorktree } = await import('../worktree-service');
      return archiveSingleRepoWorktree({
        ...options,
        workspaceId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        retainAsArchivedContainer: false,
      });
    }
    const failTeardown = (): void => {
      failing.add('teardown');
    };
    const cases: TraceCase[] = [
      {
        name: 'an app archive with its teardown',
        branch: 'trace/archive-teardown',
        removal: (row) => archiveFromApp(row, { runTeardown: true }),
      },
      {
        name: "the app's Delete",
        branch: 'trace/delete',
        removal: (row) =>
          archiveFromApp(row, { lockAfterArchive: false, deleteBranch: false }),
      },
      {
        name: "the app's Delete with its branch",
        branch: 'trace/delete-branch',
        removal: (row) =>
          archiveFromApp(row, { lockAfterArchive: false, deleteBranch: true }),
      },
      {
        name: "the wire's archive",
        branch: 'trace/wire-archive',
        removal: async (row) => archiveOnTheWire(row, await readForWire(row)),
      },
      {
        name: "the wire's keyed delete",
        branch: 'trace/wire-delete',
        removal: deleteOnTheWire,
      },
      {
        name: 'Auto Delete with a tolerated failing teardown',
        branch: 'trace/auto-force',
        removal: (row) => autoDelete(row, 'force'),
        arrange: failTeardown,
      },
      {
        name: 'Auto Delete with a failing teardown it does not tolerate',
        branch: 'trace/auto-error',
        removal: (row) => autoDelete(row, 'error'),
        arrange: failTeardown,
      },
      {
        name: 'an app archive whose teardown fails',
        branch: 'trace/teardown-failed',
        removal: (row) => archiveFromApp(row, { runTeardown: true }),
        arrange: failTeardown,
      },
      {
        name: 'an app archive whose live drain fails',
        branch: 'trace/drain-failed',
        removal: (row) => archiveFromApp(row),
        arrange: () => {
          const drained = new Error('drain exploded');
          jest
            .spyOn(liveCleanup, 'cleanupLiveWorktreeState')
            .mockRejectedValueOnce(drained);
          jest
            .spyOn(liveCleanup.electronLiveResourcePort, 'drainWorktree')
            .mockRejectedValueOnce(drained);
        },
      },
      {
        name: 'an app archive confirmed for a branch that changed',
        branch: 'trace/branch-changed',
        removal: (row) =>
          archiveFromApp(row, { expectedBranchName: 'trace/elsewhere' }),
      },
      {
        name: 'an app archive whose checkout removal fails once',
        branch: 'trace/checkout-failed',
        removal: (row) => archiveFromApp(row),
        arrange: failCheckoutRemovalOnce,
      },
      {
        name: 'an internal rollback that keeps no archive',
        branch: 'trace/rollback',
        removal: (row) =>
          archiveInternally(row, { archiveTrigger: 'internal-rollback' }),
      },
      {
        name: 'an import rollback that deletes its branch',
        branch: 'trace/import-rollback',
        removal: (row) =>
          archiveInternally(row, {
            archiveTrigger: 'import',
            deleteBranch: true,
          }),
      },
      {
        name: "the wire's keyed delete of a checkout already gone",
        branch: 'trace/checkout-gone',
        removal: deleteOnTheWire,
        arrange: async (row) => {
          await rm(checkoutOf(row), { recursive: true, force: true });
          git(repo, ['worktree', 'prune']);
        },
      },
      {
        name: 'an app archive of a checkout the Git snapshot refuses',
        branch: 'trace/files-only',
        removal: (row) => archiveFromApp(row),
        arrange: async (row) => {
          await writeFile(path.join(checkoutOf(row), 'pending.txt'), 'new\n');
          git(checkoutOf(row), ['add', '-N', 'pending.txt']);
        },
      },
      {
        name: 'Auto Delete of a worktree touched since its eligibility',
        branch: 'trace/touched',
        removal: async (row) => {
          await recordWorktreeActivity({
            source: 'activity_watermark',
            workspaceId: PROJECT_ID,
            worktreeId: row.uuid,
            touchedAt: new Date(
              Date.parse(row.lastTouchedAt ?? row.createdAt) + 60_000,
            ).toISOString(),
          });
          return autoDelete(row, 'error', () => Promise.resolve({}));
        },
      },
      {
        name: 'a retained archive whose branch changes during it',
        branch: 'trace/renamed-retained',
        removal: (row) =>
          archiveDirectly(row, {
            expectedBranchName: 'trace/renamed-retained',
            retainAsArchivedContainer: true,
            ...renameDuringDrain(row),
          }),
      },
      {
        name: 'an archive without a container whose branch changes during it',
        branch: 'trace/renamed-unretained',
        removal: (row) =>
          archiveDirectly(row, {
            expectedBranchName: 'trace/renamed-unretained',
            retainAsArchivedContainer: false,
            ...renameDuringDrain(row),
          }),
      },
    ];

    it.each(cases)(
      '$name',
      async ({ name, branch, removal, arrange }) => {
        const row = await createWorktree(branch);
        await seedObservability(PROJECT_ID, [row]);
        await arrange?.(row);
        effects.length = 0;
        journal.length = 0;
        broadcasts.reset();

        expect(await traceOf(name, row, branch, () => removal(row))).toEqual(
          TRACES[name],
        );
      },
      TEST_TIMEOUT_MS,
    );
    it(
      "runs the teardown under its journal's execution id and records it on the step",
      async () => {
        const { electronTeardownPort } =
          await import('../auto-archive-teardown');
        const runTeardown =
          electronTeardownPort.runTeardown.bind(electronTeardownPort);
        const requested: unknown[] = [];
        spies.push(
          jest
            .spyOn(electronTeardownPort, 'runTeardown')
            .mockImplementation((request) => {
              requested.push(request.executionId);
              return runTeardown(request);
            }),
        );
        const row = await createWorktree('trace/execution-id');

        await archiveFromApp(row, { runTeardown: true });
        await settleDetachedWork();

        const record = (await journalOf(row)) as {
          operationId: string;
          steps: { phase: string; executionId?: string }[];
        } | null;
        const executionId = `${record?.operationId}:teardown-script`;
        expect(
          record?.steps.find(({ phase }) => phase === 'teardown-script'),
        ).toMatchObject({ executionId });
        expect(requested).toEqual([executionId]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  const FOLDER_MISSING: unknown = expect.stringContaining('files were missing');
  const PLAN_WORDS = '# Plan\n\nThe first step.\n';
  const ATTACHED = Buffer.from([0, 255, 10, 13, 65, 128]);
  const KEPT_CONTENT = {
    chats: [
      {
        id: 'chat-kept',
        title: 'Kept chat',
        messages: [{ id: 'message-kept', role: 'user', words: ['Kept words'] }],
      },
    ],
    plans: [{ id: 'plan-kept', content: PLAN_WORDS }],
    attachments: { 'attached.txt': ATTACHED.toString('base64') },
  };
  async function fillThenRemoveFolder(
    projectId: string,
    row: WorktreeData,
    dir: string,
  ): Promise<void> {
    const { createTrackedPlan } = await import('../plan-persistence');
    await writeJson(getWorkspaceChatTabsFilePath(projectId, row.uuid), {
      version: 1,
      tabs: [
        {
          id: 'chat-kept',
          title: 'Kept chat',
          createdAt: row.createdAt,
          messages: [
            {
              id: 'message-kept',
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: 'Kept words' }],
            },
          ],
        },
      ],
      activeTabId: 'chat-kept',
    });
    await createTrackedPlan({
      projectId,
      worktreeId: row.uuid,
      id: 'plan-kept',
      source: 'claude',
      content: PLAN_WORDS,
    });
    const attachments = getWorktreeAttachmentsDir(projectId, row.uuid);
    await mkdir(attachments, { recursive: true });
    await writeFile(path.join(attachments, 'attached.txt'), ATTACHED);
    await rm(dir, { recursive: true, force: true });
  }
  async function removeWithoutFolder(
    projectId: string,
    row: WorktreeData,
    dir: string,
    request: Record<string, unknown>,
    state?: Partial<WorktreeData>,
    again = false,
  ): Promise<unknown> {
    if (!again) await fillThenRemoveFolder(projectId, row, dir);
    if (state)
      await updateWorkspaceWorktrees(projectId, (rows) =>
        rows.map((entry) =>
          entry.uuid === row.uuid ? { ...entry, ...state } : entry,
        ),
      );
    const single = projectId === PROJECT_ID;
    const answer = await invoke(
      single
        ? IPC_CHANNELS.worktreeArchive
        : IPC_CHANNELS.workspaceArchiveWorktree,
      {
        ...(single
          ? { projectId, repoPath: repo }
          : { workspaceId: projectId }),
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        expectedBranchName: row.branchName,
        deleteBranch: true,
        typedRefusal: true,
        ...request,
      },
    );
    await settleDetachedWork();
    const [archive, ...others] =
      await listArchivedContainerManifests(projectId);
    const held = archive
      ? await contentOf(
          (await readArchivedContainerChats(projectId, archive.id, KEPT_CHAT))
            .tabs,
          (await readArchivedContainerTrackedPlans(projectId, archive.id))
            ?.plans ?? [],
          getArchivedContainerAttachmentsDir(projectId, archive.id),
        )
      : null;
    return {
      answer,
      listed: (await readWorkspaceWorktrees(projectId)).length,
      others: others.length,
      locked: archive?.lockedAt !== undefined,
      held,
    };
  }
  const KEPT_CHAT = { chatIds: ['chat-kept'], fullTranscript: true };
  async function contentOf(
    chats: Awaited<ReturnType<typeof readArchivedContainerChats>>['tabs'],
    plans: readonly { readonly id: string; readonly content: string }[],
    attachments: string,
  ): Promise<typeof KEPT_CONTENT> {
    const file = path.join(attachments, 'attached.txt');
    expect(await fs.readdir(attachments, { recursive: true })).toEqual([
      'attached.txt',
    ]);
    return {
      chats: chats.map(({ id, title, messages }) => ({
        id,
        title,
        messages: messages.map((message) => ({
          id: message.id,
          role: message.role,
          words: message.blocks.map((block) =>
            block.type === 'text' ? block.text : block.type,
          ),
        })),
      })),
      plans: plans.map(({ id, content }) => ({ id, content })),
      attachments: { 'attached.txt': await readFile(file, 'base64') },
    };
  }
  async function contentOfWorktree(
    projectId: string,
  ): Promise<typeof KEPT_CONTENT> {
    const { listTrackedPlans } = await import('../plan-persistence');
    const [{ uuid: worktreeId }] = await readWorkspaceWorktrees(projectId);
    const { tabsFile } = await serviceChats.repository.getState(
      { projectId, worktreeId },
      KEPT_CHAT,
    );
    return contentOf(
      tabsFile.tabs,
      await listTrackedPlans(projectId, worktreeId),
      getWorktreeAttachmentsDir(projectId, worktreeId),
    );
  }
  async function deleteWhileDiskIsAway(
    projectId: string,
    row: WorktreeData,
    dir: string,
    repositories: readonly string[],
  ): Promise<void> {
    const open = path.join(dir, 'open-work.txt');
    await writeFile(open, 'open work');
    const away = path.join(root, 'disk-away');
    await fs.cp(dir, away, { recursive: true, verbatimSymlinks: true });
    const before = (await fs.readdir(away, { recursive: true })).sort();
    expect(
      await removeWithoutFolder(projectId, row, dir, DELETE),
    ).toMatchObject(KEPT_WITHOUT_FOLDER);
    for (const repository of repositories)
      expect(git(repository, ['branch', '--list', row.branchName])).toContain(
        row.branchName,
      );
    await rename(away, dir);
    const [archive] = await listArchivedContainerManifests(projectId);
    expect((await fs.readdir(dir, { recursive: true })).sort()).toEqual(before);
    expect(await readFile(open, 'utf8')).toBe('open work');
    await restoreArchivedContainer(projectId, archive.id);
    await settleDetachedWork();
    expect(await readWorkspaceWorktrees(projectId)).toHaveLength(1);
    expect(await contentOfWorktree(projectId)).toEqual(KEPT_CONTENT);
    expect(await readFile(open, 'utf8')).toBe('open work');
  }
  async function setRecordAside(projectId: string): Promise<void> {
    const [entry] = (
      await listWorktreeRecovery(
        { workspaceId: projectId },
        describeWorktreeDiscard,
      )
    ).entries;
    if (!entry?.diagnosis) throw new Error('Expected a record to set aside');
    const { operationId, revision } = entry.diagnosis;
    expect(
      await setAsideWorktreeRecovery({
        workspaceId: projectId,
        operationId,
        revision,
      }),
    ).toMatchObject({ status: 'set-aside' });
  }
  async function filesOf(folder: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const entry of await fs.readdir(folder, {
      recursive: true,
      withFileTypes: true,
    })) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isFile())
        files[path.relative(folder, file)] = await readFile(file, 'base64');
    }
    return files;
  }
  const WHAT_TO_DO: unknown = expect.stringContaining(
    'needs manual recovery. Preserve',
  );
  async function deleteWhileFolderComesBack(
    projectId: string,
    row: WorktreeData,
    dir: string,
    checkouts: readonly { folder: string; repository: string }[],
  ): Promise<void> {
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
      await writeFile(path.join(place, 'untracked.txt'), work['untracked.txt']);
    }
    const state = (): unknown =>
      checkouts.map(({ folder, repository }) => ({
        head: git(path.join(dir, folder), ['rev-parse', 'HEAD']),
        status: git(path.join(dir, folder), ['status', '--porcelain']),
        branch: git(repository, ['rev-parse', `refs/heads/${row.branchName}`]),
      }));
    const commits = checkouts.map(({ folder }) =>
      git(path.join(dir, folder), ['rev-parse', 'HEAD']),
    );
    const before = { files: await filesOf(dir), state: state() };
    const away = path.join(root, 'folder-away');
    await fs.cp(dir, away, { recursive: true, verbatimSymlinks: true });

    const containers = await import('../archived-containers');
    const copy = containers.beginArchivedContainerCapture;
    const comesBack = jest
      .spyOn(containers, 'beginArchivedContainerCapture')
      .mockImplementationOnce(async (...args) => {
        const copied = await copy(...args);
        await rename(away, dir);
        return copied;
      });
    spies.push(comesBack);
    const expectRefusedWithoutLoss = async (
      answer: Promise<unknown>,
    ): Promise<void> => {
      expect(await answer).toMatchObject({
        answer: {
          success: false,
          refusal: {
            reason: 'recovery-required',
            message: WHAT_TO_DO,
            recovery: {
              actions: {
                discard: { eligible: false },
                retry: { eligible: false },
                setAside: { eligible: true },
              },
            },
          },
        },
        listed: 1,
        held: null,
      });
      expect({ files: await filesOf(dir), state: state() }).toEqual(before);
      expect(await contentOfWorktree(projectId)).toEqual(KEPT_CONTENT);
      expect(await listArchivedContainerManifests(projectId)).toEqual([]);
    };
    await expectRefusedWithoutLoss(
      removeWithoutFolder(projectId, row, dir, DELETE),
    );
    expect(comesBack).toHaveBeenCalledTimes(1);
    comesBack.mockRestore();
    await expectRefusedWithoutLoss(
      removeWithoutFolder(projectId, row, dir, DELETE, undefined, true),
    );

    await setRecordAside(projectId);
    expect(
      await removeWithoutFolder(projectId, row, dir, DELETE, undefined, true),
    ).toMatchObject({
      answer: { success: true },
      listed: 0,
      others: 0,
      held: KEPT_CONTENT,
    });
    expect(await exists(dir)).toBe(false);
    for (const { repository } of checkouts)
      expect(git(repository, ['branch', '--list', row.branchName])).toBe('');
    const [archive] = await listArchivedContainerManifests(projectId);
    expect(archive?.version).toBe(2);
    await restoreArchivedContainer(projectId, archive.id);
    await settleDetachedWork();
    const [restored] = await readWorkspaceWorktrees(projectId);
    const back = getWorktreeDir(projectId, restored.uuid);
    for (const [index, { folder, repository }] of checkouts.entries()) {
      for (const [name, text] of Object.entries(work))
        expect(await readFile(path.join(back, folder, name), 'utf8')).toBe(
          text,
        );
      expect([
        git(path.join(back, folder), ['rev-parse', 'HEAD']),
        git(repository, ['rev-parse', `refs/heads/${row.branchName}`]),
      ]).toEqual([commits[index], commits[index]]);
    }
    expect(await contentOfWorktree(projectId)).toEqual(KEPT_CONTENT);
  }
  const KEPT_WITHOUT_FOLDER = {
    answer: { status: 'archived', success: true, warnings: [FOLDER_MISSING] },
    listed: 0,
    others: 0,
    held: KEPT_CONTENT,
  };
  const DELETE = { deleteWithoutRetentionIfMissing: true };

  const creating = (
    row: WorktreeData,
    state: 'pending' | 'recovery-required',
  ): Partial<WorktreeData> => ({
    setupPhase: 'git-pending',
    creation: {
      operationId: 'creation',
      state,
      phase: 'git-setup',
      checkouts: [{ repositoryPath: repo, checkoutPath: checkoutOf(row) }],
    },
  });

  const OLD_PLAN = 'plan-old';
  async function addOldChats(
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
      targets: { [OLD_PLAN]: { projectId, worktreeId } },
    });
    const files = [
      getWorktreeAttachmentsDir(CODE_REVIEW_CHAT_PROJECT_ID, review),
      getWorktreeAttachmentsDir(PLAN_EXPLORE_CHAT_PROJECT_ID, OLD_PLAN),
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
        words: await Promise.all(
          files.map((file) =>
            readFile(file, 'utf8').catch(() => 'The file is gone'),
          ),
        ),
      };
    };
  }
  async function recordRestores(
    recording: 'recorded' | 'not_durable',
  ): Promise<void> {
    const ledger = await import('../../ledger/lifecycle');
    spies.push(
      jest
        .spyOn(ledger, 'recordLedgerRestoreIntent')
        .mockResolvedValue(recording),
    );
  }
  const archiveOrder = (
    row: WorktreeData,
    request: Record<string, unknown>,
  ): Promise<unknown> =>
    invoke(IPC_CHANNELS.worktreeArchive, {
      projectId: PROJECT_ID,
      repoPath: repo,
      worktreeId: row.uuid,
      expectedCreatedAt: row.createdAt,
      ...request,
    });

  describe('the old review and plan chats of an archive', () => {
    installServiceChats();

    it.each(['a person deletes it', 'it expires'])(
      'stay with the restored worktree that has the same ID when %s',
      async (way) => {
        const row = await createWorktree('old-chats/restored');
        const oldChats = await addOldChats(PROJECT_ID, row.uuid);
        const before = await oldChats();
        expect(await archiveOrder(row, DELETE)).toMatchObject({
          success: true,
        });
        await settleDetachedWork();
        await recordRestores('not_durable');
        const { restoredWorktreeId } = await restoreArchivedContainer(
          PROJECT_ID,
          row.uuid,
        );
        await settleDetachedWork();
        const [archive] = await listArchivedContainerManifests(PROJECT_ID);
        expect([
          restoredWorktreeId,
          archive.id,
          archive.restoredTo?.id,
        ]).toEqual([row.uuid, row.uuid, row.uuid]);

        await recordRestores('recorded');
        if (way === 'it expires') {
          const { purgeExpiredArchivedContainersForWorkspace } =
            await import('../archived-container-retention');
          expect(
            await purgeExpiredArchivedContainersForWorkspace(
              PROJECT_ID,
              Date.parse(archive.expiresAt) + 1,
            ),
          ).toBe(1);
        } else {
          const { purgeArchivedContainer } =
            await import('../archived-containers');
          expect(
            await purgeArchivedContainer(PROJECT_ID, row.uuid, {
              operation: 'core.archive.container.delete',
            }),
          ).toBe(true);
        }
        await settleDetachedWork();
        expect(await listArchivedContainerManifests(PROJECT_ID)).toEqual([]);
        expect(await oldChats()).toEqual(before);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('the uncommitted work of an archive when the app starts', () => {
    installServiceChats();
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
      closeW5Store = undefined;
      process.env.CANOPY_DATA_DIR = dataDir;
      closeW5Store = await installRoutedW5GoldenStore();
    };
    const archiveWith = async (
      row: WorktreeData,
      words: string,
    ): Promise<void> => {
      await writeFile(path.join(checkoutOf(row), 'draft.txt'), words);
      expect(await archiveOrder(row, { lockAfterArchive: true })).toMatchObject(
        { success: true },
      );
      await settleDetachedWork();
    };
    const restoredWords = async (id: string): Promise<string> => {
      const { restoredWorktreeId } = await restoreArchivedContainer(
        PROJECT_ID,
        id,
      );
      await settleDetachedWork();
      if (!restoredWorktreeId) throw new Error('Expected a restored worktree');
      return readFile(
        path.join(getWorktreeDir(PROJECT_ID, restoredWorktreeId), 'draft.txt'),
        'utf8',
      );
    };
    const archiveAgainWith = async (
      id: string,
      words: string,
    ): Promise<void> => {
      const again = (await readWorkspaceWorktrees(PROJECT_ID)).find(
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
        expect(buildWorkspaceId('Removal', [])).toBe(PROJECT_ID);
        const here = getDataDir();
        const there = path.join(root, 'second-data');
        const inSecond = (file: string): string =>
          path.join(there, path.relative(here, file));
        for (const file of [
          getWorkspaceIndexFilePath(),
          getWorkspaceConfigPath(PROJECT_ID),
        ])
          cpSync(file, inSecond(file));
        if (hasArchive) {
          const other = await createWorktree('saved/second-data');
          await archiveWith(other, 'saved in the second data folder');
          const folder = getArchivedContainerDir(PROJECT_ID, other.uuid);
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
      TEST_TIMEOUT_MS,
    );

    it.each<[string, (id: string) => string]>([
      [
        'the folder of all archives',
        (): string => getArchivedContainersRootDir(PROJECT_ID),
      ],
      ['its folder', (id): string => getArchivedContainerDir(PROJECT_ID, id)],
      [
        'its record',
        (id): string => getArchivedContainerManifestPath(PROJECT_ID, id),
      ],
    ])(
      'comes back when %s was away for one start',
      async (_, placeOf) => {
        const row = await createWorktree('saved/away');
        await archiveWith(row, 'not committed');
        const place = placeOf(row.uuid);
        const away = path.join(root, 'away');
        await rename(place, away);
        await start();
        await rename(away, place);
        await start();

        expect(await restoredWords(row.uuid)).toBe('not committed');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'comes back when an older copy of its folder was there for one start',
      async () => {
        const row = await createWorktree('saved/older-copy');
        await archiveWith(row, 'first');
        const folder = getArchivedContainerDir(PROJECT_ID, row.uuid);
        const older = path.join(root, 'older');
        const newer = path.join(root, 'newer');
        cpSync(folder, older, { recursive: true });
        expect(await restoredWords(row.uuid)).toBe('first');
        expect(refs()).toEqual([]);
        await archiveAgainWith(row.uuid, 'second');

        await rename(folder, newer);
        cpSync(older, folder, { recursive: true });
        await start();
        await rm(folder, { recursive: true });
        await rename(newer, folder);

        expect(await restoredWords(row.uuid)).toBe('second');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'comes back when its earlier archive, already restored but still there, took the place of its folder for one start',
      async () => {
        const row = await createWorktree('saved/restored-before');
        await archiveWith(row, 'first');
        const [earlier] = refs();
        await recordRestores('not_durable');
        expect(await restoredWords(row.uuid)).toBe('first');
        const [kept] = await listArchivedContainerManifests(PROJECT_ID);
        expect([kept.id, kept.restoredTo?.id]).toEqual([row.uuid, row.uuid]);
        const folder = getArchivedContainerDir(PROJECT_ID, row.uuid);
        const older = path.join(root, 'older');
        const newer = path.join(root, 'newer');
        await rename(folder, older);
        await recordRestores('recorded');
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'control: a reference that its own finished archive does not need goes, and the archive takes its own along',
      async () => {
        const row = await createWorktree('saved/control');
        await archiveWith(row, 'not committed');
        const [own = ''] = refs();
        leaveBeside(own);
        expect(refs()).toHaveLength(2);

        await start();
        expect(refs()).toEqual([own]);

        const { purgeArchivedContainer } =
          await import('../archived-containers');
        await purgeArchivedContainer(PROJECT_ID, row.uuid, {
          operation: 'core.archive.container.delete',
        });
        expect(refs()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('a worktree whose folder is missing', () => {
    installServiceChats();
    it.each<
      [
        string,
        Record<string, unknown>,
        'none' | 'pending' | 'recovery-required',
      ]
    >([
      ['Delete of a worktree', DELETE, 'none'],
      ['Delete of a worktree whose setup still runs', DELETE, 'pending'],
      ['Delete of a worktree whose setup stopped', DELETE, 'recovery-required'],
      ['Archive of a worktree', { lockAfterArchive: true }, 'none'],
    ])(
      '%s without its folder keeps its chat, plan and attachment in an archive, and its branch',
      async (_, request, setup) => {
        const row = await createWorktree('removal/no-folder');
        expect(
          await removeWithoutFolder(
            PROJECT_ID,
            row,
            checkoutOf(row),
            request,
            setup === 'none' ? {} : creating(row, setup),
          ),
        ).toEqual({
          ...KEPT_WITHOUT_FOLDER,
          locked: 'lockAfterArchive' in request,
        });
        expect(git(repo, ['branch', '--list', 'removal/no-folder'])).toContain(
          'removal/no-folder',
        );
      },
      TEST_TIMEOUT_MS,
    );

    async function refusedWhileFolderAppears(
      row: WorktreeData,
      request: Record<string, unknown>,
    ): Promise<void> {
      const dir = checkoutOf(row);
      const capture = archiveRecovery.prepareArchivedContainerRecovery;
      const appears = jest
        .spyOn(archiveRecovery, 'prepareArchivedContainerRecovery')
        .mockImplementationOnce(async (args) => {
          const captured = await capture(args);
          git(repo, ['worktree', 'prune']);
          git(repo, ['worktree', 'add', dir, row.branchName]);
          await writeFile(path.join(dir, 'new.txt'), 'NEW-WORK');
          return captured;
        });
      spies.push(appears);
      const refused = await removeWithoutFolder(
        PROJECT_ID,
        row,
        dir,
        request,
        creating(row, 'pending'),
      );
      appears.mockRestore();
      await updateWorkspaceWorktrees(PROJECT_ID, (rows) =>
        rows.map((entry) => ({
          ...entry,
          setupPhase: undefined,
          creation: undefined,
        })),
      );
      expect(refused).toMatchObject({
        answer: {
          success: false,
          refusal: {
            reason: 'recovery-required',
            recovery: { actions: { setAside: { eligible: true } } },
          },
        },
        listed: 1,
        held: null,
      });
      await expectNothingRemoved(row);
      await setRecordAside(PROJECT_ID);
    }
    async function expectNothingRemoved(row: WorktreeData): Promise<void> {
      expect(
        await readFile(path.join(checkoutOf(row), 'new.txt'), 'utf8'),
      ).toBe('NEW-WORK');
      expect(await contentOfWorktree(PROJECT_ID)).toEqual(KEPT_CONTENT);
      expect(await archivedIds()).toEqual([]);
    }

    it.each<[string, Record<string, unknown>, boolean]>([
      ['Delete', DELETE, true],
      ['Archive', { lockAfterArchive: true }, true],
      ['Delete of a folder that Git cannot capture', DELETE, false],
    ])(
      '%s is refused when the folder appears in between, and works after the record is set aside',
      async (_, request, captured) => {
        const row = await createWorktree('removal/appears');
        await refusedWhileFolderAppears(row, request);
        if (!captured) git(checkoutOf(row), ['add', '-N', 'new.txt']);
        expect(
          await removeWithoutFolder(
            PROJECT_ID,
            row,
            checkoutOf(row),
            request,
            undefined,
            true,
          ),
        ).toMatchObject({ answer: { success: true }, listed: 0, others: 0 });
        expect(await listArchivedContainerManifests(PROJECT_ID)).toMatchObject([
          { version: captured ? 2 : 3 },
        ]);
        expect(await exists(checkoutOf(row))).toBe(false);
        await restoreArchivedContainer(PROJECT_ID, row.uuid);
        await settleDetachedWork();
        const [restored] = await readWorkspaceWorktrees(PROJECT_ID);
        expect(
          await readFile(path.join(checkoutOf(restored), 'new.txt'), 'utf8'),
        ).toBe('NEW-WORK');
        expect(await contentOfWorktree(PROJECT_ID)).toEqual(KEPT_CONTENT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an order is refused and touches nothing unless the copy of the stopped one says that there was no folder and is there, checked and empty',
      async () => {
        const row = await createWorktree('removal/appears');
        await refusedWhileFolderAppears(row, DELETE);
        const folder = getArchivedContainerDir(PROJECT_ID, row.uuid);
        const record = path.join(folder, 'recovery.staged.json');
        const empty = await readFile(record, 'utf8');
        const copies = path.join(folder, 'recovery-files');
        const [copy] = await fs.readdir(copies);
        const payload = path.join(copies, copy);
        const kept = path.join(payload, 'kept.txt');
        const blocked = async (content: string): Promise<void> => {
          await writeFile(record, content);
          const files = (await fs.readdir(folder, { recursive: true })).sort();
          expect([
            content,
            await removeWithoutFolder(
              PROJECT_ID,
              row,
              checkoutOf(row),
              DELETE,
              undefined,
              true,
            ),
          ]).toMatchObject([
            content,
            { answer: { success: false }, listed: 1, held: null },
          ]);
          await expectNothingRemoved(row);
          expect(await readFile(record, 'utf8')).toBe(content);
          expect(
            (await fs.readdir(folder, { recursive: true })).sort(),
          ).toEqual(files);
        };
        const changed = (from: string, to: string): string => {
          expect(empty).toContain(from);
          return empty.replace(from, to);
        };
        const captured = '"phase": "captured"';
        await blocked('not a record');
        await blocked(changed(captured, '"phase": "verified"'));
        await blocked(changed('"source": "absent"', '"source": "retained"'));
        await blocked(
          changed(
            captured,
            `${captured}, "identity": { "dev": 1, "ino": 1, "birthtimeMs": 1 }`,
          ),
        );
        const away = path.join(root, 'copy-away');
        await rename(payload, away);
        await blocked(empty);
        await rename(away, payload);
        const digest = await workspaceRootPayloadDigest({ rootPath: payload });
        await blocked(
          changed(
            String(digest),
            String(digest).replace(/^./, (first) =>
              first === '0' ? '1' : '0',
            ),
          ),
        );
        await writeFile(kept, 'KEPT');
        await blocked(empty);
        await blocked(
          changed(
            String(digest),
            String(await workspaceRootPayloadDigest({ rootPath: payload })),
          ),
        );
        expect(await readFile(kept, 'utf8')).toBe('KEPT');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'files that a failed copy left beside the empty one stay, and stop a Delete without the folder',
      async () => {
        const row = await createWorktree('removal/failed-copy');
        const dir = checkoutOf(row);
        await refusedWhileFolderAppears(row, DELETE);
        const copies = path.join(
          getArchivedContainerDir(PROJECT_ID, row.uuid),
          'recovery-files',
        );
        const [empty] = await fs.readdir(copies);
        const digestOf = archivedGit.workspaceRootPayloadDigest;
        const changes = jest
          .spyOn(archivedGit, 'workspaceRootPayloadDigest')
          .mockImplementation(async (args) =>
            path.resolve(args.rootPath) === path.resolve(dir) &&
            (await fs.readdir(copies)).length > 1
              ? 'changed while it was copied'
              : digestOf(args),
          );
        spies.push(changes);
        const copyAgain = (): Promise<unknown> =>
          archiveRecovery.prepareArchivedContainerRecovery({
            projectId: PROJECT_ID,
            worktreeId: row.uuid,
            worktree: row,
          });
        await expect(copyAgain()).rejects.toThrow('changed during recovery');
        changes.mockRestore();
        await expectNothingRemoved(row);
        const [left = ''] = (await fs.readdir(copies)).filter(
          (name) => name !== empty,
        );
        const file = path.join(copies, left, 'new.txt');
        expect(await readFile(file, 'utf8')).toBe('NEW-WORK');
        await rm(dir, { recursive: true, force: true });
        const journal = await journalOf(row);
        effects.length = 0;
        expect(
          await removeWithoutFolder(
            PROJECT_ID,
            row,
            dir,
            DELETE,
            undefined,
            true,
          ),
        ).toMatchObject({ answer: { success: false }, listed: 1, held: null });
        expect(effects).toEqual([]);
        expect(await journalOf(row)).toEqual(journal);
        await expect(copyAgain()).rejects.toThrow('Files of a stopped archive');
        expect(await readFile(file, 'utf8')).toBe('NEW-WORK');
        expect(await contentOfWorktree(PROJECT_ID)).toEqual(KEPT_CONTENT);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'Delete is refused when the folder comes back after the chats were copied and loses nothing, and after the record is set aside it archives the files and the branch, and a restore brings them back',
      async () => {
        const row = await createWorktree('removal/comes-back');
        await deleteWhileFolderComesBack(PROJECT_ID, row, checkoutOf(row), [
          { folder: '', repository: repo },
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'Delete while the disk of the checkout is away leaves its files alone when the disk is back, and the archive can be restored',
      async () => {
        const row = await createWorktree('removal/disk-away');
        await deleteWhileDiskIsAway(PROJECT_ID, row, checkoutOf(row), [repo]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'Delete without a folder loses nothing while the background service is away, and a second Delete makes the archive when it is back',
      async () => {
        const row = await createWorktree('removal/service-away');
        const storage = jest.requireMock<typeof ArchiveStorage>(
          '../daemon-archive-storage-route',
        );
        const away = jest
          .spyOn(storage, 'requireArchivePublicationDaemon')
          .mockRejectedValue(new Error('No service.'));
        spies.push(away);
        const refused = await removeWithoutFolder(
          PROJECT_ID,
          row,
          checkoutOf(row),
          DELETE,
        );
        expect(refused).toMatchObject({
          answer: {
            success: false,
            refusal: { recovery: { actions: { retry: { eligible: true } } } },
          },
          listed: 1,
          held: null,
        });
        expect(await contentOfWorktree(PROJECT_ID)).toEqual(KEPT_CONTENT);
        expect(await archivedIds()).toEqual([]);
        away.mockRestore();
        expect(
          await removeWithoutFolder(
            PROJECT_ID,
            row,
            checkoutOf(row),
            DELETE,
            undefined,
            true,
          ),
        ).toEqual({ ...KEPT_WITHOUT_FOLDER, locked: false });
        expect(git(repo, ['branch', '--list', row.branchName])).toContain(
          row.branchName,
        );
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'Delete without a folder loses nothing while an older archive with the same ID is there',
      async () => {
        const row = await createWorktree('removal/same-id');
        expect(
          await removeWithoutFolder(PROJECT_ID, row, checkoutOf(row), DELETE),
        ).toMatchObject(KEPT_WITHOUT_FOLDER);
        const older = async (): Promise<Record<string, string>> => {
          const folder = getArchivedContainerDir(PROJECT_ID, row.uuid);
          const files: Record<string, string> = {};
          for (const entry of await fs.readdir(folder, {
            recursive: true,
            withFileTypes: true,
          })) {
            const file = path.join(entry.parentPath, entry.name);
            if (entry.isFile())
              files[path.relative(folder, file)] = await readFile(
                file,
                'base64',
              );
          }
          return files;
        };
        const before = await older();
        const later = {
          ...row,
          createdAt: new Date(Date.parse(row.createdAt) + 1_000).toISOString(),
        };
        await updateWorkspaceWorktrees(PROJECT_ID, (rows) => [...rows, later], {
          restoreWorktrees: [later],
        });
        await mkdir(checkoutOf(later), { recursive: true });
        const reasons = jest.spyOn(archiveFailures, 'recordArchiveRefusal');
        spies.push(reasons);
        expect(
          await removeWithoutFolder(
            PROJECT_ID,
            later,
            checkoutOf(later),
            DELETE,
          ),
        ).toMatchObject({
          answer: { success: false, refusal: { reason: 'recovery-required' } },
        });
        expect(reasons.mock.calls.map(([error]) => String(error))).toEqual([
          expect.stringContaining('this worktree id already exists'),
        ]);
        expect(await older()).toMatchObject(before);
        expect(await rowIds()).toEqual([row.uuid]);
        expect(await contentOfWorktree(PROJECT_ID)).toEqual(KEPT_CONTENT);
        expect(await archivedIds()).toEqual([row.uuid]);
        expect(git(repo, ['branch', '--list', row.branchName])).toContain(
          row.branchName,
        );
      },
      TEST_TIMEOUT_MS,
    );
  });

  async function archiveNow(row: WorktreeData): Promise<void> {
    expect(
      await invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT_ID,
        repoPath: repo,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        lockAfterArchive: true,
      }),
    ).toMatchObject({ success: true });
    await settleDetachedWork();
    expect(await archivedIds()).toEqual([row.uuid]);
  }

  describe('an archive whose saved plans cannot all be read', () => {
    installServiceChats();
    beforeEach(() => {
      spies.push(
        jest
          .spyOn(ledgerLifecycle, 'recordLedgerRestoreIntent')
          .mockResolvedValue('recorded'),
      );
    });

    const FIRST = { id: 'plan-1-first', content: '# First\n\nOne step.\n' };
    const NEWER = { id: 'plan-2-newer', content: '# Newer\n\nA later step.\n' };
    const LAST = { id: 'plan-3-last', content: '# Last\n\nAnother step.\n' };
    const ATTACHMENT = { 'attached.txt': 'An attached text\n' };
    const noteOf = (name: string): string =>
      `Couldn't bring back the saved plans. See ${name} and any later-plans files in the attachments.`;
    const nameIn = (archiveId: string, copy = ''): string =>
      `unread-plans-${archiveId.slice(0, 8)}${copy}.json`;
    const sourceOfNewerVersion = (text: string): string =>
      text.split('"cursor"').join('"a-later-source"');

    async function worktreeWith(
      plans: readonly (typeof FIRST)[],
      attached: Record<string, string> = ATTACHMENT,
    ): Promise<WorktreeData> {
      const { createTrackedPlan } = await import('../plan-persistence');
      const row = await createWorktree('kept/worktree');
      for (const plan of plans)
        await createTrackedPlan({
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          source: plan === NEWER ? 'cursor' : 'claude',
          ...plan,
        });
      const attachments = getWorktreeAttachmentsDir(PROJECT_ID, row.uuid);
      for (const [name, text] of Object.entries(attached)) {
        await mkdir(attachments, { recursive: true });
        await writeFile(path.join(attachments, name), text);
      }
      return row;
    }
    async function archiveWithPlanFile(
      row: WorktreeData,
      change: (text: string) => string,
    ): Promise<string> {
      const file = getWorkspaceTrackedPlansFilePath(PROJECT_ID, row.uuid);
      const text = await readFile(file, 'utf8');
      const saved = change(text);
      expect(saved).not.toBe(text);
      await writeFile(file, saved);
      await archiveNow(row);
      return saved;
    }
    async function filesOf(folder: string): Promise<Record<string, string>> {
      const files: Record<string, string> = {};
      for (const name of await readdir(folder))
        files[name] = await readFile(path.join(folder, name), 'utf8');
      return files;
    }
    async function restoreNow(archiveId: string): Promise<{
      row: WorktreeData;
      plans: { id: string; content: string }[];
      attachments: Record<string, string>;
      notes: string[];
    }> {
      const { restoredWorktreeId, warnings } = await restoreArchivedContainer(
        PROJECT_ID,
        archiveId,
      );
      await settleDetachedWork();
      const row = (await readWorkspaceWorktrees(PROJECT_ID)).find(
        ({ uuid }) => uuid === restoredWorktreeId,
      );
      if (!row) throw new Error('Expected the restored worktree in the list');
      const { listTrackedPlans } = await import('../plan-persistence');
      return {
        row,
        plans: (await listTrackedPlans(PROJECT_ID, row.uuid))
          .map(({ id, content }) => ({ id, content }))
          .sort((left, right) => left.id.localeCompare(right.id)),
        attachments: await filesOf(
          getWorktreeAttachmentsDir(PROJECT_ID, row.uuid),
        ),
        notes: warnings.filter((warning) => warning.includes('plan')),
      };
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
          [nameIn(row.uuid)]: saved,
        });
        expect(restored).toMatchObject({
          plans: [],
          notes: [noteOf(nameIn(row.uuid))],
        });
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    const archiveOf = async (
      row: Pick<WorktreeData, 'uuid'>,
      projectId = PROJECT_ID,
    ): Promise<Record<string, unknown>> => ({
      record: JSON.parse(
        await readFile(
          getArchivedContainerManifestPath(projectId, row.uuid),
          'utf8',
        ),
        (key, value: unknown) => (key === 'diskUsage' ? undefined : value),
      ),
      plans: await readFile(
        getArchivedContainerTrackedPlansPath(projectId, row.uuid),
        'utf8',
      ),
      attachments: await filesOf(
        getArchivedContainerAttachmentsDir(projectId, row.uuid),
      ),
    });

    it(
      'no worktree is made and the archive stays as it is when the plan file cannot be copied, and the next restore ends well',
      async () => {
        const row = await worktreeWith([FIRST, NEWER, LAST]);
        const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
        const before = await archiveOf(row);
        const copy = fs.copyFile;
        const full = jest
          .spyOn(fs, 'copyFile')
          .mockImplementation((from, to, mode) =>
            String(to).includes('unread-plans')
              ? Promise.reject(new Error('The disk is full'))
              : copy(from, to, mode),
          );
        spies.push(full);
        await expect(
          restoreArchivedContainer(PROJECT_ID, row.uuid),
        ).rejects.toThrow('The disk is full');
        full.mockRestore();
        await settleDetachedWork();
        expect(await readWorkspaceWorktrees(PROJECT_ID)).toEqual([]);
        expect(await archiveOf(row)).toEqual(before);
        expect((await restoreNow(row.uuid)).attachments).toEqual({
          ...ATTACHMENT,
          [nameIn(row.uuid)]: saved,
        });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a restore that fails after the copy only adds the file to the archive, and the next restore ends well with one copy',
      async () => {
        const row = await worktreeWith([FIRST, NEWER, LAST]);
        const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
        const before = await archiveOf(row);
        const attachments = { ...ATTACHMENT, [nameIn(row.uuid)]: saved };
        const failing = jest
          .spyOn(planPersistence, 'installRestoredTrackedPlans')
          .mockRejectedValueOnce(new Error('A later step failed'));
        spies.push(failing);
        await expect(
          restoreArchivedContainer(PROJECT_ID, row.uuid),
        ).rejects.toThrow('A later step failed');
        failing.mockRestore();
        await settleDetachedWork();
        expect(await archiveOf(row)).toEqual({ ...before, attachments });
        const restored = await restoreNow(row.uuid);
        expect(restored.attachments).toEqual(attachments);
        expect(restored.notes).toEqual([noteOf(nameIn(row.uuid))]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a file with other bytes under the name stays, and the whole plan file gets the next free name',
      async () => {
        const row = await worktreeWith([FIRST, NEWER, LAST]);
        const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
        const half = saved.slice(0, 40);
        await writeFile(
          path.join(
            getArchivedContainerAttachmentsDir(PROJECT_ID, row.uuid),
            nameIn(row.uuid),
          ),
          half,
        );
        const restored = await restoreNow(row.uuid);
        expect(restored.attachments).toEqual({
          ...ATTACHMENT,
          [nameIn(row.uuid)]: half,
          [nameIn(row.uuid, '-2')]: saved,
        });
        expect(restored.notes).toEqual([noteOf(nameIn(row.uuid, '-2'))]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'other content of the same size, a link and a large file are not taken as the copy, and the whole plan file gets the next free name',
      async () => {
        const row = await worktreeWith([FIRST, NEWER, LAST]);
        const saved = await archiveWithPlanFile(row, sourceOfNewerVersion);
        const other = saved.replace('later', 'other');
        expect(other).toHaveLength(saved.length);
        const kept = getArchivedContainerAttachmentsDir(PROJECT_ID, row.uuid);
        const large = path.join(kept, nameIn(row.uuid, '-3'));
        await writeFile(path.join(kept, nameIn(row.uuid)), other);
        await symlink(
          getArchivedContainerTrackedPlansPath(PROJECT_ID, row.uuid),
          path.join(kept, nameIn(row.uuid, '-2')),
        );
        await writeFile(large, 'LARGE FILE');
        const { readFile: read } = fsPromises;
        const whole = jest
          .spyOn(fsPromises, 'readFile')
          .mockImplementation(async (...args: Parameters<typeof read>) => {
            if (args[0] === large)
              throw Object.assign(new RangeError('File size is over 2 GiB'), {
                code: 'ERR_FS_FILE_TOO_LARGE',
              });
            return read(...args);
          });
        spies.push(whole);
        const { restoredWorktreeId, warnings } = await restoreArchivedContainer(
          PROJECT_ID,
          row.uuid,
        );
        await settleDetachedWork();
        whole.mockRestore();
        if (!restoredWorktreeId)
          throw new Error('Expected the restored worktree');
        const restored = (copy: string): Promise<string> =>
          readFile(
            path.join(
              getWorktreeAttachmentsDir(PROJECT_ID, restoredWorktreeId),
              nameIn(row.uuid, copy),
            ),
            'utf8',
          );
        expect([
          await restored(''),
          await restored('-3'),
          await restored('-4'),
        ]).toEqual([other, 'LARGE FILE', saved]);
        expect(warnings).toContain(noteOf(nameIn(row.uuid, '-4')));
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'the plan file goes along into the next archive, and a second one gets a name of its own beside it',
      async () => {
        const row = await worktreeWith([FIRST, NEWER, LAST]);
        const first = await archiveWithPlanFile(row, sourceOfNewerVersion);
        const restored = (await restoreNow(row.uuid)).row;
        expect(restored.uuid).toBe(row.uuid);
        await planPersistence.createTrackedPlan({
          projectId: PROJECT_ID,
          worktreeId: restored.uuid,
          source: 'cursor',
          ...NEWER,
        });
        const second = await archiveWithPlanFile(
          restored,
          sourceOfNewerVersion,
        );
        expect(second).not.toBe(first);
        const again = await restoreNow(restored.uuid);
        expect(again.attachments).toEqual({
          ...ATTACHMENT,
          [nameIn(row.uuid)]: first,
          [nameIn(row.uuid, '-2')]: second,
        });
        expect(again.notes).toEqual([noteOf(nameIn(row.uuid, '-2'))]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a plan that a person saved after a stopped restore stays, and the next restore has one copy of the plan file',
      async () => {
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
        spies.push(...stopped);
        await expect(
          restoreArchivedContainer(PROJECT_ID, row.uuid),
        ).rejects.toThrow('The app stopped');
        for (const spy of stopped) spy.mockRestore();
        await settleDetachedWork();
        const [listed] = await readWorkspaceWorktrees(PROJECT_ID);
        const mine = { id: 'plan-4-mine', content: '# Mine\n\nA new step.\n' };
        await planPersistence.createTrackedPlan({
          projectId: PROJECT_ID,
          worktreeId: listed.uuid,
          source: 'claude',
          ...mine,
        });
        const restored = await restoreNow(row.uuid);
        expect(restored.row.uuid).not.toBe(listed.uuid);
        expect(restored.plans).toEqual([]);
        expect(
          await planPersistence.listTrackedPlans(PROJECT_ID, listed.uuid),
        ).toEqual([expect.objectContaining(mine)]);
        expect(restored.attachments).toEqual({
          ...ATTACHMENT,
          [nameIn(row.uuid)]: saved,
        });
        expect(restored.notes).toContain(noteOf(nameIn(row.uuid)));
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a permanent deletion takes no plan ID from a plan file that cannot all be read',
      async () => {
        const row = await worktreeWith([FIRST, NEWER, LAST]);
        await archiveWithPlanFile(row, (text) =>
          sourceOfNewerVersion(text).split(FIRST.id).join('bad/id'),
        );
        expect(
          await archivedContainers.purgeArchivedContainer(PROJECT_ID, row.uuid),
        ).toBe(true);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'every plan is back, without a file or a note, when the plan file has a field that is not known',
      async () => {
        const row = await worktreeWith([FIRST, LAST]);
        await archiveWithPlanFile(row, (text) =>
          text.replace('{', '{ "readable": [],'),
        );
        const restored = await restoreNow(row.uuid);
        expect(restored).toMatchObject({ plans: [FIRST, LAST], notes: [] });
        expect(restored.attachments).toEqual(ATTACHMENT);
      },
      TEST_TIMEOUT_MS,
    );

    it.each<[string, (typeof FIRST)[]]>([
      ['every plan can be read', [FIRST, NEWER, LAST]],
      ['the worktree has no plan', []],
    ])(
      'the restore adds no file and no note when %s',
      async (_, plans) => {
        const row = await worktreeWith(plans);
        await archiveNow(row);
        const restored = await restoreNow(row.uuid);
        expect(restored).toMatchObject({ plans, notes: [] });
        expect(restored.attachments).toEqual(ATTACHMENT);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'the page of the archive lists each plan that can be read',
      async () => {
        const row = await worktreeWith([FIRST, NEWER, LAST]);
        await archiveWithPlanFile(row, sourceOfNewerVersion);
        const { createDaemonArchiveExecutionReadsModule } = jest.requireActual<
          typeof DaemonArchiveReads
        >('../../../../../core-daemon/src/archive-execution-reads');
        const { handlers } = createDaemonArchiveExecutionReadsModule({
          dataRoot: await realpath(getDataDir()),
        });
        const listed = await handlers.queries['core.archive.plan.list'](
          { workspaceId: PROJECT_ID, archiveId: row.uuid, layout: 'workspace' },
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
          plans: expect.arrayContaining([
            expect.objectContaining(FIRST),
            expect.objectContaining(LAST),
          ]) as unknown,
        });
        expect(listed).toHaveProperty('plans.length', 2);
      },
      TEST_TIMEOUT_MS,
    );

    describe('of a Bot task', () => {
      const BOT = APP_ADVISOR_PROJECT_ID;
      const taskIds = async (): Promise<string[]> =>
        (await listWorkEntries(BOT)).map(({ id }) => id);

      async function archivedTask(
        change: (text: string) => string,
      ): Promise<{ id: string; saved: string }> {
        const { entry } = await createWorkEntry(BOT, {
          title: 'Task',
          seedPanelLayoutMode: false,
        });
        for (const plan of [FIRST, NEWER])
          await planPersistence.createTrackedPlan({
            projectId: BOT,
            worktreeId: entry.id,
            source: plan === NEWER ? 'cursor' : 'claude',
            ...plan,
          });
        const attachments = getWorktreeAttachmentsDir(BOT, entry.id);
        await mkdir(attachments, { recursive: true });
        for (const [name, text] of Object.entries(ATTACHMENT))
          await writeFile(path.join(attachments, name), text);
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
        expect(await taskIds()).toEqual([]);
        return { id: entry.id, saved };
      }

      async function restoredTask(archiveId: string): Promise<{
        plans: { id: string; content: string }[];
        attachments: Record<string, string>;
        notes: string[];
      }> {
        const { restoredEntryId, warnings } = await restoreArchivedContainer(
          BOT,
          archiveId,
        );
        await settleDetachedWork();
        if (!restoredEntryId) throw new Error('Expected the restored task');
        expect(await taskIds()).toEqual([restoredEntryId]);
        expect(
          await archivedContainers.listArchivedContainerManifests(BOT),
        ).toEqual([]);
        return {
          plans: (await planPersistence.listTrackedPlans(BOT, restoredEntryId))
            .map(({ id, content }) => ({ id, content }))
            .sort((left, right) => left.id.localeCompare(right.id)),
          attachments: await filesOf(
            getWorktreeAttachmentsDir(BOT, restoredEntryId),
          ),
          notes: warnings.filter((warning) => warning.includes('plan')),
        };
      }

      it(
        'the restore puts the whole plan file into the attachments of the task and says so',
        async () => {
          const { id, saved } = await archivedTask(sourceOfNewerVersion);
          expect(await restoredTask(id)).toEqual({
            plans: [],
            attachments: { ...ATTACHMENT, [nameIn(id)]: saved },
            notes: [noteOf(nameIn(id))],
          });
        },
        TEST_TIMEOUT_MS,
      );

      it.each<[string, () => jest.SpyInstance]>([
        [
          'the plan file cannot be copied',
          (): jest.SpyInstance => {
            const copy = fs.copyFile;
            return jest
              .spyOn(fs, 'copyFile')
              .mockImplementation((from, to, mode) =>
                String(to).includes('unread-plans')
                  ? Promise.reject(new Error('Not written'))
                  : copy(from, to, mode),
              );
          },
        ],
        [
          'the folder of the Bot is not available',
          (): jest.SpyInstance => {
            const guard = botEntryGuard.guardBotEntryPaths;
            return jest
              .spyOn(botEntryGuard, 'guardBotEntryPaths')
              .mockImplementation((projectId, paths) =>
                paths.some((target) => target.endsWith('tracked-plans.json'))
                  ? Promise.reject(new Error('Not written'))
                  : guard(projectId, paths),
              );
          },
        ],
      ])(
        'no task is made and the archive stays as it is when %s',
        async (_, stop) => {
          const { id } = await archivedTask(sourceOfNewerVersion);
          const before = await archiveOf({ uuid: id }, BOT);
          const stopped = stop();
          spies.push(stopped);
          await expect(restoreArchivedContainer(BOT, id)).rejects.toThrow(
            'Not written',
          );
          stopped.mockRestore();
          await settleDetachedWork();
          expect(await taskIds()).toEqual([]);
          expect(await archiveOf({ uuid: id }, BOT)).toEqual(before);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'the restore brings every plan back, without a file or a note, when the plan file can be read',
        async () => {
          const { id } = await archivedTask((text) => text);
          expect(await restoredTask(id)).toEqual({
            plans: [FIRST, NEWER],
            attachments: ATTACHMENT,
            notes: [],
          });
        },
        TEST_TIMEOUT_MS,
      );
    });
  });

  describe('a files-only archive', () => {
    const chats = installServiceChats();
    beforeEach(() => {
      spies.push(
        jest
          .spyOn(ledgerLifecycle, 'recordLedgerRestoreIntent')
          .mockResolvedValue('recorded'),
      );
    });

    async function addWork(row: WorktreeData, word: string): Promise<void> {
      const text = `${word} work\n`;
      await writeFile(path.join(checkoutOf(row), 'new.txt'), text);
      const attachments = getWorktreeAttachmentsDir(PROJECT_ID, row.uuid);
      await mkdir(attachments, { recursive: true });
      await writeFile(path.join(attachments, 'attached.txt'), text);
      await planPersistence.createTrackedPlan({
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        source: 'claude',
        id: `plan-${word}`,
        content: `# ${text}`,
      });
      await writeWorktreeSummarySnapshot(PROJECT_ID, row.uuid, {
        title: text,
        description: text,
        highlights: [text],
        generatedAt: row.createdAt,
        turnCountAtGeneration: 1,
        lastFullRefreshAt: row.createdAt,
        lastFullRefreshTurnCount: 1,
      });
      await chats().repository.transact(
        { projectId: PROJECT_ID, worktreeId: row.uuid },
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
        { projectId: PROJECT_ID, worktreeId: uuid },
        { chatIds: ['chat-Saved', 'chat-Later'] },
      );
      return {
        files: await bytesUnder(getWorktreeDir(PROJECT_ID, uuid)),
        attachments: await bytesUnder(
          getWorktreeAttachmentsDir(PROJECT_ID, uuid),
        ),
        plans: (await planPersistence.listTrackedPlans(PROJECT_ID, uuid)).map(
          ({ id, content }) => ({ id, content }),
        ),
        summary: await readWorktreeSummary(PROJECT_ID, uuid),
        chats: tabsFile.tabs.map(({ id, messages }) => [
          id,
          ...messages.map(({ blocks }) => blocks),
        ]),
      };
    }

    const allOf = async (row: WorktreeData): Promise<unknown> => ({
      ...(await workIn(row)),
      planFile: await readFile(
        getWorkspaceTrackedPlansFilePath(PROJECT_ID, row.uuid),
        'utf8',
      ),
    });

    async function archiveOf(archiveId: string): Promise<unknown> {
      const { 'container.json': record, ...files } = await bytesUnder(
        getArchivedContainerDir(PROJECT_ID, archiveId),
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
        await archivedContainers.listArchivedContainerManifests(PROJECT_ID),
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
              .spyOn(
                archiveRecovery,
                'restoreArchivedRecoveryWorkspaceRootFiles',
              )
              .mockRejectedValue(failure)
          : jest
              .spyOn(archiveRecovery, 'restoreArchivedRecoveryFiles')
              .mockImplementation(async (_manifest, folder) => {
                await mkdir(folder, { recursive: true });
                await writeFile(path.join(folder, 'new.txt'), 'Sav');
                throw failure;
              });
      spies.push(failing);
      await expect(
        restoreArchivedContainer(PROJECT_ID, archiveId),
      ).rejects.toThrow('The step failed');
      failing.mockRestore();
      await settleDetachedWork();
    }

    async function stoppedRestore(
      archiveId: string,
      step: 'files' | 'end',
    ): Promise<WorktreeData> {
      const removal = jest
        .spyOn(restoreRecords, 'removeRestoredWorktreeRecord')
        .mockResolvedValueOnce({ status: 'not-found' });
      spies.push(removal);
      await failedRestore(archiveId, step);
      const [half, ...others] = await readWorkspaceWorktrees(PROJECT_ID);
      expect(others).toEqual([]);
      return half;
    }

    async function goodRestore(
      archiveId: string,
    ): Promise<{ row: WorktreeData; shown: string }> {
      const { restoredWorktreeId, warnings } = await restoreArchivedContainer(
        PROJECT_ID,
        archiveId,
      );
      await settleDetachedWork();
      expect(await archivedIds()).toEqual([]);
      const row = (await readWorkspaceWorktrees(PROJECT_ID)).find(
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
        spies.push(recorded);

        await failedRestore(row.uuid, fail);
        expect(await rowIds()).toEqual([half.uuid]);
        expect(await allOf(half)).toEqual(before);
        expect(await archiveOf(row.uuid)).toEqual(archive);
        const { uuid, displayName } = recorded.mock.calls[0][0].worktree;
        for (const made of [
          path.join(path.dirname(checkoutOf(half)), displayName),
          getWorktreeAttachmentsDir(PROJECT_ID, uuid),
        ])
          expect(await exists(made)).toBe(false);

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
      TEST_TIMEOUT_MS,
    );

    it.each<[string, (archiveId: string) => Promise<unknown>]>([
      ['a good restore', goodRestore],
      [
        'a failed restore and the deletion of the archive',
        async (archiveId): Promise<void> => {
          await failedRestore(archiveId, 'files');
          expect(
            await archivedContainers.purgeArchivedContainer(
              PROJECT_ID,
              archiveId,
            ),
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
      TEST_TIMEOUT_MS,
    );

    it(
      'that is marked as restored when its restore ends with an error: the next restore finishes the same worktree and leaves an earlier one',
      async () => {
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
        spies.push(unanswered);
        await expect(
          restoreArchivedContainer(PROJECT_ID, row.uuid),
        ).rejects.toThrow('No answer came');
        unanswered.mockRestore();
        await settleDetachedWork();
        const [marked, ...others] = (
          await readWorkspaceWorktrees(PROJECT_ID)
        ).filter(({ uuid }) => uuid !== half.uuid);
        expect(others).toEqual([]);
        const notes = path.join(checkoutOf(marked), 'notes.txt');
        await writeFile(notes, 'Mine\n');

        expect((await goodRestore(row.uuid)).row.uuid).toBe(marked.uuid);
        expect((await rowIds()).sort()).toEqual(
          [half.uuid, marked.uuid].sort(),
        );
        expect(await readFile(notes, 'utf8')).toBe('Mine\n');
        expect(await allOf(half)).toEqual(before);
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['can be read', false],
      ['cannot be read', true],
    ])(
      'whose restore cannot write its row: a folder of somebody else stays when the list %s, and the next restore is whole',
      async (_, unreadable) => {
        const { row, saved } = await filesOnlyArchive();
        const list = getWorkspaceWorktreesFilePath(PROJECT_ID);
        const text = await readFile(list, 'utf8');
        const places = path.dirname(getWorktreeDir(PROJECT_ID, row.uuid));
        let other = '';
        let data = '';
        const refused = jest
          .spyOn(restoreRecords, 'recordRestoredWorktree')
          .mockImplementation(async ({ worktree }) => {
            data = getWorktreeDataDir(PROJECT_ID, worktree.uuid);
            other = path.join(places, worktree.displayName, 'other.txt');
            await mkdir(path.dirname(other), { recursive: true });
            await writeFile(other, 'Other\n');
            if (unreadable) await writeFile(list, '{');
            throw new Error('The row was not written');
          });
        spies.push(refused);
        await expect(
          restoreArchivedContainer(PROJECT_ID, row.uuid),
        ).rejects.toThrow('The row was not written');
        refused.mockRestore();
        await writeFile(list, text);
        expect(await readFile(other, 'utf8')).toBe('Other\n');
        expect(await exists(data)).toBe(unreadable);
        expect(await workIn((await goodRestore(row.uuid)).row)).toEqual(saved);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'restores under its ID and names no worktree that an older archive with this ID left',
      async () => {
        const { row, saved } = await filesOnlyArchive();
        const older = {
          ...row,
          uuid: '6d3f0f0e-4c1b-4a57-9d55-0c6a3c1f7b21',
          displayName: 'older-place',
          restoredFromFilesOnlyArchiveId: row.uuid,
          replica: undefined,
        };
        await updateWorkspaceWorktrees(PROJECT_ID, (rows) => [...rows, older]);
        const next = await goodRestore(row.uuid);
        expect(next.row.uuid).toBe(row.uuid);
        expect(await workIn(next.row)).toEqual(saved);
        expect(await rowIds()).toContain(older.uuid);
        expect(next.shown).not.toContain(older.displayName);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('CAN-4737 D1b: a multi-repo removal keeps its trace when its orchestration moves into core', () => {
    const MULTI = 'members-trace';
    interface CheckoutLeft {
      checkout: boolean;
      branch: boolean;
    }
    interface MultiRepoTrace {
      journal: string[];
      effects: string[];
      broadcasts: string[];
      removals: string[];
      answer: unknown;
      left: {
        repos: Record<string, CheckoutLeft>;
        row: boolean;
        archived: boolean;
        journal: boolean;
        observability: boolean;
      }[];
    }
    interface MultiRepoProject {
      repos: Record<string, string>;
      source?: string;
    }
    interface MultiRepoWorktree {
      row: WorktreeData;
      dir: string;
    }
    const journal: string[] = [];
    const broadcasts = installRemovalBroadcastTrace();
    const removals: string[] = [];
    let labelled: readonly MultiRepoWorktree[] = [];
    let realRoot = '';

    function removalLabel(target: string): string | undefined {
      const at = target.startsWith(realRoot)
        ? root + target.slice(realRoot.length)
        : target;
      for (const [index, { dir }] of labelled.entries()) {
        const suffix = index === 0 ? '' : `-${index + 1}`;
        const quarantine = path.join(
          path.dirname(dir),
          `.${path.basename(dir)}.archive-quarantine`,
        );
        for (const [base, name] of [
          [dir, 'root'],
          [quarantine, 'quarantine'],
        ] as const) {
          const relative = path.relative(base, at).split(path.sep).join('/');
          if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
          if (!relative) return `${name}${suffix}`;
          const member = /^repos\/([^/]+)$/.exec(relative)?.[1];
          return name === 'root' && member
            ? `${member}${suffix}`
            : `${name}${suffix}/${relative}`;
        }
      }
      return undefined;
    }

    function recordRemoval(target: string): void {
      const label = removalLabel(target);
      if (label) removals.push(label);
    }

    beforeEach(async () => {
      journal.length = 0;
      removals.length = 0;
      labelled = [];
      realRoot = await realpath(root);
      const engine = jest.requireActual<typeof ArchiveIoEngine>(
        '../../archive/desktop-archive-io-engine',
      );
      const execute = engine.executeArchiveIoRequest;
      const lock = gitModule.withWorktreeRemovalLock;
      const removeTree = removeTreeModule.removeTreeWithoutAsar;
      spies.push(
        jest
          .spyOn(engine, 'executeArchiveIoRequest')
          .mockImplementation((request, signal, hooks) => {
            if (request.type === 'remove-worktree')
              recordRemoval(
                request.input.preMoveWorktreePath ?? request.input.worktreePath,
              );
            else if (request.type === 'remove-directory')
              recordRemoval(request.input.path);
            return execute(request, signal, hooks);
          }),
        jest
          .spyOn(gitModule, 'withWorktreeRemovalLock')
          .mockImplementation((repoPath, operation) =>
            lock(repoPath, (removeLockedWorktree) =>
              operation((worktreePath) => {
                recordRemoval(worktreePath);
                return removeLockedWorktree(worktreePath);
              }),
            ),
          ),
        jest
          .spyOn(removeTreeModule, 'removeTreeWithoutAsar')
          .mockImplementation((target, options) => {
            recordRemoval(target);
            return removeTree(target, options);
          }),
      );
      const positions = new Map<string, number>();
      const write = destructiveJournalTransport.write.bind(
        destructiveJournalTransport,
      );
      spies.push(
        jest
          .spyOn(destructiveJournalTransport, 'write')
          .mockImplementation((params) => {
            if (params.change.kind === 'put') {
              const record = JSON.parse(params.change.bytes) as {
                operationId: string;
                operation: string;
                steps: { phase: string; state: string }[];
              };
              record.steps.forEach((step, index) => {
                const phase = step.phase.startsWith('child:')
                  ? 'child'
                  : step.phase;
                const key = `${record.operationId} ${index}`;
                const entry = `${record.operation} ${phase} ${step.state}`;
                const at = positions.get(key);
                if (at === undefined) {
                  positions.set(key, journal.length);
                  journal.push(entry);
                } else journal[at] = entry;
              });
            }
            return write(params);
          }),
      );
    });

    async function sourceRepository(dir: string): Promise<string> {
      await mkdir(dir);
      const source = createRepository(dir);
      await writeFile(path.join(source, '.gitignore'), 'repos/\n');
      await writeFile(getCanopyJsonPath(source), '{ "version": 1 }\n');
      await writeFile(path.join(source, 'AGENTS.md'), '# Members\n');
      git(source, ['add', '-A']);
      git(source, ['commit', '-q', '-m', 'project root']);
      git(source, ['push', '-q', 'origin', 'main']);
      return source;
    }

    async function createProject(
      fixture?: 'no-source' | 'member-group' | 'member-link',
    ): Promise<MultiRepoProject> {
      const repos: Record<string, string> = {};
      for (const id of ['api', 'web']) {
        await mkdir(path.join(root, id));
        repos[id] = createRepository(path.join(root, id));
      }
      if (fixture === 'member-group') repos['api-alias'] = `${repos.api}/`;
      if (fixture === 'member-link') {
        repos['api-link'] = path.join(root, 'api-link');
        await symlink(repos.api, repos['api-link'], 'junction');
      }
      const source =
        fixture === 'no-source'
          ? undefined
          : await sourceRepository(path.join(root, 'stack'));
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [
          {
            id: MULTI,
            name: 'Members',
            type: 'multi-repo',
            color: 'blue',
            collapsed: false,
            order: 0,
          },
        ],
      });
      await writeJson(getWorkspaceConfigPath(MULTI), {
        version: 1,
        type: 'multi-repo',
        ...(source ? { sourceRepoPath: source } : {}),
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
      return { repos, ...(source ? { source } : {}) };
    }

    async function createMultiWorktree(
      project: MultiRepoProject,
      branch: string,
      includedRepositoryIds?: string[],
    ): Promise<MultiRepoWorktree> {
      if (includedRepositoryIds) {
        const meta = { idempotencyKey: 'members-trace-create' };
        await runtime.instruction(
          'core.worktree.create',
          CoreWorktreeCreateParamsSchema.parse({
            workspaceId: MULTI,
            branch,
            includedRepositoryIds,
            _meta: meta,
          }),
          { caller: WIRE, metadata: meta },
        );
      } else {
        await invoke(IPC_CHANNELS.workspaceCreateWorktree, {
          workspaceId: MULTI,
          branchName: branch,
        });
      }
      await settleDetachedWork();
      const row = (await readWorkspaceWorktrees(MULTI)).find(
        (entry) => entry.branchName === branch,
      );
      if (!row) throw new Error(`No persisted row for ${branch}`);
      const dir = getWorktreeDir(MULTI, row.uuid);
      if (project.source && !(await exists(path.join(dir, '.git'))))
        throw new Error('The project root was not checked out');
      if (!(await exists(path.join(dir, 'repos', 'api'))))
        throw new Error('The api member was not checked out');
      return { row, dir };
    }

    describe('whose folder is missing', () => {
      installServiceChats();
      it(
        'Delete of a worktree with several repositories without its folder keeps its chat, plan and attachment in an archive, and its branches',
        async () => {
          const project = await createProject();
          const { row, dir } = await createMultiWorktree(
            project,
            'removal/no-folder',
          );
          expect(await removeWithoutFolder(MULTI, row, dir, DELETE)).toEqual({
            ...KEPT_WITHOUT_FOLDER,
            locked: false,
          });
          for (const repoPath of [
            ...Object.values(project.repos),
            project.source,
          ])
            expect(repoPath && branchIn(repoPath, 'removal/no-folder')).toBe(
              true,
            );
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'Delete of a worktree with several repositories is refused when the folder comes back after the chats were copied and loses nothing, and after the record is set aside it archives the files and the branch, and a restore brings them back',
        async () => {
          const project = await createProject();
          const { row, dir } = await createMultiWorktree(
            project,
            'removal/comes-back',
          );
          if (!project.source) throw new Error('Expected the project root');
          await deleteWhileFolderComesBack(MULTI, row, dir, [
            { folder: '', repository: project.source },
            { folder: 'repos/api', repository: project.repos.api },
            { folder: 'repos/web', repository: project.repos.web },
          ]);
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'Delete of a worktree with several repositories while the disk is away leaves its files alone when the disk is back, and the archive can be restored',
        async () => {
          const project = await createProject();
          const { row, dir } = await createMultiWorktree(
            project,
            'removal/disk-away',
          );
          await deleteWhileDiskIsAway(MULTI, row, dir, [
            ...Object.values(project.repos),
            ...(project.source ? [project.source] : []),
          ]);
        },
        TEST_TIMEOUT_MS,
      );
    });

    describe('with old review and plan chats', () => {
      installServiceChats();
      it(
        'a failed restore of several repositories leaves these chats, and the next restore ends with them',
        async () => {
          const { row } = await createMultiWorktree(
            await createProject(),
            'chats-aside/members',
          );
          await expectChatsAsideAfterFailedRestore(MULTI, row, 2, () =>
            invoke(IPC_CHANNELS.workspaceArchiveWorktree, {
              workspaceId: MULTI,
              worktreeId: row.uuid,
              expectedCreatedAt: row.createdAt,
              lockAfterArchive: true,
            }),
          );
        },
        TEST_TIMEOUT_MS,
      );
    });

    it(
      'a start keeps a worktree with several repositories when one checkout is missing',
      async () => {
        const { row, dir } = await createMultiWorktree(
          await createProject(),
          'start/member',
        );
        const rows = await readWorkspaceWorktrees(MULTI);
        expect(rows.map(({ uuid }) => uuid)).toEqual([row.uuid]);
        await rename(
          path.join(dir, 'repos', 'api'),
          path.join(root, 'api-away'),
        );
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        expect(await readWorkspaceWorktrees(MULTI)).toEqual(rows);
        expect(await exists(path.join(dir, 'repos', 'web'))).toBe(true);
        expect(await listArchivedContainerManifests(MULTI)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a start keeps the uncommitted work of an archive when its project has the repository over two paths',
      async () => {
        const project = await createProject('member-link');
        const { row, dir } = await createMultiWorktree(
          project,
          'saved/two-paths',
          ['api'],
        );
        await writeFile(
          path.join(dir, 'repos', 'api', 'draft.txt'),
          'not committed',
        );
        expect(
          await invoke(IPC_CHANNELS.workspaceArchiveWorktree, {
            workspaceId: MULTI,
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
            lockAfterArchive: true,
          }),
        ).toMatchObject({ success: true });
        await settleDetachedWork();
        const saved = (): string[] =>
          git(project.repos.api, [
            'for-each-ref',
            '--format=%(refname)',
            'refs/app/archived-containers',
          ]).split('\n');
        const [reference = ''] = saved();
        expect(git(project.repos.api, ['show', `${reference}:draft.txt`])).toBe(
          'not committed',
        );

        const { applyArchivedContainerRetention } =
          await import('../archived-container-retention');
        await applyArchivedContainerRetention();
        expect(saved()).toEqual([reference]);
      },
      TEST_TIMEOUT_MS,
    );

    function branchIn(repoPath: string, name: string): boolean {
      try {
        git(repoPath, [
          'show-ref',
          '--verify',
          '--quiet',
          `refs/heads/${name}`,
        ]);
        return true;
      } catch {
        return false;
      }
    }

    function stable(value: unknown, rows: readonly WorktreeData[]): unknown {
      let text = JSON.stringify(value)
        .split(realRoot)
        .join('<root>')
        .split(root)
        .join('<root>');
      rows.forEach((row, index) => {
        const suffix = index === 0 ? '' : `-${index + 1}`;
        text = text.split(row.uuid).join(`<worktree${suffix}>`);
        if (row.displayName)
          text = text.split(row.displayName).join(`<checkout${suffix}>`);
      });
      return JSON.parse(
        text.replace(
          VOLATILE,
          (_match, quote: string, key: string) =>
            `${quote}${key}${quote}:${quote}<${key}>${quote}`,
        ),
      ) as unknown;
    }

    function withMemberTeardownsSorted(list: readonly string[]): string[] {
      const sorted: string[] = [];
      let members: string[] = [];
      for (const entry of [...list, '']) {
        if (entry.startsWith('run teardown ')) {
          members.push(entry);
          continue;
        }
        sorted.push(...members.sort());
        members = [];
        if (entry) sorted.push(entry);
      }
      return sorted;
    }

    async function traceOf(
      name: string,
      worktrees: readonly MultiRepoWorktree[],
      project: MultiRepoProject,
      removal: () => Promise<unknown>,
    ): Promise<MultiRepoTrace> {
      const answer = await removal().then(
        (value: unknown) => ({ resolved: value }),
        (error: unknown) => ({
          rejected: error instanceof Error ? error.message : String(error),
        }),
      );
      await settleDetachedWork();
      const rowIds = (await readWorkspaceWorktrees(MULTI).catch(() => [])).map(
        (entry) => entry.uuid,
      );
      const archivedIds = (
        await listArchivedContainerManifests(MULTI).catch(() => [])
      ).map((manifest) => manifest.originalWorktree?.uuid ?? manifest.id);
      const journals = await readWorkspaceDestructiveRecoveries(MULTI).catch(
        () => [],
      );
      const left: MultiRepoTrace['left'] = [];
      for (const { row, dir } of worktrees) {
        const repos: Record<string, CheckoutLeft> = {};
        for (const [id, repoPath] of Object.entries(project.repos))
          repos[id] = {
            checkout: await exists(path.join(dir, 'repos', id)),
            branch: branchIn(repoPath, row.branchName),
          };
        repos.root = {
          checkout: await exists(dir),
          branch:
            project.source !== undefined &&
            branchIn(project.source, row.branchName),
        };
        left.push({
          repos,
          row: rowIds.includes(row.uuid),
          archived: archivedIds.includes(row.uuid),
          journal: journals.some((record) => record.worktreeId === row.uuid),
          observability: await observabilityKept(row),
        });
      }
      return {
        journal: [...journal],
        effects: withMemberTeardownsSorted(effects),
        broadcasts: await broadcasts.snapshot(TRACES[name]?.broadcasts),
        removals: [...removals],
        answer: stable(
          answer,
          worktrees.map(({ row }) => row),
        ),
        left,
      };
    }

    function archiveFromApp(
      row: WorktreeData,
      request: Record<string, unknown> = {},
    ): Promise<unknown> {
      return invoke(IPC_CHANNELS.workspaceArchiveWorktree, {
        workspaceId: MULTI,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        lockAfterArchive: true,
        typedRefusal: true,
        ...request,
      });
    }

    function archiveDirectly(
      options: Omit<
        Parameters<typeof archiveMultiRepoWorktree>[0],
        'workspaceId'
      >,
    ): Promise<unknown> {
      return archiveMultiRepoWorktree({ ...options, workspaceId: MULTI });
    }

    function rollback(
      row: WorktreeData,
      options: { deleteBranch?: boolean } = {},
    ): Promise<unknown> {
      return archiveDirectly({
        archiveTrigger: 'internal-rollback',
        sourceAdmission: 'required',
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        retainAsArchivedContainer: false,
        ...options,
      });
    }

    function autoDeleteMulti(
      row: WorktreeData,
      teardown: 'error' | 'force',
    ): ReturnType<typeof removeWorkspaceTarget> {
      return withWorkspaceTargetAutoArchiveLease(MULTI, row.uuid, () =>
        removeWorkspaceTarget(
          {
            surface: 'multi-repo',
            workspaceId: MULTI,
            workspaceName: 'Members',
            targetId: row.uuid,
            targetName: row.displayName,
            createdAt: row.createdAt,
            ...(row.lastTouchedAt !== undefined
              ? { lastTouchedAt: row.lastTouchedAt }
              : {}),
            inactivityDays: 7,
            worktree: row,
          },
          { mode: 'delete', teardown, branch: { kind: 'keep' } },
          'auto-delete',
        ),
      );
    }

    const failApiTeardown = (): void => {
      failing.add('teardown api');
    };

    const TRACES: Record<string, MultiRepoTrace | undefined> = {
      'an app archive with its teardown': {
        journal: [
          'worktree-archive teardown-script done',
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: [
          'cancel setup',
          'run before-teardown',
          'run teardown api',
          'run teardown web',
          'run after-teardown',
          'drain live state',
        ],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: ['api', 'web', 'root', 'quarantine'],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
      "the app's Delete keeping its branches": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: ['api', 'web', 'root', 'quarantine'],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: true,
              },
              web: {
                checkout: false,
                branch: true,
              },
              root: {
                checkout: false,
                branch: true,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
      "the app's Delete with its branches": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: ['api', 'web', 'root', 'quarantine'],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
      "the wire's archive": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
          'workspace:worktrees-updated',
        ],
        removals: ['api', 'web', 'root', 'quarantine'],
        answer: {
          resolved: {
            worktreeId: '<worktree>',
            workspaceId: 'members-trace',
            name: 'trace/wire-archive',
            state: 'archived',
            baseBranch: null,
            branch: 'trace/wire-archive',
            createdAt: '<createdAt>',
            uuid: '<worktree>',
            displayName: '<displayName>',
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
      "the wire's keyed delete": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
          'workspace:worktrees-updated',
        ],
        removals: ['api', 'web', 'root', 'quarantine'],
        answer: {
          resolved: {
            operationId: '<operationId>',
            kind: 'core.worktree.delete',
            status: 'completed',
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
      'Auto Delete with a tolerated failing member teardown': {
        journal: [
          'worktree-archive teardown-script done',
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: [
          'cancel setup',
          'run before-teardown',
          'run teardown api',
          'run teardown web',
          'drain live state',
        ],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: ['api', 'web', 'root', 'quarantine'],
        answer: {
          resolved: {
            status: 'success',
            warnings: [
              'AutoArchiveTeardownFailedError: Auto Delete teardown failed: teardown api exploded',
            ],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: true,
              },
              web: {
                checkout: false,
                branch: true,
              },
              root: {
                checkout: false,
                branch: true,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
      'Auto Delete with a failing member teardown it does not tolerate': {
        journal: ['worktree-archive teardown-script pending'],
        effects: [
          'cancel setup',
          'run before-teardown',
          'run teardown api',
          'run teardown web',
        ],
        broadcasts: [],
        removals: [],
        answer: {
          resolved: {
            status: 'attention',
            recovery: {
              version: 1,
              code: 'external.worktree_recovery_required',
              intent: 'delete',
              subject: {
                workspaceId: 'members-trace',
                worktreeId: '<worktree>',
                createdAt: '<createdAt>',
              },
              evidence: {
                kind: 'journal',
                operation: 'worktree-archive',
                operationId: '<operationId>',
                attribution: 'subject',
              },
              stoppingPoint: {
                phase: 'teardown-script',
                state: 'pending',
              },
              check: 'unknown',
              retained: {
                checkout: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                stagedCopy: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                gitSnapshot: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                committedArchive: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
                chats: {
                  presence: 'unknown',
                  verification: 'unknown',
                },
              },
              actions: {
                retry: {
                  eligible: false,
                  reason: 'unavailable',
                },
                finishArchive: {
                  eligible: false,
                  reason: 'unavailable',
                },
                discard: {
                  eligible: false,
                  reason: 'unavailable',
                },
                keepWorktree: {
                  eligible: false,
                  reason: 'future-capability',
                },
              },
              destination: {
                kind: 'recovery',
              },
            },
            fresh: true,
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: true,
                branch: true,
              },
              web: {
                checkout: true,
                branch: true,
              },
              root: {
                checkout: true,
                branch: true,
              },
            },
            row: true,
            archived: false,
            journal: false,
            observability: true,
          },
        ],
      },
      'an app archive whose member teardown fails': {
        journal: ['worktree-archive teardown-script pending'],
        effects: [
          'cancel setup',
          'run before-teardown',
          'run teardown api',
          'run teardown web',
        ],
        broadcasts: [],
        removals: [],
        answer: {
          rejected:
            '{"v":1,"appError":{"code":"app.unexpected","referenceId":"<referenceId>","copy":{"title":"Something went wrong.","description":"Reload to get back to a working state."},"occurredAt":"<occurredAt>","detail":{"name":"AutoArchiveTeardownFailedError","message":"AutoArchiveTeardownFailedError: Archive teardown failed: teardown api exploded"},"source":"ipc:workspace:archive-worktree","recordedBy":"main","kind":"defect"},"legacy":"AutoArchiveTeardownFailedError: AutoArchiveTeardownFailedError: Archive teardown failed: teardown api exploded"}',
        },
        left: [
          {
            repos: {
              api: {
                checkout: true,
                branch: true,
              },
              web: {
                checkout: true,
                branch: true,
              },
              root: {
                checkout: true,
                branch: true,
              },
            },
            row: true,
            archived: false,
            journal: false,
            observability: true,
          },
        ],
      },
      'a retained archive whose root branch changes during it': {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
        ],
        effects: [],
        broadcasts: [],
        removals: [],
        answer: {
          rejected:
            'Cannot safely archive the worktree because repository __workspace_root__ no longer matches confirmed branch "trace/root-renamed".',
        },
        left: [
          {
            repos: {
              api: {
                checkout: true,
                branch: true,
              },
              web: {
                checkout: true,
                branch: true,
              },
              root: {
                checkout: true,
                branch: true,
              },
            },
            row: true,
            archived: false,
            journal: true,
            observability: true,
          },
        ],
      },
      'a restore rollback that keeps no archive': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        removals: ['api', 'web', 'root'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: true,
              },
              web: {
                checkout: false,
                branch: true,
              },
              root: {
                checkout: false,
                branch: true,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: false,
          },
        ],
      },
      'an import rollback that deletes its branches': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        removals: ['api', 'web', 'root'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: false,
          },
        ],
      },
      'a rollback with its branches of a member checkout already gone': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete checkout-directory-removal done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        removals: ['api', 'web', 'root'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: true,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: false,
          },
        ],
      },
      'a rollback of two members sharing one repository': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete checkout-removal done',
          'worktree-delete checkout-directory-removal done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        removals: ['api', 'api-alias', 'web', 'root'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              'api-alias': {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: false,
          },
        ],
      },
      'a rollback that removes a stale unmanaged child': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete directory-removal done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        removals: ['api', 'web', 'old', 'root'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: false,
          },
        ],
      },
      'a rollback that skips an excluded absent member': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        removals: ['api', 'root'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: false,
          },
        ],
      },
      'a rollback in a project without a source repository': {
        journal: [
          'worktree-delete live-state-teardown done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete checkout-removal done',
          'worktree-delete git-worktree-unregister done',
          'worktree-delete branch-deletion done',
          'worktree-delete branch-delete-ref done',
          'worktree-delete directory-removal done',
          'worktree-delete pipeline-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete turn-diff-cleanup done',
          'worktree-delete sidecar-cleanup done',
          'worktree-delete sidecar:chat state done',
          'worktree-delete sidecar:chat search index done',
          'worktree-delete sidecar:worktree summary done',
          'worktree-delete sidecar:entry cost done',
          'worktree-delete sidecar:attachments done',
          'worktree-delete sidecar:workflow assistant scopes done',
          'worktree-delete sidecar:browser tab state done',
          'worktree-delete sidecar:code graph engine done',
          'worktree-delete sidecar:legacy review chats done',
          'worktree-delete sidecar:tracked plans done',
          'worktree-delete sidecar:detected plans done',
          'worktree-delete sidecar:script run logs done',
          'worktree-delete sidecar:split map done',
          'worktree-delete sidecar:hook run logs done',
          'worktree-delete sidecar:chat plugin state done',
          'worktree-delete sidecar:agent observability records done',
          'worktree-delete sidecar:worktree metadata done',
          'worktree-delete compatibility-symlinks done',
          'worktree-delete canonical-row-removal done',
          'worktree-delete browser-retirement done',
          'worktree-delete deferred-browser-retirement done',
          'worktree-delete watcher-commit done',
          'worktree-delete temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [],
        removals: ['api', 'web', 'root'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: false,
          },
        ],
      },
      'an app archive of a member the Git snapshot refuses': {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture failed',
          'worktree-archive file-quarantine done',
          'worktree-archive provider-capture done',
          'worktree-archive retained-git-cleanup done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: ['quarantine'],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [
              'Recovered remaining files without Git history or staging. Branches were preserved.',
            ],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: true,
              },
              web: {
                checkout: false,
                branch: true,
              },
              root: {
                checkout: false,
                branch: true,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
      "a split's archive that restores the root only": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: [],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: ['api', 'web', 'root', 'quarantine'],
        answer: {
          resolved: {
            success: true,
            warnings: [],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: false,
          },
        ],
      },
      'a project deletion of two worktrees': {
        journal: [
          'workspace-delete child done',
          'worktree-archive teardown-script done',
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
          'workspace-delete child done',
          'worktree-archive teardown-script done',
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive git-capture done',
          'worktree-archive provider-capture done',
          'worktree-archive checkout-quarantine done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive git-worktree-removal done',
          'worktree-archive quarantine-directory-removal done',
          'worktree-archive branch-deletion done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive git-capture-completion done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
          'workspace-delete canonical-index-removal done',
          'workspace-delete workspace-directory-removal done',
          'workspace-delete archive-recovery-holds done',
          'workspace-delete archived-git-refs done',
          'workspace-delete archived-git-refs done',
          'workspace-delete chat-search-rows done',
        ],
        effects: [
          'cancel setup',
          'run before-teardown',
          'run teardown api',
          'run teardown web',
          'run after-teardown',
          'drain live state',
          'cancel setup',
          'run before-teardown',
          'run teardown api',
          'run teardown web',
          'run after-teardown',
          'drain live state',
        ],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: [
          'api-2',
          'web-2',
          'root-2',
          'quarantine-2',
          'api',
          'web',
          'root',
          'quarantine',
        ],
        answer: {},
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: true,
          },
          {
            repos: {
              api: {
                checkout: false,
                branch: false,
              },
              web: {
                checkout: false,
                branch: false,
              },
              root: {
                checkout: false,
                branch: false,
              },
            },
            row: false,
            archived: false,
            journal: true,
            observability: true,
          },
        ],
      },
      "the app's Delete with its branches of a worktree already gone": {
        journal: [
          'worktree-archive live-state-teardown done',
          'worktree-archive retained-payload-capture done',
          'worktree-archive file-quarantine done',
          'worktree-archive provider-capture done',
          'worktree-archive retained-git-cleanup done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive retained-manifest-commit done',
          'worktree-archive browser-retirement done',
          'worktree-archive sidecar-cleanup done',
          'worktree-archive sidecar:chat state done',
          'worktree-archive sidecar:chat search index done',
          'worktree-archive sidecar:worktree summary done',
          'worktree-archive sidecar:entry cost done',
          'worktree-archive sidecar:attachments done',
          'worktree-archive sidecar:workflow assistant scopes done',
          'worktree-archive sidecar:browser tab state done',
          'worktree-archive sidecar:code graph engine done',
          'worktree-archive sidecar:legacy review chats done',
          'worktree-archive sidecar:tracked plans done',
          'worktree-archive sidecar:detected plans done',
          'worktree-archive sidecar:script run logs done',
          'worktree-archive sidecar:split map done',
          'worktree-archive sidecar:hook run logs done',
          'worktree-archive sidecar:chat plugin state done',
          'worktree-archive sidecar:agent observability records done',
          'worktree-archive sidecar:worktree metadata done',
          'worktree-archive compatibility-symlinks done',
          'worktree-archive canonical-row-removal done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [
          'archived-containers:changed',
          'archived-containers:changed',
        ],
        removals: ['quarantine'],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [FOLDER_MISSING],
          },
        },
        left: [
          {
            repos: {
              api: {
                checkout: false,
                branch: true,
              },
              web: {
                checkout: false,
                branch: true,
              },
              root: {
                checkout: false,
                branch: true,
              },
            },
            row: false,
            archived: true,
            journal: true,
            observability: true,
          },
        ],
      },
    };

    interface MultiRepoCase {
      name: string;
      branch: string;
      fixture?: 'no-source' | 'member-group';
      includedRepositoryIds?: string[];
      alsoBranch?: string;
      arrange?: (
        worktree: MultiRepoWorktree,
        project: MultiRepoProject,
      ) => Promise<void> | void;
      removal: (worktree: MultiRepoWorktree) => Promise<unknown>;
    }
    const cases: MultiRepoCase[] = [
      {
        name: 'an app archive with its teardown',
        branch: 'trace/archive-teardown',
        removal: ({ row }) => archiveFromApp(row, { runTeardown: true }),
      },
      {
        name: "the app's Delete keeping its branches",
        branch: 'trace/delete',
        removal: ({ row }) =>
          archiveFromApp(row, { lockAfterArchive: false, deleteBranch: false }),
      },
      {
        name: "the app's Delete with its branches",
        branch: 'trace/delete-branches',
        removal: ({ row }) =>
          archiveFromApp(row, { lockAfterArchive: false, deleteBranch: true }),
      },
      {
        name: "the wire's archive",
        branch: 'trace/wire-archive',
        removal: async ({ row }) =>
          archiveOnTheWire(row, await readForWire(row, MULTI), MULTI),
      },
      {
        name: "the wire's keyed delete",
        branch: 'trace/wire-delete',
        removal: ({ row }) => deleteOnTheWire(row, MULTI),
      },
      {
        name: 'Auto Delete with a tolerated failing member teardown',
        branch: 'trace/auto-force',
        removal: ({ row }) => autoDeleteMulti(row, 'force'),
        arrange: failApiTeardown,
      },
      {
        name: 'Auto Delete with a failing member teardown it does not tolerate',
        branch: 'trace/auto-error',
        removal: ({ row }) => autoDeleteMulti(row, 'error'),
        arrange: failApiTeardown,
      },
      {
        name: 'an app archive whose member teardown fails',
        branch: 'trace/teardown-failed',
        removal: ({ row }) => archiveFromApp(row, { runTeardown: true }),
        arrange: failApiTeardown,
      },
      {
        name: 'a retained archive whose root branch changes during it',
        branch: 'trace/root-renamed',
        removal: ({ row, dir }) =>
          archiveDirectly({
            worktreeId: row.uuid,
            expectedCreatedAt: row.createdAt,
            expectedBranchName: 'trace/root-renamed',
            retainAsArchivedContainer: true,
            observabilityMode: 'live-service',
            liveServices: {
              cleanupLiveState: (): Promise<void> => {
                git(dir, ['checkout', '-q', '-b', 'trace/renamed']);
                return Promise.resolve();
              },
            },
          }),
      },
      {
        name: 'a restore rollback that keeps no archive',
        branch: 'trace/restore-rollback',
        removal: ({ row }) =>
          archiveDirectly({
            archiveTrigger: 'restore',
            worktreeId: row.uuid,
            retainAsArchivedContainer: false,
            deleteBranch: false,
          }),
      },
      {
        name: 'an import rollback that deletes its branches',
        branch: 'trace/import-rollback',
        removal: ({ row }) =>
          archiveDirectly({
            archiveTrigger: 'import',
            worktreeId: row.uuid,
            retainAsArchivedContainer: false,
            deleteBranch: true,
          }),
      },
      {
        name: 'a rollback with its branches of a member checkout already gone',
        branch: 'trace/member-gone',
        removal: ({ row }) => rollback(row, { deleteBranch: true }),
        arrange: async ({ dir }, { repos }) => {
          await rm(path.join(dir, 'repos', 'api'), {
            recursive: true,
            force: true,
          });
          git(repos.api, ['worktree', 'prune']);
        },
      },
      {
        name: 'a rollback of two members sharing one repository',
        branch: 'trace/member-group',
        fixture: 'member-group',
        removal: ({ row }) => rollback(row),
      },
      {
        name: 'a rollback that removes a stale unmanaged child',
        branch: 'trace/stale-child',
        removal: ({ row }) => rollback(row),
        arrange: async ({ dir }) => {
          await mkdir(path.join(dir, 'repos', 'old'));
          await writeFile(path.join(dir, 'repos', 'old', 'left.txt'), 'x\n');
        },
      },
      {
        name: 'a rollback that skips an excluded absent member',
        branch: 'trace/excluded',
        includedRepositoryIds: ['api'],
        removal: ({ row }) => rollback(row),
      },
      {
        name: 'a rollback in a project without a source repository',
        branch: 'trace/no-source',
        fixture: 'no-source',
        removal: ({ row }) => rollback(row),
      },
      {
        name: 'an app archive of a member the Git snapshot refuses',
        branch: 'trace/files-only',
        removal: ({ row }) => archiveFromApp(row),
        arrange: async ({ dir }) => {
          const api = path.join(dir, 'repos', 'api');
          await writeFile(path.join(api, 'pending.txt'), 'new\n');
          git(api, ['add', '-N', 'pending.txt']);
        },
      },
      {
        name: "a split's archive that restores the root only",
        branch: 'trace/root-only',
        removal: ({ row }) =>
          archiveDirectly({
            archiveTrigger: 'split',
            worktreeId: row.uuid,
            observabilityMode: 'persisted-only',
            retainAsArchivedContainer: true,
            requireArchivedContainer: true,
            lockAfterArchive: true,
            captureWorkspaceRootFiles: true,
            restoreScope: 'workspace-root-only',
          }),
      },
      {
        name: 'a project deletion of two worktrees',
        branch: 'trace/project-first',
        alsoBranch: 'trace/project-second',
        removal: () =>
          invoke(IPC_CHANNELS.workspaceDelete, { workspaceId: MULTI }),
        arrange: () => {
          spies.push(
            jest
              .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
              .mockResolvedValue([]),
          );
        },
      },
      {
        name: "the app's Delete with its branches of a worktree already gone",
        branch: 'trace/worktree-gone',
        removal: ({ row }) =>
          archiveFromApp(row, {
            lockAfterArchive: false,
            deleteBranch: true,
            deleteWithoutRetentionIfMissing: true,
          }),
        arrange: async ({ dir }, { repos, source }) => {
          await rm(dir, { recursive: true, force: true });
          for (const repoPath of [...Object.values(repos), source])
            if (repoPath) git(repoPath, ['worktree', 'prune']);
        },
      },
    ];

    it.each(cases)(
      '$name',
      async ({
        name,
        branch,
        fixture,
        includedRepositoryIds,
        alsoBranch,
        arrange,
        removal,
      }) => {
        const project = await createProject(fixture);
        const worktrees = [
          await createMultiWorktree(project, branch, includedRepositoryIds),
        ];
        if (alsoBranch)
          worktrees.push(await createMultiWorktree(project, alsoBranch));
        labelled = worktrees;
        await seedObservability(
          MULTI,
          worktrees.map(({ row }) => row),
        );
        await arrange?.(worktrees[0], project);
        effects.length = 0;
        journal.length = 0;
        broadcasts.reset();
        removals.length = 0;

        const trace = await traceOf(name, worktrees, project, () =>
          removal(worktrees[0]),
        );
        expect(trace).toEqual(TRACES[name]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('a deferred browser retirement after the archive commits', () => {
    it(
      'that times out keeps the archive journal cleanup required and adds no warning',
      async () => {
        const row = await createWorktree('removal/deferred-browser');
        spies.push(
          jest
            .spyOn(browserLifecycle, 'prepareTaskBrowserRetirement')
            .mockRejectedValue(new Error('profile metadata unavailable')),
          jest
            .spyOn(browserLifecycle, 'retireRemovedBrowserTask')
            .mockRejectedValue(new BrowserRetirementTimeoutError()),
        );

        const response = await invoke(IPC_CHANNELS.worktreeArchive, {
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          expectedCreatedAt: row.createdAt,
          lockAfterArchive: true,
        });

        expect(response).toMatchObject({ success: true });
        const warnings =
          (response as { warnings?: readonly string[] }).warnings ?? [];
        expect(warnings).not.toContain(
          'Browser data for this worktree will be cleared the next time the app starts.',
        );
        expect(warnings.filter(warningRequiresDestructiveCleanup)).toEqual([]);
        expect(await archivedIds()).toEqual([row.uuid]);
        expect(await journalOf(row)).toMatchObject({
          state: 'completed',
          cleanupRequired: true,
        });
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('an agent arming an idle worktree (CAN-9079)', () => {
    const arm = (
      row: WorktreeData,
      options: Partial<
        Parameters<typeof setWorkEntryAutoDeleteFromAgent>[0]
      > = {},
    ): ReturnType<typeof setWorkEntryAutoDeleteFromAgent> =>
      setWorkEntryAutoDeleteFromAgent({
        workspaceId: PROJECT_ID,
        targetId: row.uuid,
        chatId: 'orchestrator-chat',
        chatScope: { projectId: 'app-advisor', worktreeId: 'entry' },
        enabled: true,
        archive: true,
        ...options,
      });

    it(
      'removes it now through the shared removal and says so, leaving nothing armed',
      async () => {
        const row = await createWorktree('removal/idle');

        expect(await arm(row)).toEqual({
          ok: true,
          message: expect.stringContaining('was archived now') as unknown,
        });
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(await archivedIds()).toEqual([row.uuid]);
        expect(await readArms(PROJECT_ID)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    const busyWhen = (busy: () => boolean): void => {
      const real = autoArchive.workspaceTargetBusyReasons;
      spies.push(
        jest
          .spyOn(autoArchive, 'workspaceTargetBusyReasons')
          .mockImplementation((...args) =>
            busy() ? Promise.resolve(['watcher']) : real(...args),
          ),
      );
    };
    const onBranchRead = (effect: () => void): void => {
      const real = autoArchiveBranches.readAutoArchiveBranches;
      spies.push(
        jest
          .spyOn(autoArchiveBranches, 'readAutoArchiveBranches')
          .mockImplementation((...args) => {
            effect();
            return real(...args);
          }),
      );
    };

    it(
      'a call cancelled during or after the busy check removes nothing and stores no arm',
      async () => {
        const row = await createWorktree('removal/cancel');
        const during = new AbortController();
        busyWhen(() => {
          during.abort();
          return false;
        });
        await expect(arm(row, { signal: during.signal })).rejects.toMatchObject(
          { name: 'AbortError' },
        );
        expect(await readArms(PROJECT_ID)).toEqual([]);
        expect(await exists(checkoutOf(row))).toBe(true);
        spies.pop()?.mockRestore();

        const after = new AbortController();
        onBranchRead(() => after.abort());
        await expect(arm(row, { signal: after.signal })).rejects.toMatchObject({
          name: 'AbortError',
        });
        expect(await readArms(PROJECT_ID)).toEqual([]);
        expect(await exists(checkoutOf(row))).toBe(true);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    const cancelAfterEarlierArm = async (
      branch: string,
    ): Promise<{
      row: WorktreeData;
      state: { busy: boolean; onBusyRead: () => void };
      earlier: Awaited<ReturnType<typeof readArms>>;
      expectCancelled: (
        controller: AbortController,
        options?: NonNullable<Parameters<typeof arm>[1]>,
      ) => Promise<void>;
    }> => {
      await updatePreferencesFile((prefs) => ({
        ...prefs,
        deleteBranchOnArchive: true,
      }));
      const row = await createWorktree(branch);
      const state = { busy: true, onBusyRead: (): void => undefined };
      busyWhen(() => {
        state.onBusyRead();
        return state.busy;
      });
      expect((await arm(row, { archive: false })).message).toContain(
        'Waiting for:',
      );
      const earlier = await readArms(PROJECT_ID);
      expect(earlier).toMatchObject([{ mode: 'delete', state: 'armed' }]);
      state.busy = false;
      const expectCancelled = async (
        controller: AbortController,
        options: NonNullable<Parameters<typeof arm>[1]> = {},
      ): Promise<void> => {
        await expect(
          arm(row, { ...options, signal: controller.signal }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(await readArms(PROJECT_ID)).toEqual(earlier);
        expect(await exists(checkoutOf(row))).toBe(true);
        expect(await archivedIds()).toEqual([]);
      };
      return { row, state, earlier, expectCancelled };
    };

    it(
      'a call cancelled before the busy read under the lease finds it busy, yet keeps the earlier arm',
      async () => {
        const { state, expectCancelled } = await cancelAfterEarlierArm(
          'removal/cancel-lease',
        );
        const controller = new AbortController();
        let reads = 0;
        state.onBusyRead = (): void => {
          reads += 1;
          if (reads < 2) return;
          controller.abort();
          state.busy = true;
        };
        await expectCancelled(controller);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a call cancelled before the late re-check finds new work, yet keeps the earlier arm',
      async () => {
        const { state, expectCancelled } = await cancelAfterEarlierArm(
          'removal/cancel-late',
        );
        const controller = new AbortController();
        onBranchRead(() => {
          controller.abort();
          state.busy = true;
        });
        await expectCancelled(controller);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a call cancelled before an unmerged branch question stores no question and keeps the earlier arm',
      async () => {
        const { row, expectCancelled } =
          await cancelAfterEarlierArm('removal/cancel-ask');
        git(checkoutOf(row), ['commit', '-q', '--allow-empty', '-m', 'wip']);
        const controller = new AbortController();
        onBranchRead(() => controller.abort());
        await expectCancelled(controller);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a call cancelled while the removing row is read removes nothing and keeps the earlier arm',
      async () => {
        const { state, expectCancelled } = await cancelAfterEarlierArm(
          'removal/cancel-publish',
        );
        const controller = new AbortController();
        let branchRead = false;
        let lateReads = 0;
        onBranchRead(() => {
          branchRead = true;
        });
        state.onBusyRead = (): void => {
          if (!branchRead) return;
          lateReads += 1;
          if (lateReads === 2) controller.abort();
        };
        await expectCancelled(controller);
        expect(lateReads).toBe(2);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a cancelled call that turns it off keeps the earlier arm',
      async () => {
        const { row, earlier } =
          await cancelAfterEarlierArm('removal/cancel-off');
        const controller = new AbortController();
        controller.abort();
        await expect(
          arm(row, {
            enabled: false,
            archive: undefined,
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(await readArms(PROJECT_ID)).toEqual(earlier);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a call cancelled while the arms file is written stores no arm, and a cancelled disarm keeps the earlier one',
      async () => {
        const row = await createWorktree('removal/cancel-write');
        busyWhen(() => true);
        let cancelWrite: (() => void) | undefined;
        const guard = botEntryGuard.guardBotStorage;
        spies.push(
          jest
            .spyOn(botEntryGuard, 'guardBotStorage')
            .mockImplementation(async (...args) => {
              await guard(...args);
              if (
                args[1].includes(
                  getWorkspaceWorkEntryAutoDeleteFilePath(PROJECT_ID),
                )
              )
                cancelWrite?.();
            }),
        );

        const armCall = new AbortController();
        cancelWrite = (): void => armCall.abort();
        await expect(
          arm(row, { signal: armCall.signal }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(await readArms(PROJECT_ID)).toEqual([]);

        cancelWrite = undefined;
        expect((await arm(row)).message).toContain('Waiting for:');
        const earlier = await readArms(PROJECT_ID);
        expect(earlier).toMatchObject([{ mode: 'archive', state: 'armed' }]);

        const disarmCall = new AbortController();
        cancelWrite = (): void => disarmCall.abort();
        await expect(
          arm(row, {
            enabled: false,
            archive: undefined,
            signal: disarmCall.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(await readArms(PROJECT_ID)).toEqual(earlier);
        expect(await exists(checkoutOf(row))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a call that ends before removal starts and is cancelled while it clears the earlier arm keeps it and publishes nothing',
      async () => {
        const { expectCancelled } = await cancelAfterEarlierArm(
          'removal/cancel-ended',
        );
        spies.push(
          jest
            .spyOn(autoArchive, 'inspectAutoDeleteRecovery')
            .mockResolvedValue({
              obsolete: true,
              recoveringQuarantine: false,
              recovery: null,
              generations: [],
            }),
        );
        const controller = new AbortController();
        const guard = botEntryGuard.guardBotStorage;
        spies.push(
          jest
            .spyOn(botEntryGuard, 'guardBotStorage')
            .mockImplementation(async (...args) => {
              await guard(...args);
              if (
                args[1].includes(
                  getWorkspaceWorkEntryAutoDeleteFilePath(PROJECT_ID),
                )
              )
                controller.abort();
            }),
        );
        const published: unknown[] = [];
        spies.push(
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (channel === IPC_CHANNELS.workEntryAutoDeleteChanged)
                published.push(payload);
            }),
        );

        await expectCancelled(controller);
        expect(controller.signal.aborted).toBe(true);
        expect(published).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an Orchestrator call whose HTTP request drops mid-call removes nothing and stores no arm',
      async () => {
        const row = await createWorktree('removal/http-drop');
        let reached: () => void = () => undefined;
        const atBusyRead = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const real = autoArchive.workspaceTargetBusyReasons;
        spies.push(
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockImplementation(async (...args) => {
              reached();
              await released;
              return real(...args);
            }),
          jest.spyOn(hostedTurns, 'mainHostedTurnInputs').mockReturnValue([
            {
              projectId: 'app-advisor',
              worktreeId: 'entry',
              chatId: 'orchestrator-chat',
              userMessageId: 'asked',
              text: 'Archive it once it is idle',
              initiationSource: 'user',
            },
          ]),
        );
        const service = new McpHttpProxyService();
        proxies.push(service);
        await service.ensureStarted(await freePort());
        const turn = new AbortController();
        try {
          const base = canopyRouteFixtures().find(
            (route) => route.sessionKey === 'k-advisor-claude',
          );
          if (!base) throw new Error('No Orchestrator route fixture.');
          const route: CanopyWorktreeSessionRoute = {
            ...base,
            sessionKey: 'k-arm-drop',
            projectId: 'app-advisor',
            worktreeId: 'entry',
            chatId: 'orchestrator-chat',
            turnSignal: turn.signal,
            appAdvisorRuntime: {
              rememberInterfaceTools: (): void => undefined,
              watcherDestination: {
                projectId: 'app-advisor',
                worktreeId: 'entry',
                chatId: 'orchestrator-chat',
              },
              worktreeWatcherRuntime: {
                projectId: 'app-advisor',
                worktreeId: 'entry',
                chatId: 'orchestrator-chat',
              },
            } as unknown as CanopyWorktreeSessionRoute['appAdvisorRuntime'],
          };
          await service.registerCanopyWorktreeSessionRoute(route);
          const body = JSON.stringify({
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: {
              name: 'SetProjectWorkEntryAutoDelete',
              arguments: {
                projectId: PROJECT_ID,
                worktreeId: row.uuid,
                enabled: true,
                archive: true,
              },
            },
          });
          const req = request(
            service.getCanopyWorktreeMcpUrl(route.sessionKey),
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                authorization: `Bearer ${route.authToken}`,
                'content-length': Buffer.byteLength(body),
              },
            },
          );
          req.on('error', () => undefined);
          const answered = new Promise<never>((_resolve, reject) => {
            req.on('response', (response) => {
              let text = '';
              response.setEncoding('utf8');
              response.on('data', (chunk: string) => (text += chunk));
              response.on('error', () => undefined);
              response.on('end', () =>
                reject(new Error(`Answered before the busy read: ${text}`)),
              );
            });
          });
          req.end(body);
          await Promise.race([atBusyRead, answered]);
          const closed = new Promise<void>((resolve) =>
            req.on('close', resolve),
          );
          req.destroy();
          await closed;
          await new Promise((resolve) => setTimeout(resolve, 200));
          release();
          await listWorkEntryAutoDeleteSnapshots();
          expect(turn.signal.aborted).toBe(false);
          expect(await readArms(PROJECT_ID)).toEqual([]);
          expect(await exists(checkoutOf(row))).toBe(true);
          expect(await archivedIds()).toEqual([]);
        } finally {
          release();
          await service.shutdown();
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a target removed at once publishes a removing row, though nothing was armed, so the renderer leaves it',
      async () => {
        const row = await createWorktree('removal/deselect');
        const published: unknown[] = [];
        spies.push(
          jest
            .spyOn(windowSend, 'sendToAllWindows')
            .mockImplementation((channel, payload) => {
              if (channel === IPC_CHANNELS.workEntryAutoDeleteChanged)
                published.push(payload);
            }),
        );

        expect((await arm(row)).message).toContain('was archived now');
        expect(published).toContainEqual({
          workspaceId: PROJECT_ID,
          targets: {
            [row.uuid]: { mode: 'archive', state: 'armed', removing: true },
          },
          attention: expect.anything() as unknown,
        });
        expect(published.at(-1)).toMatchObject({ targets: {} });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a failed busy read stores the arm for the scheduler instead of failing the call; arming again removes it',
      async () => {
        const row = await createWorktree('removal/unread');
        spies.push(
          jest
            .spyOn(autoArchive, 'workspaceTargetBusyReasons')
            .mockRejectedValueOnce(new Error('busy state unreadable')),
        );

        const stored = await arm(row);
        expect(stored.ok).toBe(true);
        expect(stored.message).toContain('could not be read');
        expect(await readArms(PROJECT_ID)).toMatchObject([
          { targetId: row.uuid, state: 'armed', mode: 'archive' },
        ]);
        expect(await exists(checkoutOf(row))).toBe(true);

        expect((await arm(row)).message).toContain('was archived now');
        expect(await readArms(PROJECT_ID)).toEqual([]);
        expect(await archivedIds()).toEqual([row.uuid]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'work that starts after the busy check keeps the target armed and removes nothing',
      async () => {
        const row = await createWorktree('removal/late');
        let started = false;
        busyWhen(() => started);
        onBranchRead(() => {
          started = true;
        });

        const result = await arm(row);
        expect(result).toMatchObject({ ok: true });
        expect(result.message).toContain('Waiting for:');
        expect(await readArms(PROJECT_ID)).toMatchObject([
          { targetId: row.uuid, state: 'armed' },
        ]);
        expect(await exists(checkoutOf(row))).toBe(true);
        expect(await archivedIds()).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'two arms at once remove it once; a user turning it off meanwhile finds nothing armed',
      async () => {
        const row = await createWorktree('removal/twice');
        const off = { workspaceId: PROJECT_ID, targetId: row.uuid };

        const [first, second, disarmed] = await Promise.all([
          arm(row),
          arm(row),
          disarmWorkEntryAutoDeleteByUser(off),
        ]);
        expect(first.message).toContain('was archived now');
        expect(second.ok).toBe(false);
        expect(disarmed).toBe(false);
        expect(await archivedIds()).toEqual([row.uuid]);
        expect(await readArms(PROJECT_ID)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'waits for a chat whose automatic retry is still to come, and goes once the retry is dismissed',
      async () => {
        const row = await createWorktree('removal/retry-to-come');
        const chat = {
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          chatId: 'retry-chat',
        };
        transientRetry.resetTransientRetryServiceForTests();
        transientRetry.initTransientErrorRetryService(() => null, {
          readPreferences: () =>
            Promise.resolve({ autoRetryTransientErrorsChats: true }),
          readChatTab: () => Promise.resolve(undefined),
          getActiveSessions: () => [],
          dispatchRetry: () => Promise.resolve(),
          emitState: () => undefined,
        });
        try {
          transientRetry.noteChatSessionEvent(chat, 'claude', {
            type: 'error',
            error: 'overloaded_error',
          });
          await new Promise((resolve) => setImmediate(resolve));
          expect(transientRetry.getTransientRetryStateSnapshot()).toMatchObject(
            [{ ...chat, data: { active: true, attempt: 1 } }],
          );

          expect(await arm(row)).toMatchObject({
            ok: true,
            message: expect.stringContaining('Waiting for: 1 agent') as unknown,
          });
          expect(await exists(checkoutOf(row))).toBe(true);
          expect(await readArms(PROJECT_ID)).toMatchObject([
            { targetId: row.uuid, state: 'armed' },
          ]);
          expect(
            transientRetry.hasWaitingTransientRetry(PROJECT_ID, 'another'),
          ).toBe(false);

          transientRetry.cancelTransientRetryForChat(chat, 'dismissed');
          expect((await arm(row)).message).toContain('was archived now');
          expect(await exists(checkoutOf(row))).toBe(false);
        } finally {
          transientRetry.resetTransientRetryServiceForTests();
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'waits for a chat whose retry still reads its setting or whose resend is not accepted yet, and goes once it is',
      async () => {
        const row = await createWorktree('removal/retry-between');
        const chat = {
          projectId: PROJECT_ID,
          worktreeId: row.uuid,
          chatId: 'retry-chat',
        };
        const ask = {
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
        } as unknown as Awaited<
          ReturnType<
            transientRetry.TransientErrorRetryServiceDependencies['readChatTab']
          >
        >;
        let answerSetting = (): void => undefined;
        const setting = new Promise<void>((resolve) => {
          answerSetting = resolve;
        });
        let acceptSend = (): void => undefined;
        const accepted = new Promise<void>((resolve) => {
          acceptSend = resolve;
        });
        const dispatchRetry = jest.fn(() => accepted);
        const expectHeld = async (): Promise<void> => {
          expect(await arm(row)).toMatchObject({
            ok: true,
            message: expect.stringContaining('Waiting for: 1 agent') as unknown,
          });
          expect(await exists(checkoutOf(row))).toBe(true);
        };
        transientRetry.resetTransientRetryServiceForTests();
        transientRetry.initTransientErrorRetryService(() => null, {
          readPreferences: () =>
            setting.then(() => ({ autoRetryTransientErrorsChats: true })),
          readChatTab: () => Promise.resolve(ask),
          getActiveSessions: () => [],
          dispatchRetry,
          emitState: () => undefined,
        });
        try {
          transientRetry.noteChatSessionEvent(chat, 'claude', {
            type: 'error',
            error: 'overloaded_error',
          });
          await expectHeld();

          jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
          try {
            answerSetting();
            await jest.advanceTimersByTimeAsync(30_000);
          } finally {
            jest.useRealTimers();
          }
          expect(dispatchRetry).toHaveBeenCalledTimes(1);
          await expectHeld();

          acceptSend();
          await new Promise((resolve) => setImmediate(resolve));
          expect((await arm(row)).message).toContain('was archived now');
          expect(await exists(checkoutOf(row))).toBe(false);
        } finally {
          transientRetry.resetTransientRetryServiceForTests();
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a user turning a busy target off while it is armed leaves nothing armed or removed',
      async () => {
        const row = await createWorktree('removal/off');
        busyWhen(() => true);

        const [armed, disarmed] = await Promise.all([
          arm(row),
          disarmWorkEntryAutoDeleteByUser({
            workspaceId: PROJECT_ID,
            targetId: row.uuid,
          }),
        ]);
        expect(armed.message).toContain('Waiting for: 1 watcher');
        expect(disarmed).toBe(true);
        expect(await readArms(PROJECT_ID)).toEqual([]);
        expect(await exists(checkoutOf(row))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'an unmerged branch waits for the user and the result names it; keep removes it and keeps the branch',
      async () => {
        await updatePreferencesFile((prefs) => ({
          ...prefs,
          deleteBranchOnArchive: true,
        }));
        const row = await createWorktree('removal/unmerged');
        git(checkoutOf(row), ['commit', '-q', '--allow-empty', '-m', 'wip']);

        const waiting = await arm(row);
        expect(waiting.ok).toBe(true);
        expect(waiting.message).toContain('waits for the user');
        expect(waiting.message).toContain('“removal/unmerged”');
        expect(await readArms(PROJECT_ID)).toMatchObject([
          {
            state: 'awaiting-branch-confirmation',
            unmergedBranches: ['removal/unmerged'],
          },
        ]);
        expect(await exists(checkoutOf(row))).toBe(true);

        const kept = await arm(row, { unmergedLocalBranchDelete: 'keep' });
        expect(kept.message).toContain('was archived now');
        expect(await exists(checkoutOf(row))).toBe(false);
        expect(git(repo, ['branch', '--list', 'removal/unmerged'])).not.toBe(
          '',
        );
        expect(await readArms(PROJECT_ID)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'unmergedLocalBranchDelete "error" on an unmerged branch is refused, stores no arm and keeps an earlier one unchanged',
      async () => {
        await updatePreferencesFile((prefs) => ({
          ...prefs,
          deleteBranchOnArchive: true,
        }));
        const row = await createWorktree('removal/refused');
        git(checkoutOf(row), ['commit', '-q', '--allow-empty', '-m', 'wip']);
        const refused = {
          ok: false,
          message: expect.stringContaining(
            '“removal/refused” is not fully merged',
          ) as unknown,
        };

        expect(await arm(row, { unmergedLocalBranchDelete: 'error' })).toEqual(
          refused,
        );
        expect(await readArms(PROJECT_ID)).toEqual([]);

        await arm(row);
        const earlier = await readArms(PROJECT_ID);
        expect(earlier).toMatchObject([
          { state: 'awaiting-branch-confirmation' },
        ]);
        expect(await arm(row, { unmergedLocalBranchDelete: 'error' })).toEqual(
          refused,
        );
        expect(await readArms(PROJECT_ID)).toEqual(earlier);
        expect(await exists(checkoutOf(row))).toBe(true);
        expect(await archivedIds()).toEqual([]);
        expect(git(repo, ['branch', '--list', 'removal/refused'])).not.toBe('');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a malformed project ID is refused as an answer, not an internal error',
      async () => {
        const row = await createWorktree('removal/malformed');

        expect(await arm(row, { workspaceId: 'app_advisor' })).toEqual({
          ok: false,
          message: expect.stringContaining(
            'Auto-delete was not armed: projectId and worktreeId must be',
          ) as unknown,
        });
        expect(await exists(checkoutOf(row))).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('Archive on merge from the stored pull request state (CAN-10089)', () => {
    const CUTOFF = '2020-01-01T00:00:00.000Z';
    const headOf = (row: WorktreeData): string =>
      git(checkoutOf(row), ['rev-parse', 'HEAD']);
    const refresh = (
      row: WorktreeData,
      snapshot: Partial<Parameters<typeof armArchiveOnMerge>[0]> = {},
    ): Promise<boolean> =>
      armArchiveOnMerge({
        workspaceId: PROJECT_ID,
        worktreeId: row.uuid,
        state: 'merged',
        mergedHead: headOf(row),
        mergedAt: new Date().toISOString(),
        ...snapshot,
      });

    beforeEach(async () => {
      await archiveOnMergeStore.writeArchiveOnMerge(CUTOFF, []);
    });

    it(
      'arms a merge refused while its checkout was dirty on a later refresh, once',
      async () => {
        const row = await createWorktree('merge/later');
        const stray = path.join(checkoutOf(row), 'stray.txt');
        await writeFile(stray, 'wip');

        expect(await refresh(row)).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual([]);

        await rm(stray);
        expect(await refresh(row)).toBe(true);
        expect(await readArms(PROJECT_ID)).toMatchObject([
          { targetId: row.uuid, mode: 'delete', mergedHead: headOf(row) },
        ]);
        expect(
          (await listWorkEntryAutoDeleteSnapshots()).find(
            (snapshot) => snapshot.workspaceId === PROJECT_ID,
          )?.targets[row.uuid],
        ).toMatchObject({ mode: 'delete', origin: 'archive-on-merge' });
        expect(await refresh(row)).toBe(false);
        expect(await exists(checkoutOf(row))).toBe(true);

        const realSetTimeout = global.setTimeout;
        const realDateNow = Date.now.bind(Date);
        let offsetMs = 0;
        spies.push(
          jest
            .spyOn(Date, 'now')
            .mockImplementation(() => realDateNow() + offsetMs),
          jest
            .spyOn(global, 'setTimeout')
            .mockImplementation((handler, timeout, ...args) => {
              if (
                typeof handler === 'function' &&
                handler.name === 'run' &&
                typeof timeout === 'number'
              ) {
                offsetMs += timeout + 5;
                return realSetTimeout(handler, 1, ...args);
              }
              return realSetTimeout(handler, timeout, ...args);
            }),
        );
        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          while ((await readArms(PROJECT_ID)).length > 0)
            await new Promise((resolve) => realSetTimeout(resolve, 100));
        } finally {
          await scheduler.stop();
        }
        expect(await exists(checkoutOf(row))).toBe(false);
        const archived = (
          await listArchivedContainerManifests(PROJECT_ID)
        ).filter((manifest) => manifest.originalWorktree?.uuid === row.uuid);
        expect(archived).toHaveLength(1);
        expect(archived[0]?.lockedAt).toBeUndefined();
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'leaves an open pull request, a worktree created after its merge and a merge before the cutoff alone',
      async () => {
        const row = await createWorktree('merge/alone');

        expect(await refresh(row, { state: 'open' })).toBe(false);
        expect(await refresh(row, { mergedAt: '2020-06-01T00:00:00Z' })).toBe(
          false,
        );
        await archiveOnMergeStore.writeArchiveOnMerge(
          new Date(Date.now() + 60_000).toISOString(),
          [],
        );
        expect(await refresh(row)).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'leaves a merge seen while the setting was off alone after it is turned on',
      async () => {
        const row = await createWorktree('merge/setting-off');
        await updatePreferencesFile((prefs) => ({
          ...prefs,
          archiveOnMerge: false,
        }));
        expect(await refresh(row)).toBe(false);

        await updatePreferencesFile((prefs) => ({
          ...prefs,
          archiveOnMerge: true,
        }));
        expect(await refresh(row)).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'records nothing when the setting is unreadable, surfaces ArmPersistenceError on cutoff RPC failure, and arms on the next refresh',
      async () => {
        const row = await createWorktree('merge/setting-unreadable');
        const cutoffSpy = jest
          .spyOn(archiveOnMergeStore, 'readArchiveOnMerge')
          .mockRejectedValueOnce(new Error('daemon unavailable'));
        await expect(refresh(row)).rejects.toMatchObject({
          name: 'ArmPersistenceError',
        });
        cutoffSpy.mockRestore();

        let mode: 'reject' | 'unreadable' | 'ok' = 'reject';
        let schedulerStarted = false;
        let signalSchedulerRead: () => void = () => {};
        const schedulerRead = new Promise<void>((resolve) => {
          signalSchedulerRead = resolve;
        });
        const readPreferences = preferencesStore.readPreferencesFileDetailed;
        spies.push(
          jest
            .spyOn(preferencesStore, 'readPreferencesFileDetailed')
            .mockImplementation(() => {
              if (schedulerStarted) signalSchedulerRead();
              if (mode === 'reject')
                return Promise.reject(new Error('preferences unavailable'));
              if (mode === 'unreadable')
                return Promise.resolve({
                  authority: 'unreadable',
                  preferences: {
                    ...preferencesStore.DEFAULT_PREFERENCES,
                    archiveOnMerge: false,
                  },
                });
              return readPreferences();
            }),
        );

        expect(await refresh(row)).toBe(false);
        mode = 'unreadable';
        expect(await refresh(row)).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual([]);

        mode = 'ok';
        expect(await refresh(row)).toBe(true);
        expect(await readArms(PROJECT_ID)).toMatchObject([
          { targetId: row.uuid, mergedHead: headOf(row) },
        ]);

        mode = 'unreadable';
        const realSetTimeout = global.setTimeout;
        const realDateNow = Date.now.bind(Date);
        let offsetMs = 0;
        const functionName = (value: unknown): string | undefined =>
          typeof value === 'function' ? value.name : undefined;
        spies.push(
          jest
            .spyOn(Date, 'now')
            .mockImplementation(() => realDateNow() + offsetMs),
          jest
            .spyOn(global, 'setTimeout')
            .mockImplementation((handler, timeout, ...args) => {
              if (
                functionName(handler) === 'run' &&
                typeof timeout === 'number'
              ) {
                offsetMs += timeout + 5;
                return realSetTimeout(handler, 1, ...args);
              }
              return realSetTimeout(handler, timeout, ...args);
            }),
        );
        schedulerStarted = true;
        const scheduler = startWorkEntryAutoDeleteScheduler();
        try {
          await schedulerRead;
          expect(await readArms(PROJECT_ID)).toMatchObject([
            { targetId: row.uuid, mergedHead: headOf(row) },
          ]);
        } finally {
          await scheduler.stop();
        }
      },
      TEST_TIMEOUT_MS,
    );

    const runSchedulerUntil = async (
      done: () => Promise<boolean>,
    ): Promise<void> => {
      const realSetTimeout = global.setTimeout;
      const realSetInterval = global.setInterval;
      const realDateNow = Date.now.bind(Date);
      let offsetMs = 0;
      const isRun = (handler: unknown): boolean =>
        typeof handler === 'function' && handler.name === 'run';
      const timers = [
        jest
          .spyOn(Date, 'now')
          .mockImplementation(() => realDateNow() + offsetMs),
        jest
          .spyOn(global, 'setTimeout')
          .mockImplementation((handler, timeout, ...args) => {
            if (isRun(handler) && typeof timeout === 'number') {
              offsetMs += timeout + 5;
              return realSetTimeout(handler, 1, ...args);
            }
            return realSetTimeout(handler, timeout, ...args);
          }),
        jest
          .spyOn(global, 'setInterval')
          .mockImplementation((handler, timeout, ...args) =>
            realSetInterval(handler, isRun(handler) ? 250 : timeout, ...args),
          ),
      ];
      const scheduler = startWorkEntryAutoDeleteScheduler();
      try {
        while (!(await done()))
          await new Promise((resolve) => realSetTimeout(resolve, 100));
      } finally {
        await scheduler.stop();
        for (const timer of timers) timer.mockRestore();
      }
    };

    it(
      'keeps a merge arm whose check cannot be read, logs it once, and deletes once it reads (CAN-10420)',
      async () => {
        const row = await createWorktree('merge/unknown');
        expect(await refresh(row)).toBe(true);
        const checkout = checkoutOf(row);
        const mergedHead = headOf(row);
        let failing: 'head' | 'status' | 'setting' | undefined = 'head';
        const failed = { head: 0, status: 0, setting: 0 };
        const gitRead = gitModule.runGitStatusCoalesced;
        const readPreferences = preferencesStore.readPreferencesFileDetailed;
        const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
        spies.push(
          warn,
          jest
            .spyOn(gitModule, 'runGitStatusCoalesced')
            .mockImplementation((args, cwd, options) => {
              const read = args[0] === 'rev-parse' ? 'head' : 'status';
              if (cwd === checkout && failing === read) {
                failed[read] += 1;
                return Promise.reject(new Error('git timed out'));
              }
              return gitRead(args, cwd, options);
            }),
          jest
            .spyOn(preferencesStore, 'readPreferencesFileDetailed')
            .mockImplementation(() => {
              if (failing !== 'setting') return readPreferences();
              failed.setting += 1;
              return Promise.resolve({
                authority: 'unreadable',
                preferences: {
                  ...preferencesStore.DEFAULT_PREFERENCES,
                  archiveOnMerge: false,
                },
              });
            }),
        );
        const kept = async (): Promise<void> => {
          expect(await readArms(PROJECT_ID)).toMatchObject([
            { targetId: row.uuid, mergedHead },
          ]);
          expect(await exists(checkout)).toBe(true);
        };

        const logged = (reason: string): number =>
          warn.mock.calls.filter(([message]) => message.includes(reason))
            .length;
        const reasons = {
          head: 'Git could not read the checkout',
          status: 'Git could not read the checkout',
          setting: 'the Delete on merge setting could not be read',
        };
        for (const phase of ['head', 'status', 'setting'] as const) {
          failing = phase;
          let loggedAt: number | undefined;
          await runSchedulerUntil(async () => {
            if ((await readArms(PROJECT_ID)).length === 0) return true;
            if (loggedAt === undefined && logged(reasons[phase]) > 0)
              loggedAt = failed[phase];
            return loggedAt !== undefined && failed[phase] >= loggedAt + 3;
          });
          await kept();
        }
        failing = undefined;
        await runSchedulerUntil(
          async () => (await readArms(PROJECT_ID)).length === 0,
        );
        expect(await exists(checkout)).toBe(false);
        expect(
          (await listArchivedContainerManifests(PROJECT_ID)).filter(
            (manifest) => manifest.originalWorktree?.uuid === row.uuid,
          ),
        ).toHaveLength(1);
        expect(logged('Git could not read the checkout')).toBe(1);
        expect(logged('the Delete on merge setting could not be read')).toBe(1);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'drops a merge arm when HEAD moved or the setting is off, and deletes nothing (CAN-10420)',
      async () => {
        const moved = await createWorktree('merge/moved');
        expect(await refresh(moved)).toBe(true);
        git(checkoutOf(moved), ['commit', '-q', '--allow-empty', '-m', 'next']);
        await runSchedulerUntil(
          async () => (await readArms(PROJECT_ID)).length === 0,
        );
        expect(await exists(checkoutOf(moved))).toBe(true);

        const off = await createWorktree('merge/off');
        expect(await refresh(off)).toBe(true);
        await updatePreferencesFile((prefs) => ({
          ...prefs,
          archiveOnMerge: false,
        }));
        try {
          await runSchedulerUntil(
            async () => (await readArms(PROJECT_ID)).length === 0,
          );
          expect(await exists(checkoutOf(off))).toBe(true);
        } finally {
          await updatePreferencesFile((prefs) => ({
            ...prefs,
            archiveOnMerge: true,
          }));
        }
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'restarts unreadable records with a later cutoff instead of arming',
      async () => {
        const row = await createWorktree('merge/unreadable');
        const mergedAt = new Date().toISOString();
        await writeFile(getArchiveOnMergeFilePath(), '{ not json');

        expect(await refresh(row, { mergedAt })).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual([]);
        const restarted = await archiveOnMergeStore.readArchiveOnMerge();
        expect(restarted?.handled).toEqual([]);
        expect(await refresh(row, { mergedAt })).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'repeats a lost record-and-arm reply with the same merge key and arms once',
      async () => {
        const row = await createWorktree('merge/lost-reply');
        const record = archiveOnMergeStore.recordMergeAndArm;
        const keys: string[] = [];
        spies.push(
          jest
            .spyOn(archiveOnMergeStore, 'recordMergeAndArm')
            .mockImplementation(async (request) => {
              keys.push(request.mergeKey);
              const result = await record(request);
              if (keys.length === 1) throw new Error('reply lost');
              return result;
            }),
        );

        expect(await refresh(row)).toBe(true);
        expect(keys).toHaveLength(2);
        expect(new Set(keys).size).toBe(1);
        expect(await readArms(PROJECT_ID)).toMatchObject([
          { targetId: row.uuid, mergedHead: headOf(row) },
        ]);
        expect(
          (await archiveOnMergeStore.readArchiveOnMerge())?.handled,
        ).toEqual(keys.slice(0, 1));
        expect(await refresh(row)).toBe(false);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'does not arm the same merge again after the user turns it off',
      async () => {
        const row = await createWorktree('merge/disarmed');

        expect(await refresh(row)).toBe(true);
        expect(
          await disarmWorkEntryAutoDeleteByUser({
            workspaceId: PROJECT_ID,
            targetId: row.uuid,
          }),
        ).toBe(true);
        expect(await refresh(row)).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      "leaves an agent's arm in charge, so turning it off isn't undone by the merge",
      async () => {
        const row = await createWorktree('merge/agent');
        const busy = jest
          .spyOn(autoArchive, 'workspaceTargetBusyReasons')
          .mockResolvedValue(['agent']);
        spies.push(busy);
        const agent = {
          workspaceId: PROJECT_ID,
          targetId: row.uuid,
          chatId: 'orchestrator-chat',
          chatScope: { projectId: 'app-advisor', worktreeId: 'entry' },
        };
        expect(
          await setWorkEntryAutoDeleteFromAgent({
            ...agent,
            enabled: true,
            archive: true,
          }),
        ).toMatchObject({ ok: true });
        busy.mockRestore();
        const armed = await readArms(PROJECT_ID);

        expect(await refresh(row)).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual(armed);

        expect(
          await setWorkEntryAutoDeleteFromAgent({ ...agent, enabled: false }),
        ).toMatchObject({ ok: true });
        expect(await refresh(row)).toBe(false);
        expect(await readArms(PROJECT_ID)).toEqual([]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'replaces the arm of an earlier merge when a later merge lands at a new head',
      async () => {
        const row = await createWorktree('merge/again');

        expect(await refresh(row)).toBe(true);
        git(checkoutOf(row), ['commit', '-q', '--allow-empty', '-m', 'next']);
        expect(await refresh(row)).toBe(true);
        expect(await readArms(PROJECT_ID)).toMatchObject([
          { targetId: row.uuid, mergedHead: headOf(row) },
        ]);
      },
      TEST_TIMEOUT_MS,
    );
  });

  describe('a second removal after a stop once the archive was written', () => {
    const service = installServiceChats();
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
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
        ...(kind === 'Delete'
          ? { deleteWithoutRetentionIfMissing: true }
          : { lockAfterArchive: true }),
        runTeardown: true,
      });
    const sourceFiles = (row: WorktreeData): string =>
      getWorktreeAttachmentsDir(PROJECT_ID, row.uuid);
    const keptFiles = (row: WorktreeData): string =>
      getArchivedContainerAttachmentsDir(PROJECT_ID, row.uuid);
    const sourcePlans = (row: WorktreeData): string =>
      trackedPlansFileUnder(getDataDir(), PROJECT_ID, row.uuid);
    const keptPlans = async (row: WorktreeData): Promise<string> =>
      readFile(
        getArchivedContainerTrackedPlansPath(PROJECT_ID, row.uuid),
        'utf8',
      );
    const plan = (row: WorktreeData, id: string, content: string): unknown => ({
      id,
      projectId: PROJECT_ID,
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
      spies.push(
        jest
          .spyOn(planPersistence, 'deleteTrackedPlansForWorktree')
          .mockImplementation((projectId, worktreeId) =>
            rm(trackedPlansFileUnder(getDataDir(), projectId, worktreeId), {
              force: true,
            }),
          ),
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
    async function refusedAndKept(row: WorktreeData): Promise<void> {
      expect(await rejectionOf(order(row))).toContain(NOT_ADDED);
      expect(
        await readFile(path.join(sourceFiles(row), 'new.txt'), 'utf8'),
      ).toBe('NEW FILE');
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
        expect(
          await readFile(path.join(keptFiles(row), 'new.txt'), 'utf8'),
        ).toBe('NEW FILE');
        expect(await keptPlans(row)).toContain('NEW PLAN');
        expect(await rowIds()).not.toContain(row.uuid);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a Delete after a stop puts the new attachment and plan into the archive before it cleans the source',
      async () => {
        const row = await stopped('stopped/delete', 'at the wipe of the chats');
        await put(row, 'new.txt', 'NEW FILE', [
          plan(row, 'plan-new', 'NEW PLAN'),
        ]);
        await expect(order(row, 'Delete')).resolves.toMatchObject({
          success: true,
        });
        await settleDetachedWork();
        expect(
          await readFile(path.join(keptFiles(row), 'new.txt'), 'utf8'),
        ).toBe('NEW FILE');
        expect(await keptPlans(row)).toContain('NEW PLAN');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps both copies of an attachment and a plan whose content changed after the stop, and the archive ones stay as they were',
      async () => {
        const row = await stopped(
          'stopped/changed',
          'at the wipe of the chats',
          (row) =>
            put(row, 'notes.txt', 'OLD FILE', [
              plan(row, 'plan-kept', 'OLD PLAN'),
            ]),
        );
        await put(row, 'notes.txt', 'NEW FILE', [
          plan(row, 'plan-kept', 'NEW PLAN'),
        ]);
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        const names = await readdir(keptFiles(row));
        expect(
          await readFile(path.join(keptFiles(row), 'notes.txt'), 'utf8'),
        ).toBe('OLD FILE');
        const copy = names.find((name) =>
          /^notes-[0-9a-f]{8}\.txt$/.test(name),
        );
        expect(
          copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
        ).toBe('NEW FILE');
        const plans = await keptPlans(row);
        expect([
          plans.includes('OLD PLAN'),
          plans.includes('NEW PLAN'),
        ]).toEqual([true, true]);
        expect(plans).toMatch(/"id":"plan-kept-[0-9a-f]{8}"/);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'adds each attachment and plan once when a second try stops between its copy and its clean-up',
      async () => {
        const row = await stopped('stopped/twice', 'at the wipe of the chats');
        await put(row, 'new.txt', 'NEW FILE', [
          plan(row, 'plan-new', 'NEW PLAN'),
        ]);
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
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      'the copy fails',
      'the attachments cannot be listed',
      'a subfolder disappears while the attachments are listed',
      'an attachment changes between its hash and its copy',
      'the plans file cannot be read',
    ])(
      'refuses with a text and removes nothing when %s',
      async (fault) => {
        const row = await stopped(
          `stopped/fault-${fault.length}`,
          'at the wipe of the chats',
          (row) =>
            put(row, 'old.txt', 'OLD FILE', [
              plan(row, 'plan-old', 'OLD PLAN'),
            ]),
        );
        await put(row, 'new.txt', 'NEW FILE', [
          plan(row, 'plan-new', 'NEW PLAN'),
        ]);
        await writeFile(path.join(sourceFiles(row), 'old.txt'), 'CHANGED FILE');
        const { readdir: list, copyFile: copy, readFile: read } = fsPromises;
        if (fault === 'the copy fails')
          spies.push(
            jest
              .spyOn(fsPromises, 'copyFile')
              .mockImplementation(async (...args: Parameters<typeof copy>) => {
                const [, target] = args;
                if (typeof target === 'string' && target.endsWith('.adding'))
                  throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
                return copy(...args);
              }),
          );
        if (fault === 'an attachment changes between its hash and its copy')
          spies.push(
            jest
              .spyOn(fsPromises, 'copyFile')
              .mockImplementation(async (...args: Parameters<typeof copy>) => {
                const [source, target] = args;
                if (typeof target === 'string' && target.endsWith('.adding'))
                  await writeFile(source, 'HALF OF A LATER FILE');
                return copy(...args);
              }),
          );
        if (fault === 'a subfolder disappears while the attachments are listed')
          spies.push(
            jest
              .spyOn(fsPromises, 'readdir')
              .mockImplementation(async (...args: Parameters<typeof list>) => {
                if (args[0] === sourceFiles(row))
                  throw Object.assign(new Error('ENOENT'), {
                    code: 'ENOENT',
                    path: path.join(sourceFiles(row), 'gone'),
                  });
                return list(...args);
              }),
          );
        if (fault === 'the attachments cannot be listed')
          spies.push(
            jest
              .spyOn(fsPromises, 'readdir')
              .mockImplementation(async (...args: Parameters<typeof list>) => {
                if (args[0] === sourceFiles(row))
                  throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
                return list(...args);
              }),
          );
        if (fault === 'the plans file cannot be read')
          spies.push(
            jest
              .spyOn(fsPromises, 'readFile')
              .mockImplementation(async (...args: Parameters<typeof read>) => {
                if (args[0] === sourcePlans(row) && args[1] === undefined)
                  throw Object.assign(new Error('EIO'), { code: 'EIO' });
                return read(...args);
              }),
          );
        await refusedAndKept(row);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'Finish archive answers that the newest attachments and plans were not saved, and removes nothing',
      async () => {
        const row = await stopped(
          'stopped/finish-fault',
          'at the wipe of the chats',
          (row) =>
            put(row, 'old.txt', 'OLD FILE', [
              plan(row, 'plan-old', 'OLD PLAN'),
            ]),
        );
        await put(row, 'new.txt', 'NEW FILE', [
          plan(row, 'plan-new', 'NEW PLAN'),
        ]);
        await writeFile(path.join(sourceFiles(row), 'old.txt'), 'CHANGED FILE');
        const { copyFile: copy } = fsPromises;
        spies.push(
          jest
            .spyOn(fsPromises, 'copyFile')
            .mockImplementation((...args: Parameters<typeof copy>) => {
              const [, target] = args;
              if (typeof target === 'string' && target.endsWith('.adding'))
                return Promise.reject(
                  Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }),
                );
              return copy(...args);
            }),
        );
        const [entry] = (
          await listWorktreeRecovery({ workspaceId: PROJECT_ID })
        ).entries;
        if (!entry?.diagnosis) throw new Error('Expected a record to finish');
        const { operationId, revision } = entry.diagnosis;
        expect(
          await finishWorktreeRecovery({
            workspaceId: PROJECT_ID,
            operationId,
            revision,
          }),
        ).toEqual({ status: 'refused', check: 'payload-not-saved' });
        expect(
          await readFile(path.join(sourceFiles(row), 'old.txt'), 'utf8'),
        ).toBe('CHANGED FILE');
        expect(await readFile(sourcePlans(row), 'utf8')).toContain('NEW PLAN');
        expect(await rowIds()).toContain(row.uuid);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'a first Archive keeps an attachment that cannot be read whole at once',
      async () => {
        const row = await createWorktree('stopped/large');
        await put(row, 'large.bin', 'LARGE FILE', []);
        const { readFile: read } = fsPromises;
        const whole = jest
          .spyOn(fsPromises, 'readFile')
          .mockImplementation(async (...args: Parameters<typeof read>) => {
            const [target] = args;
            if (typeof target === 'string' && target.endsWith('large.bin'))
              throw Object.assign(new RangeError('File size is over 2 GiB'), {
                code: 'ERR_FS_FILE_TOO_LARGE',
              });
            return read(...args);
          });
        spies.push(whole);
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        whole.mockRestore();
        expect(
          await readFile(path.join(keptFiles(row), 'large.bin'), 'utf8'),
        ).toBe('LARGE FILE');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'adds a new and a changed attachment whose names have 255 bytes',
      async () => {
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
        const copy = names.find((name) =>
          name.startsWith(`${'é'.repeat(121)}-`),
        );
        expect([names.includes(fresh), names.includes(changed)]).toEqual([
          true,
          true,
        ]);
        expect(copy && Buffer.byteLength(copy)).toBe(255);
        expect(
          copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
        ).toBe('NEW FILE');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'adds a new and a changed attachment in a subfolder',
      async () => {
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
        expect(
          copy && (await kept(path.join('watcher-output', 'w1', copy))),
        ).toBe('NEW LOG');
        const large = (
          await readdir(path.join(keptFiles(row), 'watcher-output', 'w3'))
        ).find((name) => /^attempt-1-[0-9a-f]{8}\.log$/.test(name));
        expect([
          (await kept(log('w3'))).slice(-2),
          large &&
            (await kept(path.join('watcher-output', 'w3', large))).slice(-2),
        ]).toEqual(['xA', 'xB']);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'adds a write-protected attachment after a stop with its bytes',
      async () => {
        const row = await stopped(
          'stopped/read-only',
          'at the wipe of the chats',
          (row) => put(row, 'locked.txt', 'OLD FILE', []),
        );
        await put(row, 'locked.txt', 'LOCKED FILE', []);
        await fsPromises.chmod(
          path.join(sourceFiles(row), 'locked.txt'),
          0o444,
        );
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        const copy = (await readdir(keptFiles(row))).find((name) =>
          /^locked-[0-9a-f]{8}\.txt$/.test(name),
        );
        expect([
          await readFile(path.join(keptFiles(row), 'locked.txt'), 'utf8'),
          copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
        ]).toEqual(['OLD FILE', 'LOCKED FILE']);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'finishes at the next try after a stopped copy, and a restore shows no file of that copy',
      async () => {
        const row = await stopped(
          'stopped/copy-stopped',
          'at the wipe of the chats',
          (row) => put(row, 'new.txt', 'OLD FILE', []),
        );
        await put(row, 'new.txt', 'NEW FILE', []);
        const { copyFile: copy } = fsPromises;
        let stops = 1;
        const stop = jest
          .spyOn(fsPromises, 'copyFile')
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
        spies.push(stop);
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
        const restored = await restoreArchivedContainer(PROJECT_ID, row.uuid);
        const names = await readdir(
          getWorktreeAttachmentsDir(
            PROJECT_ID,
            restored.restoredWorktreeId ?? '',
          ),
          { recursive: true },
        );
        expect(names.filter((name) => name.endsWith('.adding'))).toEqual([]);
        expect(names).toContain('new.txt');
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      'at the last moment before the data hold',
      'after the data hold and before the compare',
    ] as const)(
      'a plan saved during a first archive %s is in the archive or meets the hold, and the plan from before stays',
      async (moment) => {
        spies.push(
          jest
            .spyOn(planPersistence, 'deleteTrackedPlansForWorktree')
            .mockImplementation((projectId, worktreeId) =>
              rm(trackedPlansFileUnder(getDataDir(), projectId, worktreeId), {
                force: true,
              }),
            ),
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
              copiedAtHold = await keptPlans(row).then(
                (text) => text.includes('PLAN BEFORE'),
                () => false,
              );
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
        spies.push(
          jest
            .spyOn(archivedContainers, 'addMissingToArchive')
            .mockImplementation((...args: Parameters<typeof add>) => {
              events.push('compare');
              return add(...args);
            }),
        );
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
        ]).toEqual([
          true,
          moment === 'at the last moment before the data hold',
        ]);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps a different file that has the name of the copy, and adds the new attachment at the next free name',
      async () => {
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps a link under the name of the copy, also one that points to nothing, and adds the new attachment at the next free name',
      async () => {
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
          await fsPromises.readlink(kept(`notes-${tag}.txt`)),
          await fsPromises.readlink(kept(`notes-${tag}-2.txt`)),
          await readFile(kept(`notes-${tag}-3.txt`), 'utf8'),
        ]).toEqual([live, gone, 'NEW FILE']);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'adds a new plan whose ID is empty',
      async () => {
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps a different plan that has the ID of the copy, and adds the changed plan at the next free ID',
      async () => {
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
        await writeJson(
          getArchivedContainerTrackedPlansPath(PROJECT_ID, row.uuid),
          {
            version: 1,
            plans: [
              plan(row, 'plan-kept', 'OLD PLAN'),
              plan(row, `plan-kept-${tag}`, 'OTHER PLAN'),
            ],
          },
        );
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'refuses when the service cannot confirm the data hold, removes nothing, and the next try goes on',
      async () => {
        const row = await stopped(
          'stopped/no-hold',
          'at the wipe of the chats',
          (row) =>
            put(row, 'notes.txt', 'OLD FILE', [
              plan(row, 'plan-old', 'OLD PLAN'),
            ]),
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'adds a changed attachment and plan once over three tries, two of them stopped',
      async () => {
        const row = await stopped(
          'stopped/three-tries',
          'at the wipe of the chats',
          (row) =>
            put(row, 'notes.txt', 'OLD FILE', [
              plan(row, 'plan-kept', 'OLD PLAN'),
            ]),
        );
        await put(row, 'notes.txt', 'NEW FILE', [
          plan(row, 'plan-kept', 'NEW PLAN'),
        ]);
        for (let tries = 0; tries < 2; tries += 1) {
          const stop = await stopAt('at the wipe of the chats');
          await rejectionOf(order(row));
          await settleDetachedWork();
          expect(stop).toHaveBeenCalled();
          stop.mockRestore();
        }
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps a half copy that a stopped try left in the archive, and adds the whole attachment beside it',
      async () => {
        const row = await stopped(
          'stopped/half-copy',
          'at the wipe of the chats',
          (row) => put(row, 'image.png', 'WHOLE IMAGE', []),
        );
        await writeFile(path.join(keptFiles(row), 'image.png'), 'WHOLE');
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        const names = await readdir(keptFiles(row));
        const copy = names.find((name) =>
          /^image-[0-9a-f]{8}\.png$/.test(name),
        );
        expect([
          await readFile(path.join(keptFiles(row), 'image.png'), 'utf8'),
          copy && (await readFile(path.join(keptFiles(row), copy), 'utf8')),
        ]).toEqual(['WHOLE', 'WHOLE IMAGE']);
      },
      TEST_TIMEOUT_MS,
    );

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
          const [entry] = (
            await listWorktreeRecovery({ workspaceId: PROJECT_ID })
          ).entries;
          if (!entry?.diagnosis) throw new Error('Expected a record to finish');
          const { operationId, revision } = entry.diagnosis;
          const result = await finishWorktreeRecovery({
            workspaceId: PROJECT_ID,
            operationId,
            revision,
          });
          expect(result.status).not.toMatch(/^(refused|interrupted)$/);
          return result;
        },
        'Auto Delete': async (row: WorktreeData): Promise<unknown> => {
          const chats = path.dirname(
            path.dirname(getWorkspaceChatTabsFilePath(PROJECT_ID, row.uuid)),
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
            { projectId: PROJECT_ID, worktreeId: row.uuid },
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
            (await readArchivedContainerChats(PROJECT_ID, row.uuid)).tabs.map(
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
        TEST_TIMEOUT_MS,
      );
    });

    describe('when the two plans files differ and one cannot be read', () => {
      beforeEach(() => {
        spies.push(
          jest
            .spyOn(ledgerLifecycle, 'recordLedgerRestoreIntent')
            .mockResolvedValue('recorded'),
        );
      });

      const plansFile = (
        row: WorktreeData,
        content: string,
        form: 'good' | 'newer' | 'cut' = 'newer',
      ): string => {
        const text = JSON.stringify({
          version: 1,
          plans: [plan(row, 'plan-kept', content)],
        });
        if (form === 'good') return text;
        return form === 'cut'
          ? text.slice(0, -20)
          : text.replace('"source":"claude"', '"source":"a-later-source"');
      };
      const stoppedWith = async (
        branch: string,
        form?: 'good' | 'newer',
      ): Promise<WorktreeData> =>
        stopped(branch, 'at the wipe of the chats', async (row) => {
          await put(row, 'notes.txt', 'NOTES', []);
          await writeFile(sourcePlans(row), plansFile(row, 'OLD PLAN', form));
        });
      const textsIn = async (
        folder: string,
      ): Promise<Record<string, string>> => {
        const texts: Record<string, string> = {};
        for (const name of await readdir(folder))
          texts[name] = await readFile(path.join(folder, name), 'utf8');
        return texts;
      };

      it.each<[string, 'good' | 'newer', 'good' | 'newer' | 'cut']>([
        ['the one of the worktree', 'good', 'cut'],
        ['the saved one', 'newer', 'good'],
        ['each of them', 'newer', 'newer'],
      ])(
        'the archive ends with both files byte for byte, and a restore brings them, when %s cannot be read',
        async (_, savedForm, laterForm) => {
          const row = await stoppedWith(
            `stopped/unread-${savedForm}-${laterForm}`,
            savedForm,
          );
          const saved = plansFile(row, 'OLD PLAN', savedForm);
          const later = plansFile(row, 'NEW PLAN', laterForm);
          await writeFile(sourcePlans(row), later);
          await expect(order(row)).resolves.toMatchObject({ success: true });
          await settleDetachedWork();
          expect(await rowIds()).not.toContain(row.uuid);
          expect(await keptPlans(row)).toBe(saved);
          const kept = { 'notes.txt': 'NOTES', 'later-plans-1.json': later };
          expect(await textsIn(keptFiles(row))).toEqual(kept);

          const { restoredWorktreeId, warnings } =
            await restoreArchivedContainer(PROJECT_ID, row.uuid);
          await settleDetachedWork();
          if (!restoredWorktreeId)
            throw new Error('Expected the restored worktree');
          const unread = `unread-plans-${row.uuid.slice(0, 8)}.json`;
          const savedIsGood = savedForm === 'good';
          expect(
            await textsIn(
              getWorktreeAttachmentsDir(PROJECT_ID, restoredWorktreeId),
            ),
          ).toEqual(savedIsGood ? kept : { ...kept, [unread]: saved });
          expect(
            (
              await planPersistence.listTrackedPlans(
                PROJECT_ID,
                restoredWorktreeId,
              )
            ).map(({ content }) => content),
          ).toEqual(savedIsGood ? ['OLD PLAN'] : []);
          expect(warnings.filter((text) => text.includes('plan'))).toEqual(
            savedIsGood
              ? []
              : [
                  `Couldn't bring back the saved plans. See ${unread} and any later-plans files in the attachments.`,
                ],
          );
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'three tries with the same plans file, two of them stopped, make one later-plans-1.json',
        async () => {
          const row = await stoppedWith('stopped/unread-three-tries');
          const later = plansFile(row, 'NEW PLAN');
          await writeFile(sourcePlans(row), later);
          for (let tries = 0; tries < 2; tries += 1) {
            const stop = await stopAt('at the wipe of the chats');
            await rejectionOf(order(row));
            await settleDetachedWork();
            expect(stop).toHaveBeenCalled();
            stop.mockRestore();
          }
          await expect(order(row)).resolves.toMatchObject({ success: true });
          await settleDetachedWork();
          expect(await textsIn(keptFiles(row))).toEqual({
            'notes.txt': 'NOTES',
            'later-plans-1.json': later,
          });
        },
        TEST_TIMEOUT_MS,
      );

      it(
        'a file with other content, a link and a large file under the names stay, and the plans file gets the next free name',
        async () => {
          const row = await stoppedWith('stopped/unread-taken-names');
          const later = plansFile(row, 'NEW PLAN');
          await writeFile(sourcePlans(row), later);
          const kept = (n: number): string =>
            path.join(keptFiles(row), `later-plans-${n}.json`);
          const other = plansFile(row, 'OUR PLAN');
          expect(other).toHaveLength(later.length);
          await writeFile(kept(1), other);
          await symlink(sourcePlans(row), kept(2));
          await writeFile(kept(3), 'LARGE FILE');
          const { readFile: read } = fsPromises;
          const whole = jest
            .spyOn(fsPromises, 'readFile')
            .mockImplementation(async (...args: Parameters<typeof read>) => {
              if (args[0] === kept(3))
                throw Object.assign(new RangeError('File size is over 2 GiB'), {
                  code: 'ERR_FS_FILE_TOO_LARGE',
                });
              return read(...args);
            });
          spies.push(whole);
          await expect(order(row)).resolves.toMatchObject({ success: true });
          await settleDetachedWork();
          whole.mockRestore();
          expect([
            await readFile(kept(1), 'utf8'),
            await fsPromises.readlink(kept(2)),
            await readFile(kept(3), 'utf8'),
            await readFile(kept(4), 'utf8'),
          ]).toEqual([other, sourcePlans(row), 'LARGE FILE', later]);
        },
        TEST_TIMEOUT_MS,
      );
    });

    it(
      'CONTROL: an ordinary finish after a stop, with nothing new at the source, leaves the names and bytes of the archive as they were',
      async () => {
        const row = await stopped(
          'stopped/ordinary',
          'at the wipe of the chats',
          (row) =>
            put(row, 'notes.txt', 'OLD FILE', [
              plan(row, 'plan-kept', 'OLD PLAN'),
            ]),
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
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'CONTROL: the start of the app leaves a stopped removal alone, with its new attachment and plan at the source',
      async () => {
        const row = await stopped(
          'stopped/boot',
          'at the wipe of the chats, checkout missing before',
        );
        await put(row, 'new.txt', 'NEW FILE', [
          plan(row, 'plan-new', 'NEW PLAN'),
        ]);
        const { reconcileGitPendingWorktrees } =
          await import('../worktree-boot-recovery');
        await reconcileGitPendingWorktrees();
        await settleDetachedWork();
        expect(
          await readFile(path.join(sourceFiles(row), 'new.txt'), 'utf8'),
        ).toBe('NEW FILE');
        expect(await readFile(sourcePlans(row), 'utf8')).toContain('NEW PLAN');
        expect(await rowIds()).toContain(row.uuid);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'CONTROL: a first Archive with a damaged plans file archives its bytes as they are',
      async () => {
        spies.push(
          jest
            .spyOn(planPersistence, 'deleteTrackedPlansForWorktree')
            .mockImplementation((projectId, worktreeId) =>
              rm(trackedPlansFileUnder(getDataDir(), projectId, worktreeId), {
                force: true,
              }),
            ),
        );
        const row = await createWorktree('stopped/damaged-plans');
        await mkdir(path.dirname(sourcePlans(row)), { recursive: true });
        await writeFile(sourcePlans(row), '{"version":1,"plans":[{"DAMAGED');
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        expect(await keptPlans(row)).toBe('{"version":1,"plans":[{"DAMAGED');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'CONTROL: a first Archive with a link among the attachments keeps the same link',
      async () => {
        const row = await createWorktree('stopped/link');
        await mkdir(sourceFiles(row), { recursive: true });
        await writeFile(path.join(sourceFiles(row), 'target.txt'), 'TARGET');
        await symlink('target.txt', path.join(sourceFiles(row), 'link.txt'));
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        expect(
          await fsPromises.readlink(path.join(keptFiles(row), 'link.txt')),
        ).toBe('target.txt');
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'CONTROL: a first Archive keeps its attachments and plans as before',
      async () => {
        const row = await createWorktree('stopped/control');
        await put(row, 'new.txt', 'NEW FILE', [
          plan(row, 'plan-new', 'NEW PLAN'),
        ]);
        await expect(order(row)).resolves.toMatchObject({ success: true });
        await settleDetachedWork();
        expect(await readdir(keptFiles(row))).toEqual(['new.txt']);
        expect(await keptPlans(row)).toContain('NEW PLAN');
      },
      TEST_TIMEOUT_MS,
    );
  });
});

describe('chat watchers on an idle chat and an armed worktree (CAN-10089)', () => {
  const HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();
  const watcher = (
    overrides: Partial<AppAdvisorWatcherSummary> = {},
  ): AppAdvisorWatcherSummary => ({
    id: 'watcher',
    trigger: 'worktree_chat_completion',
    status: 'active',
    label: 'Coder phase done',
    target: {
      kind: 'worktree_chat',
      projectId: 'canopy',
      worktreeId: 'catfish',
      chatId: 'coder',
    },
    destination: {
      projectId: 'app-advisor',
      worktreeId: 'entry',
      chatId: 'orchestrator',
    },
    createdAt: HOUR_AGO,
    updatedAt: HOUR_AGO,
    ...overrides,
  });
  const keysOf = (
    rows: AppAdvisorWatcherSummary[],
    live: string[] = [],
  ): string[] =>
    [
      ...autoArchive.collectWatcherTargetKeys(rows, new Map(), {
        live: new Set(live),
        now: Date.now(),
      }),
    ].sort();
  const TARGET = 'canopy\0catfish';
  const DESTINATION = 'app-advisor\0entry';

  it('an idle chat no longer holds its target; its destination still is', () => {
    expect(keysOf([watcher()])).toEqual([DESTINATION]);
    expect(
      [...autoArchive.collectWatcherTargetKeys([watcher()], new Map())].sort(),
    ).toEqual([DESTINATION, TARGET]);
  });

  it('a live chat, a watcher changed in the last 10 minutes, a firing one and other kinds still hold', () => {
    expect(keysOf([watcher()], ['canopy\0coder'])).toContain(TARGET);
    expect(
      keysOf([watcher({ updatedAt: new Date().toISOString() })]),
    ).toContain(TARGET);
    expect(keysOf([watcher({ status: 'firing' })])).toContain(TARGET);
    expect(
      keysOf([
        watcher({
          trigger: 'worktree_pipeline_completion',
          target: {
            kind: 'worktree_pipeline',
            projectId: 'canopy',
            worktreeId: 'catfish',
          },
        }),
      ]),
    ).toContain(TARGET);
  });

  it('an arm waits for it no longer; inactivity still does', async () => {
    const candidate: autoArchive.AutoArchiveCandidate = {
      surface: 'single-repo',
      workspaceId: 'canopy',
      workspaceName: 'Canopy',
      targetId: 'catfish',
      targetName: 'catfish',
      createdAt: HOUR_AGO,
      inactivityDays: 0,
    };
    const deps: Parameters<typeof autoArchive.workspaceTargetBusyReasons>[1] = {
      listWatchers: () => Promise.resolve([watcher()]),
      listAutomations: () =>
        Promise.resolve({ activities: [], recentRuns: [] }),
      isRuntimeBusy: () => Promise.resolve(false),
      listWorkEntryChatSummaries: () => Promise.resolve([]),
    };

    expect(
      await autoArchive.workspaceTargetBusyReasons(
        candidate,
        deps,
        undefined,
        false,
      ),
    ).toEqual([]);
    expect(
      await autoArchive.workspaceTargetBusyReasons(candidate, deps),
    ).toEqual(['watcher']);
  });
});

describe('archive confirmed for a branch (CAN-9079)', () => {
  const handlers = new Map<string, Handler>();
  const event = {
    sender: { isDestroyed: (): boolean => false, send: (): void => {} },
  } as unknown as IpcMainInvokeEvent;
  let root: string;
  let repo: string;
  let originalDataDir: string | undefined;
  let uninstallRowSource: () => void;
  let closeW5Store: (() => Promise<void>) | undefined;
  let runtime: DesktopCanopyDispatcher;

  beforeAll(async () => {
    uninstallRowSource = installDesktopWorktreeRowSource();
    root = await mkdtemp(path.join(FIXTURE_PARENT, 'canopy-archive-branch-'));
    await mkdir(path.join(root, 'repos'), { recursive: true });
    repo = createRepository(path.join(root, 'repos'));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    uninstallRowSource();
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = await mkdtemp(path.join(root, 'data-'));
    await writeJson(getWorkspaceIndexFilePath(), {
      version: 1,
      workspaces: [
        {
          id: PROJECT,
          name: 'App',
          type: 'single-repo',
          color: 'blue',
          collapsed: false,
          order: 0,
        },
      ],
    });
    await writeJson(getWorkspaceConfigPath(PROJECT), {
      version: 1,
      type: 'single-repo',
      repoPath: repo,
    });
    closeW5Store = await installRoutedW5GoldenStore();
    handlers.clear();
    jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
      handlers.set(channel, handler as Handler);
    });
    runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
    registerWorktreeHandlers(() => null, {
      dispatcher: runtime,
      resolveCaller: (): CanopyCallerDescriptor => LOCAL_USER,
    });
  }, TEST_TIMEOUT_MS);

  beforeEach(async () => {
    const { createChatScopeDeletion, setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    const { createChatScopeRoute } =
      await import('../../canopy-runtime/daemon-chat-scope-route');
    const { stubDaemonChatScopeWrite } =
      await import('../../__tests__/helpers/chat-state-service-fixture');
    const { refreshWorkspaceRegistries } = await import('../sidebar-items');
    setChatScopeDeletionForTests(
      createChatScopeDeletion({
        route: () =>
          createChatScopeRoute({
            route: () => 'daemon',
            workspaceType: () => 'single-repo',
            registryComplete: () => true,
            hasCodeReviewRow: () => false,
            daemon: stubDaemonChatScopeWrite,
          }),
        revokeScopeSecrets: () => Promise.resolve(),
      }),
    );
    await refreshWorkspaceRegistries();
  });

  afterEach(async () => {
    const { setChatScopeDeletionForTests } =
      await import('../../canopy-runtime/daemon-chat-scope-queue-deletion');
    setChatScopeDeletionForTests();
  });

  afterEach(async () => {
    await settleDetachedWork();
    await runtime.shutdown();
    await closeW5Store?.();
    jest.restoreAllMocks();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
  }, TEST_TIMEOUT_MS);

  function invoke(channel: string, request: unknown): Promise<unknown> {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`${channel} is unregistered`);
    return Promise.resolve(handler(event, request));
  }

  async function renamedAfterConfirm(
    branchName: string,
    renamed: string,
  ): Promise<WorktreeData> {
    const created = (await invoke(IPC_CHANNELS.worktreeCreate, {
      projectId: PROJECT,
      branchName,
    })) as { id: string };
    await settleDetachedWork();
    const row = await rowOf(created.id);
    git(getWorktreeDir(PROJECT, row.uuid), ['branch', '-m', renamed]);
    return row;
  }

  function archiveConfirmed(
    row: WorktreeData,
    expectedBranchName: string,
    deleteBranch: boolean,
    typedRefusal?: true,
  ): Promise<unknown> {
    return invoke(IPC_CHANNELS.worktreeArchive, {
      projectId: PROJECT,
      worktreeId: row.uuid,
      expectedCreatedAt: row.createdAt,
      expectedBranchName,
      deleteBranch,
      ...(typedRefusal ? { typedRefusal } : {}),
    });
  }

  it(
    'a branch renamed since confirmation refuses as a typed external error, not a defect',
    async () => {
      const row = await renamedAfterConfirm('archive/old', 'archive/new');
      expect(
        await refusalOf(archiveConfirmed(row, 'archive/old', false)),
      ).toMatchObject({
        code: 'external.worktree_branch_changed',
        kind: 'external',
      });
      expect(
        await refusalOf(archiveConfirmed(row, 'archive/old', false, true)),
      ).toMatchObject({ code: 'external.worktree_branch_changed' });
    },
    TEST_TIMEOUT_MS,
  );

  describe('a refused order that asks for a typed answer', () => {
    const releasedBuild = (): void => {
      jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
    };
    const { title } = getAppErrorDefinition('app.unexpected').copy;
    const expectOwnWords = (answer: unknown): void => {
      const shown = archiveRefusalOutcome(answer);
      expect(shown?.kind).toBe('fail');
      expect([
        title,
        archiveRefusalOutcome({ refusal: {} })?.message,
      ]).not.toContain(shown?.message);
    };
    const orderFor = (
      worktreeId: string,
      more: Record<string, unknown>,
    ): Promise<unknown> =>
      invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT,
        worktreeId,
        ...more,
      });
    const listed = async (branchName: string): Promise<WorktreeData> => {
      const created = await invoke(IPC_CHANNELS.worktreeCreate, {
        projectId: PROJECT,
        branchName,
      });
      if (!isRecord(created)) throw new Error('Expected a worktree');
      await settleDetachedWork();
      return rowOf(String(created.id));
    };

    it(
      'reads that another action still runs when the order runs the cleanup script itself, as a project deletion does',
      async () => {
        const row = await listed('refusal/busy');
        let release = (): void => undefined;
        const running = new Promise<void>((resolve) => {
          release = resolve;
        });
        let started = (): void => undefined;
        const holds = new Promise<void>((resolve) => {
          started = resolve;
        });
        const other = withWorkspaceTargetAutoArchiveLease(
          PROJECT,
          row.uuid,
          async () => {
            started();
            await running;
          },
        );
        await holds;
        releasedBuild();
        const answer = await orderFor(row.uuid, {
          expectedCreatedAt: row.createdAt,
          runTeardown: true,
          typedRefusal: true,
        });
        expect(answer).toMatchObject({
          success: false,
          refusal: { reason: 'busy' },
        });
        expectOwnWords(answer);
        expect((await rowOf(row.uuid)).uuid).toBe(row.uuid);
        release();
        await other;
      },
      TEST_TIMEOUT_MS,
    );

    it.each([
      ['window', { deleteWithoutRetentionIfMissing: true }],
      ['Remote Control', { lockAfterArchive: false }],
      ['app that runs the cleanup script', { runTeardown: true }],
    ])(
      'reads why nothing was removed when file changes are not paused, with the order of the %s',
      async (name, fields) => {
        const row = await listed(`refusal/pause-${name.length}`);
        const undo = setWorkspaceTargetHoldConfirmer(() =>
          Promise.reject(
            classifyError(
              new Error('private detail'),
              'external.service_unavailable',
            ),
          ),
        );
        releasedBuild();
        const order = (more: Record<string, unknown>): Promise<unknown> =>
          orderFor(row.uuid, {
            repoPath: repo,
            expectedCreatedAt: row.createdAt,
            remainingWorktreeOrder: [],
            expectedRemainingWorktreeOrder: [],
            ...fields,
            ...more,
          });
        const both = async (): Promise<unknown[]> => [
          await refusalOf(order({})),
          await order({ typedRefusal: true }),
        ];
        const [plain, answer] = await both().finally(undo);
        const message: unknown = expect.stringContaining(
          "file changes couldn't be paused",
        );
        expect(answer).toMatchObject({
          success: false,
          refusal: { reason: 'busy', message },
        });
        expect(plain).toMatchObject({ code: 'external.service_unavailable' });
        expect(JSON.stringify([answer, plain])).not.toContain('private detail');
        expect(existsSync(getWorktreeDir(PROJECT, row.uuid))).toBe(true);
        expect(await order({ runTeardown: false })).toMatchObject({
          success: true,
        });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'reads the words of a refusal in a released build',
      async () => {
        const row = await listed('refusal/released');
        const look = await describeWorktreeDiscard(PROJECT, row.uuid);
        expect(look).toMatchObject({
          status: 'refused',
          sources: [{ path: repo, state: 'available' }],
        });
        jest
          .spyOn(discardRoute, 'describeWorktreeDiscardThroughDaemon')
          .mockResolvedValue(look);
        releasedBuild();
        const earlier = { expectedCreatedAt: '2026-01-01T00:00:00.000Z' };
        const answer = await orderFor(row.uuid, {
          ...earlier,
          typedRefusal: true,
        });
        expect(answer).toMatchObject({
          success: false,
          refusal: { reason: 'not-found', discard: { sources: [] } },
        });
        expectOwnWords(answer);
        expect(JSON.stringify(answer)).not.toContain(root);
        expect(await refusalOf(orderFor(row.uuid, earlier))).toMatchObject({
          code: 'app.unexpected',
          copy: { title },
        });
        expect((await rowOf(row.uuid)).uuid).toBe(row.uuid);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'reads only the general words in a released build when the error is not a refusal',
      async () => {
        const row = await listed('refusal/defect');
        const service = await import('../worktree-service');
        jest
          .spyOn(service, 'archiveSingleRepoWorktree')
          .mockRejectedValue(new Error('private detail'));
        releasedBuild();
        const answer = orderFor(row.uuid, {
          expectedCreatedAt: row.createdAt,
          typedRefusal: true,
        });
        expect(await refusalOf(answer)).toMatchObject({
          code: 'app.unexpected',
          copy: { title },
        });
        expect(await answer.catch(String)).not.toContain('private detail');
      },
      TEST_TIMEOUT_MS,
    );
  });

  it(
    'the refusal comes before any removal step: journal, chats, files, branch, row and archive store are untouched',
    async () => {
      const row = await renamedAfterConfirm('archive/keep', 'archive/moved');
      const checkout = getWorktreeDir(PROJECT, row.uuid);
      await writeFile(path.join(checkout, 'uncommitted.txt'), 'work\n');
      await writeJson(getWorkspaceChatTabsFilePath(PROJECT, row.uuid), {
        version: 1,
        tabs: [
          {
            id: 'chat-kept',
            title: 'Kept chat',
            messages: [],
            createdAt: row.createdAt,
          },
        ],
        activeTabId: 'chat-kept',
      });
      const appState = await appStateOf(row.uuid);
      await refusalOf(archiveConfirmed(row, 'archive/keep', true));

      expect(await readWorkspaceDestructiveRecoveries(PROJECT)).toEqual([]);
      expect(
        (await listWorktreeRecovery({ workspaceId: PROJECT })).entries,
      ).toEqual([]);
      expect(await appStateOf(row.uuid)).toEqual(appState);

      expect(
        await readFile(path.join(checkout, 'uncommitted.txt'), 'utf8'),
      ).toBe('work\n');
      expect(git(checkout, ['branch', '--show-current'])).toBe('archive/moved');
      expect(git(repo, ['branch', '--list', 'archive/moved'])).not.toBe('');
      const after = await rowOf(row.uuid);
      expect(after.createdAt).toBe(row.createdAt);
      expect(
        await readdir(getArchivedContainersRootDir(PROJECT)).catch(() => []),
      ).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the refusal records the branch git shows, so confirming again names it and archives',
    async () => {
      const row = await renamedAfterConfirm('archive/before', 'archive/after');
      await refusalOf(archiveConfirmed(row, 'archive/before', false));

      const refreshed = await rowOf(row.uuid);
      expect(refreshed.branchName).toBe('archive/after');
      expect(
        await archiveConfirmed(refreshed, refreshed.branchName, false),
      ).toMatchObject({ success: true });
      expect(
        (await readWorkspaceWorktrees(PROJECT)).map((entry) => entry.uuid),
      ).not.toContain(row.uuid);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the refusal records the branch git shows now, not an older one the refusal read',
    async () => {
      const row = await renamedAfterConfirm('archive/asked', 'archive/now');
      jest
        .spyOn(branchCheck, 'readCheckoutBranch')
        .mockResolvedValueOnce({ kind: 'branch', name: 'archive/older' });
      await refusalOf(archiveConfirmed(row, 'archive/asked', false));

      expect((await rowOf(row.uuid)).branchName).toBe('archive/now');
    },
    TEST_TIMEOUT_MS,
  );

  describe('CAN-7042 typed answer for a stranded core.worktree.archive attempt', () => {
    const interruptedArchive =
      'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.';
    let gate:
      | ((request: ArchiveIoOperationRequest) => Promise<void>)
      | undefined;
    let fault: ((request: ArchiveIoOperationRequest) => void) | undefined;
    let row: WorktreeData;
    let created = 0;

    beforeEach(async () => {
      gate = undefined;
      fault = undefined;
      const engine = jest.requireActual<{
        executeArchiveIoRequest: (
          request: ArchiveIoOperationRequest,
          ...rest: unknown[]
        ) => Promise<unknown>;
      }>('../../archive/desktop-archive-io-engine');
      const execute = engine.executeArchiveIoRequest;
      jest
        .spyOn(engine, 'executeArchiveIoRequest')
        .mockImplementation(async (request, ...rest) => {
          await gate?.(request);
          fault?.(request);
          return execute(request, ...rest);
        });
      const { id } = (await invoke(IPC_CHANNELS.worktreeCreate, {
        projectId: PROJECT,
        branchName: `archive/stranded-${++created}`,
      })) as { id: string };
      await settleDetachedWork();
      row = await rowOf(id);
    }, TEST_TIMEOUT_MS);

    const checkout = (): string => getWorktreeDir(PROJECT, row.uuid);
    async function journal(): Promise<DestructiveRecoveryRecord | null> {
      const { readDestructiveRecovery } =
        await import('../w5-destructive-recovery');
      return readDestructiveRecovery(PROJECT, row.uuid);
    }
    async function archiveRow(): Promise<ArchiveWorktreeResponse> {
      const { archiveSingleRepoWorktree } = await import('../worktree-service');
      return archiveSingleRepoWorktree({
        workspaceId: PROJECT,
        worktreeId: row.uuid,
        repoPath: repo,
      });
    }
    async function typedArchive(
      run: typeof archiveRow = archiveRow,
      typedRefusal = true,
    ): Promise<ArchiveWorktreeResponse> {
      const { withTypedArchiveRefusal } = await import('../worktree-discard');
      return withTypedArchiveRefusal(
        {
          typedRefusal,
          workspaceId: PROJECT,
          worktreeId: row.uuid,
          intent: 'archive',
        },
        run,
      );
    }
    async function journalFiles(): Promise<Record<string, string>> {
      const { getW5DestructiveLifecycleDir } = await import('../paths');
      const dir = getW5DestructiveLifecycleDir();
      const entries: Record<string, string> = {};
      for (const name of await readdir(dir))
        entries[name] = await readFile(path.join(dir, name), 'utf8');
      return entries;
    }
    function deferred(): { promise: Promise<void>; resolve: () => void } {
      let resolve = (): void => {};
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }
    const failCapture = (request: ArchiveIoOperationRequest): void => {
      if (request.type === 'capture-git')
        throw new Error('capture failed at /private/tmp/checkout');
    };

    it(
      'answers the first stranded attempt with the typed recovery refusal and no host path',
      async () => {
        fault = failCapture;

        const answered = await typedArchive();

        expect(answered.success).toBe(false);
        expect(answered.refusal?.reason).toBe('recovery-required');
        expect(answered.refusal?.message).toBe(interruptedArchive);
        expect(answered.refusal?.recovery?.evidence).toMatchObject({
          kind: 'journal',
          operation: 'worktree-archive',
          attribution: 'subject',
        });
        expect(answered.refusal?.recovery?.stoppingPoint.phase).toBe(
          'git-capture',
        );
        expect((await journal())?.state).toBe('recovery-required');
        expect(existsSync(checkout())).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'keeps rejecting the stranded attempt for a caller without typedRefusal',
      async () => {
        fault = failCapture;

        await expect(typedArchive(archiveRow, false)).rejects.toThrow(
          'capture failed',
        );
        expect((await journal())?.state).toBe('recovery-required');
        expect(existsSync(checkout())).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'offers no recovery while a running resume owns the stranded journal, then answers typed once it stops',
      async () => {
        fault = failCapture;
        const entered = deferred();
        const release = deferred();
        let journalsWhileResumeRuns: Record<string, string> = {};
        let resumed: Promise<unknown> = Promise.resolve();
        const runWhileResumeRuns: typeof archiveRow = async () => {
          try {
            return await archiveRow();
          } catch (error) {
            gate = async (request): Promise<void> => {
              if (request.type !== 'capture-git') return;
              entered.resolve();
              await release.promise;
            };
            resumed = archiveRow().catch((resumeError: unknown) => resumeError);
            await entered.promise;
            journalsWhileResumeRuns = await journalFiles();
            throw error;
          }
        };

        await expect(typedArchive(runWhileResumeRuns)).rejects.toThrow(
          'capture failed',
        );
        expect(await journalFiles()).toEqual(journalsWhileResumeRuns);
        expect((await journal())?.state).toBe('active');
        expect(existsSync(checkout())).toBe(true);

        gate = undefined;
        release.resolve();
        expect(await resumed).toBeInstanceOf(Error);
        const answered = await typedArchive();
        expect(answered.refusal?.reason).toBe('recovery-required');
        expect(answered.refusal?.message).toBe(interruptedArchive);
        expect(answered.refusal?.recovery).toBeDefined();
        expect(existsSync(checkout())).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  });
});

describe('item store purge: refuses an unsafe worktree id and removes nothing (CAN-7909)', () => {
  let dataDir: string;
  let originalDataDir: string | undefined;

  beforeEach(async () => {
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'item-store-'));
    process.env.CANOPY_DATA_DIR = dataDir;
  });

  afterEach(async () => {
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  it('refuses an unsafe worktree id and removes nothing', async () => {
    const data = path.join(getWorkspaceDir('item-store-ws'), 'worktree-data');
    await writeJson(path.join(data, 'keep.json'), {});
    await expect(
      getWorktreeItemStore().purge({
        scope: 'worktree',
        workspaceId: 'item-store-ws',
        worktreeId: '..',
      }),
    ).rejects.toThrow();
    expect(existsSync(path.join(data, 'keep.json'))).toBe(true);
  });
});

describe('smaller deletes from a paired device that is unpaired before the request (CAN-9912)', () => {
  const LOST = 'The paired session no longer authorizes this change.';
  const LOST_CODE = 'input.remote_sidebar_change_refused';
  const ACCOUNT = 'account-a';
  const UUID = '11111111-1111-4111-8111-111111111111';
  const ENTRY = { apiKey: 'key-a', account: { id: ACCOUNT } };
  const NO_WINDOW = (): null => null;
  const handlers = new Map<string, Handler>();
  const spies: { mockRestore: () => void }[] = [];
  const sent: string[] = [];
  let dataDir: string;
  let originalDataDir: string | undefined;
  let runtime: DesktopCanopyDispatcher;
  let signedInAccount: string | null;
  let guard: { mockRestore: () => void } | undefined;

  const matching = (request: RegExp): string[] =>
    sent.filter((entry) => request.test(entry));

  function pairedWhile(isPaired: () => boolean): void {
    guard?.mockRestore();
    guard = jest
      .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
      .mockReturnValue(isPaired);
  }

  function pairedOnArrivalOnly(): void {
    let asked = false;
    pairedWhile(() => {
      const paired = !asked;
      asked = true;
      return paired;
    });
  }

  function call(channel: string, args: readonly unknown[]): Promise<unknown> {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`${channel} is unregistered`);
    const event = {
      sender: { id: 7, isDestroyed: (): boolean => false, send: () => {} },
    } as unknown as IpcMainInvokeEvent;
    return Promise.resolve().then(() => handler(event, ...args));
  }

  async function refusal(answer: Promise<unknown>): Promise<unknown> {
    try {
      const value = await answer;
      return isRecord(value) ? value.error : value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        const payload = JSON.parse(message) as { appError?: { code?: string } };
        return payload.appError?.code === LOST_CODE ? LOST : message;
      } catch {
        return message;
      }
    }
  }

  const client = {
    signal: new AbortController().signal,
    manifest: {
      has: (): boolean => true,
      schemaRevisions: { get: (): number => 99 },
    },
    instruction: (operation: string): Promise<unknown> => {
      sent.push(operation);
      if (operation === 'core.agentDefinitions.access.get')
        return Promise.resolve({
          agent: null,
          checkedFor: { accountId: ACCOUNT, context: null, revision: 0 },
        });
      return Promise.resolve({ ok: true, response: { ok: true } });
    },
    query: (
      operation: string,
      params: { endpointAuthority?: string },
    ): Promise<unknown> => {
      if (operation === 'core.integration.cloudAccount.custody.get')
        return Promise.resolve({
          state: 'active',
          endpointAuthority: params.endpointAuthority,
          credentialDigest: cloudAccountCredentialDigest(ENTRY.apiKey),
          credentialGeneration: 1,
          sessionExpired: false,
        });
      if (operation === 'core.ollama.state.get')
        return Promise.resolve({
          state: { mode: 'external', port: 11434, models: [] },
          installedModels: null,
        });
      return Promise.resolve({});
    },
    openStream: (): Promise<unknown> =>
      Promise.resolve({
        onFrame: () => () => undefined,
        close: () => undefined,
      }),
  };

  beforeAll(async () => {
    originalDataDir = process.env.CANOPY_DATA_DIR;
    dataDir = await mkdtemp(path.join(FIXTURE_PARENT, 'canopy-unpaired-'));
    process.env.CANOPY_DATA_DIR = dataDir;
    signedInAccount = ACCOUNT;
    const connection = { client, signal: client.signal };
    spies.push(
      jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
        handlers.set(channel, handler as Handler);
      }),
      jest
        .spyOn(bridgeWindow, 'resolveRemoteBridgeSender')
        .mockReturnValue('device-a'),
      jest.spyOn(bridgeWindow, 'isRemoteBridgeSender').mockReturnValue(true),
      jest
        .spyOn(daemonHealth.getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(false),
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockImplementation(() =>
          Promise.resolve({
            authorityId: 'local-desktop',
            canonicalDataRoot: getDataDir(),
          } as never),
        ),
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: () => Promise.resolve(connection) } as never),
      jest
        .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockResolvedValue(undefined),
      jest
        .spyOn(daemonRuntimeClient, 'getDaemonDomainRoute')
        .mockImplementation((domain) =>
          domain === daemonRuntimeClient.DAEMON_DOMAIN_IDS.cloudAccount
            ? {
                admissionIdentity: (): Promise<string> =>
                  Promise.resolve(ACCOUNT),
                admissionRefused: (): boolean => false,
              }
            : null,
        ),
      jest
        .spyOn(accountProvisioning, 'daemonCloudAccountAdmissionIdentity')
        .mockResolvedValue(ACCOUNT),
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccount')
        .mockImplementation(() => (signedInAccount ? ENTRY : null) as never),
      jest
        .spyOn(accountStore, 'peekCanopyCloudAccountId')
        .mockImplementation(() => signedInAccount),
      jest
        .spyOn(accountStore, 'readCanopyCloudAccountWithStatus')
        .mockResolvedValue({ status: 'ok', entry: ENTRY } as never),
      jest
        .spyOn(hostedFeatures, 'organizationProjectsAvailable')
        .mockReturnValue(false),
      jest
        .spyOn(hostedFeatures, 'accountMcpConnectionsAvailable')
        .mockReturnValue(true),
      jest
        .spyOn(cloudConfig, 'getCanopyCloudBaseUrl')
        .mockReturnValue('https://cloud.example.test'),
      jest
        .spyOn(cloudClient, 'assertCanopyCloudCapability')
        .mockResolvedValue(undefined),
      jest
        .spyOn(cloudClient, 'resolveCanopyCloudCredentialContext')
        .mockResolvedValue({
          ...ENTRY,
          baseUrl: 'https://cloud.example.test',
        } as never),
      jest
        .spyOn(cloudClient, 'requestCanopyCloudNoContent')
        .mockImplementation((target, init) => {
          sent.push(`${String(init.method)} ${target}`);
          return Promise.resolve();
        }),
      jest
        .spyOn(cloudClient, 'requestCanopyCloudJson')
        .mockImplementation(async (target, init) => {
          await init?.beforeRequest?.();
          sent.push(`${String(init?.method)} ${target}`);
          return {};
        }),
      jest.spyOn(automationsService, 'getAutomationsService').mockReturnValue({
        setCloudScheduleRemote: () => undefined,
        setCloudScheduleHost: () => undefined,
        configure: () => undefined,
        allActivities: () => Promise.resolve([]),
        clearActivityRemoteMetadataByRemoteId: () => Promise.resolve(0),
      } as never),
    );
    runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
    setDesktopCanopyRuntime(runtime);
  }, TEST_TIMEOUT_MS);

  beforeEach(() => {
    sent.length = 0;
    signedInAccount = ACCOUNT;
  });

  afterEach(() => {
    guard?.mockRestore();
    guard = undefined;
  });

  afterAll(async () => {
    await settleDetachedWork();
    setDesktopCanopyRuntime(null);
    await runtime.shutdown();
    for (const spy of spies.splice(0)) spy.mockRestore();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    await rm(dataDir, { recursive: true, force: true });
  }, TEST_TIMEOUT_MS);

  const agents = async (): Promise<void> =>
    (await import('../../ipc/agent-models')).registerAgentModelHandlers(
      NO_WINDOW,
    );
  const mcpServers = async (): Promise<void> =>
    (await import('../../ipc/mcp-servers')).registerMcpServerHandlers(
      NO_WINDOW,
    );
  const collections = async (): Promise<void> =>
    (
      await import('../../collections/collection-handlers')
    ).registerCollectionHandlers();
  const skills = async (): Promise<void> => {
    const { resetDaemonSkillWriteBridgeForTests } =
      await import('../daemon-skill-write-route');
    resetDaemonSkillWriteBridgeForTests();
    (await import('../../skills/skill-handlers')).registerSkillHandlers();
  };
  const plugins = async (): Promise<void> => {
    const service = await import('../../plugins/plugin-service');
    spies.push(
      jest
        .spyOn(service, 'codexPinnedRemoveRefusal')
        .mockResolvedValue(undefined),
    );
    (await import('../../plugins/plugin-handlers')).registerPluginHandlers();
  };
  const workflows = async (): Promise<void> => {
    const chats = await import('../../pipeline-editor/workflow-chat-registry');
    const send = runtime.instruction.bind(runtime);
    spies.push(
      jest
        .spyOn(chats, 'retireDeletedWorkflowChatScopesInBackground')
        .mockImplementation(() => undefined),
      jest.spyOn(runtime, 'instruction').mockImplementation((...args) => {
        if (args[0] !== 'core.pipeline.definition.delete') return send(...args);
        sent.push(args[0]);
        return Promise.resolve({});
      }),
    );
    (
      await import('../../pipelines/pipeline-handlers')
    ).registerPipelineHandlers();
  };
  const transfers = async (): Promise<void> => {
    (
      await import('../../ipc/session-transfer')
    ).registerSessionTransferHandlers(NO_WINDOW);
  };

  interface Row {
    readonly name: string;
    readonly channel: string;
    readonly args: readonly unknown[];
    readonly sends: RegExp;
    readonly register: () => Promise<unknown>;
    readonly signedOut?: true;
  }

  const rows: Row[] = [
    {
      name: 'agentsDelete',
      channel: IPC_CHANNELS.agentsDelete,
      args: [{ id: 'agent_model_helper' }],
      sends: /^core\.agentDefinitions\.delete$/,
      register: agents,
    },
    {
      name: 'agentsUninstallPublic',
      channel: IPC_CHANNELS.agentsUninstallPublic,
      args: [
        {
          agentId: 'agent_model_helper',
          externalId: 'public-a',
          contentHash: 'h',
        },
      ],
      sends: /^core\.agentDefinitions\.uninstallPublic$/,
      register: agents,
    },
    {
      name: 'agentsSharedDelete',
      channel: IPC_CHANNELS.agentsSharedDelete,
      args: [{ agentId: 'shared-a' }],
      sends: /^core\.agentSharing\.delete$/,
      register: agents,
    },
    {
      name: 'accountProxyRemoveAccount',
      channel: IPC_CHANNELS.accountProxyRemoveAccount,
      args: [{ authIndex: 'a1b2c3d0' }],
      sends: /^DELETE proxy \/credentials/,
      register: async () => {
        const connection = {
          id: 'proxy-a',
          kind: 'server',
          url: 'https://proxy.example.test',
        };
        const saved = await preferencesStore.readPreferencesFile();
        const credentials = await import('../account-proxy-credential-store');
        const management =
          await import('../../account-proxy/management-client');
        const { daemonAccountProxy } =
          await import('../daemon-account-proxy-route');
        spies.push(
          jest
            .spyOn(preferencesStore, 'readPreferencesFile')
            .mockResolvedValue({
              ...saved,
              accountProxyEnabled: true,
              accountProxyConnection: connection,
            } as never),
          jest
            .spyOn(credentials, 'loadAccountProxyCredentials')
            .mockResolvedValue({
              managementKey: 'management',
              clientKey: null,
              keyRejection: null,
            }),
          jest
            .spyOn(management, 'requestAccountProxyManagement')
            .mockImplementation(({ method, path: target }) => {
              if (method === 'DELETE') sent.push(`DELETE proxy ${target}`);
              return Promise.resolve({
                version: null,
                body:
                  target === '/credentials'
                    ? {
                        files: [
                          {
                            id: 'account-one',
                            name: 'account-one.json',
                            auth_index: 'a1b2c3d0',
                            provider: 'claude',
                            status: 'active',
                          },
                        ],
                      }
                    : {},
              } as never);
            }),
          jest.spyOn(daemonAccountProxy, 'removeAccount').mockResolvedValue({
            ok: true,
            connection,
            method: 'DELETE',
            path: '/credentials',
            authIndex: 'a1b2c3d0',
          } as never),
        );
        const { getAccountProxyStatus } =
          await import('../../account-proxy/service');
        await getAccountProxyStatus({ refresh: true });
        (
          await import('../../ipc/account-proxy')
        ).registerAccountProxyHandlers();
      },
    },
    {
      name: 'ollamaDeleteModel',
      channel: IPC_CHANNELS.ollamaDeleteModel,
      args: [{ model: 'llama3' }],
      sends: /^core\.ollama\.model\.remove$/,
      register: async () =>
        (await import('../../ipc/ollama')).registerOllamaHandlers(NO_WINDOW),
    },
    {
      name: 'panelLayoutDelete',
      channel: IPC_CHANNELS.panelLayoutDelete,
      args: [{ projectId: 'app', worktreeId: 'task' }],
      sends: /^core\.panelLayout\.worktree\.delete$/,
      register: async () => {
        (await import('../../ipc/panel-layout')).registerPanelLayoutHandlers(
          {} as never,
        );
      },
    },
    {
      name: 'chatSessionCloudExportDelete',
      channel: IPC_CHANNELS.chatSessionCloudExportDelete,
      args: [{ exportId: 'export-a' }],
      sends: /^core\.chat\.transfer\.delete$/,
      register: transfers,
    },
    {
      name: 'chatSessionImportDiscard',
      channel: IPC_CHANNELS.chatSessionImportDiscard,
      args: [{ exportId: 'export-a' }],
      sends: /^core\.chat\.transfer\.import\.discard$/,
      register: transfers,
    },
    {
      name: 'automationsSharedDelete',
      channel: IPC_CHANNELS.automationsSharedDelete,
      args: [{ automationId: 'shared-a' }],
      sends: /^core\.automation\.shared\.delete$/,
      register: async () => {
        const store = jest.requireMock<typeof AutomationDaemon>(
          '../daemon-automation-store-route',
        );
        spies.push(
          jest
            .spyOn(store, 'serveAutomationManage')
            .mockImplementation(() => undefined),
        );
        (await import('../../ipc/automations')).registerAutomationsHandlers({
          getMainWindow: NO_WINDOW,
          getAppAdvisorWindow: NO_WINDOW,
          openAppAdvisorWindow: () =>
            Promise.reject(new Error('No window in this golden.')),
          ensureAppAdvisorWindow: () =>
            Promise.reject(new Error('No window in this golden.')),
          sendAppAdvisorWindowCommand: () => undefined,
        });
      },
    },
    {
      name: 'MCP_SERVER_CHANNELS.REMOVE_ACCOUNT',
      channel: MCP_SERVER_CHANNELS.REMOVE_ACCOUNT,
      args: ['connection-a'],
      sends: /^DELETE .*connection-a/,
      register: mcpServers,
    },
    {
      name: 'MCP_SERVER_CHANNELS.REMOVE_ACCOUNT of an unfinished sign-in',
      channel: MCP_SERVER_CHANNELS.REMOVE_ACCOUNT,
      args: ['connection-a', { unlessConnected: true }],
      sends: /^POST .*connection-a\/abandon$/,
      register: mcpServers,
    },
    {
      name: 'MCP_SERVER_CHANNELS.DELETE_SERVER',
      channel: MCP_SERVER_CHANNELS.DELETE_SERVER,
      args: [UUID],
      sends: /^core\.catalog\.mcpServer\.delete$/,
      register: mcpServers,
    },
    {
      name: 'INSTALLED_ITEM_CHANNELS.UNINSTALL',
      channel: INSTALLED_ITEM_CHANNELS.UNINSTALL,
      args: [{ target: { kind: 'mcp-server', serverId: 'server-a' } }],
      sends: /^core\.catalog\.installedItems\.uninstall$/,
      register: async () => {
        const admission =
          await import('../../installed-items/installed-item-admission');
        const contexts = await import('../workspace-context-service');
        spies.push(
          jest
            .spyOn(admission, 'unscopedInstalledItemMutationAdmission')
            .mockResolvedValue({
              requestedScope: null,
              validateCurrent: () => Promise.resolve(),
            }),
          jest
            .spyOn(contexts, 'getWorkspaceScopingContext')
            .mockReturnValue(undefined),
          jest
            .spyOn(contexts, 'getWorkspaceContextService')
            .mockReturnValue({ accountId: () => ACCOUNT } as never),
        );
        (
          await import('../../ipc/installed-items')
        ).registerInstalledItemHandlers();
      },
    },
    {
      name: 'COLLECTIONS_CHANNELS.DELETE_COLLECTION',
      channel: COLLECTIONS_CHANNELS.DELETE_COLLECTION,
      args: [UUID],
      sends: /^core\.catalog\.collection\.delete$/,
      register: collections,
    },
    {
      name: 'COLLECTIONS_CHANNELS.SHARED_DELETE through core-daemon',
      channel: COLLECTIONS_CHANNELS.SHARED_DELETE,
      args: [{ collectionId: 'shared-a' }],
      sends: /^core\.catalog\.collection\.shared\.delete$/,
      register: collections,
    },
    {
      name: 'COLLECTIONS_CHANNELS.SHARED_DELETE from the app',
      channel: COLLECTIONS_CHANNELS.SHARED_DELETE,
      args: [{ collectionId: 'shared-a' }],
      sends: /^DELETE .*shared-a$/,
      register: collections,
      signedOut: true,
    },
    {
      name: 'SKILLS_CHANNELS.REMOVE',
      channel: SKILLS_CHANNELS.REMOVE,
      args: ['custom:app', 'skill-a'],
      sends: /^core\.catalog\.skill\.remove$/,
      register: skills,
    },
    {
      name: 'SKILLS_CHANNELS.SHARED_DELETE through core-daemon',
      channel: SKILLS_CHANNELS.SHARED_DELETE,
      args: [{ skillId: 'shared-a' }],
      sends: /^core\.catalog\.skill\.shared\.delete$/,
      register: skills,
    },
    {
      name: 'SKILLS_CHANNELS.SHARED_DELETE from the app',
      channel: SKILLS_CHANNELS.SHARED_DELETE,
      args: [{ skillId: 'shared-a' }],
      sends: /^DELETE .*shared-a$/,
      register: skills,
      signedOut: true,
    },
    {
      name: 'PLUGINS_CHANNELS.REMOVE',
      channel: PLUGINS_CHANNELS.REMOVE,
      args: [{ id: 'marketplace-a' }],
      sends: /^core\.catalog\.pluginMarketplace\.remove$/,
      register: plugins,
    },
    {
      name: 'PLUGINS_CHANNELS.SHARED_DELETE through core-daemon',
      channel: PLUGINS_CHANNELS.SHARED_DELETE,
      args: [{ remoteId: 'shared-a' }],
      sends: /^core\.catalog\.plugin\.shared\.delete$/,
      register: plugins,
    },
    {
      name: 'PLUGINS_CHANNELS.SHARED_DELETE from the app',
      channel: PLUGINS_CHANNELS.SHARED_DELETE,
      args: [{ remoteId: 'shared-a' }],
      sends: /^DELETE .*shared-a$/,
      register: plugins,
      signedOut: true,
    },
    {
      name: 'PIPELINE_CHANNELS.DELETE',
      channel: PIPELINE_CHANNELS.DELETE,
      args: ['workflow-a'],
      sends: /^core\.pipeline\.definition\.delete$/,
      register: workflows,
    },
    {
      name: 'PIPELINE_CHANNELS.DELETE of a workflow made for an automation',
      channel: PIPELINE_CHANNELS.DELETE,
      args: ['workflow-a', { discardInstallAssets: true, expectedRevision: 1 }],
      sends: /^core\.pipeline\.definition\.delete$/,
      register: workflows,
    },
    {
      name: 'PIPELINE_CHANNELS.SHARED_DELETE',
      channel: PIPELINE_CHANNELS.SHARED_DELETE,
      args: [{ remoteId: 'shared-a' }],
      sends: /^core\.pipeline\.shared\.delete$/,
      register: workflows,
    },
  ];

  it.each(rows)(
    '$name is refused and nothing is sent',
    async ({ channel, args, sends, register, signedOut }) => {
      if (signedOut) signedInAccount = null;
      await register();
      sent.length = 0;
      pairedOnArrivalOnly();

      expect(await refusal(call(channel, args))).toBe(LOST);
      expect(matching(sends)).toEqual([]);

      pairedWhile(() => true);
      await call(channel, args).catch(() => undefined);
      expect(matching(sends)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  it('a workflow delete is refused after the app connects to core-daemon, and is not reported as unknown', async () => {
    const route = {
      clientInstanceId: 'electron-main:definition-test',
      serves: (): boolean => true,
      delete: (_params: unknown, options?: object): Promise<unknown> => {
        definitionSendOptions(options, client);
        sent.push('definition route');
        return Promise.resolve({});
      },
    };
    definitionDispatch.setDefaultPipelineDefinitionRouteProvider(
      () => route as never,
    );
    try {
      const refuse = (): void => {
        throw new Error(LOST);
      };
      expect(
        await definitionDispatch.deleteUserPipeline(
          'workflow-a',
          1,
          undefined,
          refuse,
        ),
      ).toEqual({ success: false, error: LOST });
      expect(sent).not.toContain('definition route');

      await definitionDispatch.deleteUserPipeline('workflow-a', 1);
      expect(sent).toContain('definition route');
    } finally {
      definitionDispatch.setDefaultPipelineDefinitionRouteProvider(null);
    }
  });

  it('workspace:split-temporary asks again before core-daemon spends the approval, and this computer is not asked', async () => {
    const seen: boolean[] = [];
    spies.push(
      jest
        .spyOn(splitTemporaryWorkspace, 'splitTemporaryWorkspaceWorktree')
        .mockImplementation(async (_request, hooks) => {
          seen.push(hooks?.assertCanRemove !== undefined);
          await hooks?.consumeDestructiveApproval?.({
            previewRevision: 'preview-a',
            repos: [],
            root: { present: true, canArchive: true },
          } as never);
          return {} as never;
        }),
      jest
        .spyOn(
          splitPreviewAccess,
          'consumeDaemonSplitTemporaryDestructiveApprovalOnDaemon',
        )
        .mockImplementation((_params, assertCanRemove) => {
          assertCanRemove?.();
          sent.push('spend approval');
          return Promise.resolve({} as never);
        }),
    );
    registerWorkspaceHandlers(NO_WINDOW, {
      dispatcher: runtime,
      resolveCaller: (): CanopyCallerDescriptor => LOCAL_USER,
    });
    const request = {
      workspaceId: 'temporary',
      worktreeId: 'task',
      selections: { api: 'split' },
    };
    const split = (): Promise<unknown> =>
      call(IPC_CHANNELS.workspaceSplitTemporary, [request]);
    pairedWhile(() => false);
    expect(await refusal(split())).toBe(LOST);
    expect(seen).toEqual([]);

    pairedOnArrivalOnly();
    expect(await refusal(split())).toBe(LOST);
    expect(seen).toEqual([true]);
    expect(sent).not.toContain('spend approval');

    guard?.mockRestore();
    guard = undefined;
    await split();
    expect(seen).toEqual([true, false]);
    expect(sent).toContain('spend approval');
  });

  describe('orgProjectsMoveWorkspace', () => {
    const LIMIT = new cloudClient.CanopyCloudClientError(
      'http-error',
      'The organization has no room for another project.',
      409,
    );

    function installMover(type: string): void {
      const item = {
        id: 'personal-a',
        type,
        name: 'Personal',
        repoPath: '/repo',
        repos: [{ id: 'api', name: 'api', repoPath: '/repo' }],
        worktrees: [],
      };
      const create = (): Promise<never> => {
        sent.push('create organization project');
        return Promise.reject(LIMIT);
      };
      const materialization = createOrgProjectMaterialization({
        now: () => '2026-12-25T00:00:00.000Z',
        access: () =>
          Promise.resolve({
            enabled: true,
            accountId: ACCOUNT,
            capabilities: ['org-projects-v1', 'org-member-code-projects-v1'],
          }),
        readItems: () => Promise.resolve([item]),
        workspace: {
          readOwnership: () => Promise.resolve({ authority: 'ok', type }),
          readRemoteUrl: () => Promise.resolve(null),
        },
        cloud: {
          createMemberCoworkProject: create,
          createMemberMultiRepoProject: create,
        },
      } as unknown as OrgProjectMaterializationDeps);
      const code = createOrgMemberCodeCreator({
        eligible: () => Promise.resolve(true),
        inspect: () =>
          Promise.resolve({
            kind: 'code',
            target: 'new',
            repository: null,
            personalWorkspaceId: item.id,
          }),
        cloud: { create },
      } as never);
      const multiRepo = createOrgMemberMultiRepoCreator({
        eligible: () => Promise.resolve(true),
        materialization: {
          adoptMultiRepoWorkspace: (
            ...args: Parameters<
              typeof materialization.convertMultiRepoWorkspace
            >
          ) => materialization.convertMultiRepoWorkspace(...args),
        },
      } as never);
      const mover = createOrgProjectMover({
        readItems: () => Promise.resolve([item] as never),
        eligible: () => Promise.resolve(true),
        code,
        multiRepo,
        materialization,
      });
      spies.push(
        jest
          .spyOn(orgProjectMoveDeps, 'getOrgProjectMover')
          .mockReturnValue(mover),
      );
    }

    it.each(['single-repo', 'multi-repo', 'cowork'])(
      'a %s project is not created in the organization',
      async (type) => {
        installMover(type);
        const { registerOrgProjectsHandlers } =
          await import('../../ipc/org-projects');
        registerOrgProjectsHandlers();
        const move = (): Promise<unknown> =>
          call(IPC_CHANNELS.orgProjectsMoveWorkspace, [
            { workspaceId: 'personal-a', organizationId: UUID },
          ]);
        pairedOnArrivalOnly();

        expect(await refusal(move())).toBe(LOST);
        expect(sent).not.toContain('create organization project');

        pairedWhile(() => true);
        expect(await move()).toMatchObject({ ok: false });
        expect(sent).toContain('create organization project');
      },
      TEST_TIMEOUT_MS,
    );
  });
});
