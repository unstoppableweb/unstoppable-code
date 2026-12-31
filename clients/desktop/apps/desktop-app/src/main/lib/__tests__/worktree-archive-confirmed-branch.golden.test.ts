// CAN-9079: an archive confirmed for a branch, through the real worktree:archive
// IPC handler, real Git and the routed W5 authority on a temporary data dir.
// When the checkout's branch changed since confirmation, the refusal is a typed
// external app error that touches nothing and records the branch git shows,
// so confirming again names it and archives.
import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import type * as AutomationDaemon from '../../__tests__/helpers/automation-daemon';
import type * as IndexWorkerRunner from '../../chat-search/index-worker-runner';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof IdentityTestHost
    >('@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host')
    .createTsxWorkerThreads(),
);
// No service is running: a persisted-only cleanup purges the stored records
// itself, and a live one's purge succeeds without touching them.
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
    purgeWorktreeData: jest.fn(() => Promise.resolve()),
  })),
  peekObservabilityService: jest.fn(() => null),
}));
// The search index worker's entry is a build output (electron.vite.config.ts
// bundles index-worker.ts as chat-search-index-worker.js), so jest runs the
// worker from its source, through the tsx worker threads above.
jest.mock('../../chat-search/index-worker-runner', () => {
  const actual = jest.requireActual<typeof IndexWorkerRunner>(
    '../../chat-search/index-worker-runner',
  );
  class SourceIndexWorkerRunner extends actual.ChatSearchIndexWorkerRunner {
    constructor(dbPath: string) {
      super(dbPath, require.resolve('../../chat-search/index-worker'));
    }
  }
  return { ...actual, ChatSearchIndexWorkerRunner: SourceIndexWorkerRunner };
});
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.mock('../code-graph-eager-seed', () => ({
  eagerSeedNewWorktreeCodeGraph: jest.fn(() => Promise.resolve()),
}));
// The archive capture runs in process instead of Electron's utility process.
jest.mock('../../archive/archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('../../archive/archive-io-engine')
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
// The automations store the busy check reads is served in process (CAN-9910).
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

import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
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
} from '@canopy/desktop-shared/types';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import { access } from 'node:fs/promises';
import type * as ArchiveStorage from '../daemon-archive-storage-route';
import type * as ArchiveIoRunner from '../../archive/archive-io-runner';
import type * as ArchiveIoEngine from '../../archive/archive-io-engine';
import * as liveCleanup from '../worktree-live-cleanup';
import * as scriptExecution from '../script-execution';
import * as scriptsService from '../../services/scripts-service';
import {
  CoreWorktreeArchiveParamsSchema,
  CoreWorktreeCreateParamsSchema,
  CoreWorktreeDeleteParamsSchema,
} from '@canopy/protocol/canopy-core';
import { registerProjectHandlers } from '../../ipc/projects';
import { registerChatProjectHandlers } from '../../ipc/chat-projects';
import {
  coworkMigrationMapTestExports,
  writeCoworkMigrationMap,
} from '../cowork-migration-map';
import { listWorkEntries } from '../cowork-work-entries';
import {
  readAllSidebarItems,
  refreshWorkspaceRegistries,
} from '../sidebar-items';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { removeWorkspaceTarget } from '../auto-archive';
import * as autoArchive from '../auto-archive';
import * as autoArchiveBranches from '../auto-archive-branches';
import * as windowSend from '../window-send';
import * as gitModule from '../git';
import * as removeTreeModule from '../remove-tree-without-asar';
import { withWorkspaceTargetAutoArchiveLease } from '../workspace-target-exclusion';
import * as browserLifecycle from '../../browser/browser-profile-lifecycle';
import { BrowserRetirementTimeoutError } from '../browser-retirement-deadline';
import {
  archiveMultiRepoWorktree,
  warningRequiresDestructiveCleanup,
} from '../worktree-service';
import { getCanopyJsonPath } from '@canopy/desktop-shared/node/lib/canopy-json';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import { registerWorktreeDiscardHandlers } from '../../ipc/worktree-discard';
import { READ_ONLY_SCOPE_ERROR } from '../read-only-scope';
import { listArchivedContainerManifests } from '../archived-containers';
import { isRecord } from '../type-guards';
import { setArchivedContainerGitIoExecutorForTests } from '../archived-container-git';
import {
  acquireSplitDestinationWorktreeClaim,
  releaseSplitDestinationWorktreeClaim,
} from '../../services/split-lock-service';
import {
  getArchivedContainersRootDir,
  getWorkspaceChatJournalFilePath,
  getWorkspaceChatTabsFilePath,
  getWorkspaceConfigPath,
  getWorkspaceWorkEntriesFilePath,
  getWorktreeAttachmentsDir,
  getWorkspaceIndexFilePath,
  getAgentObservabilityAuditDayFilePath,
  getWorktreeDataDir,
  getWorktreeDir,
  getWorkspaceWorktreesFilePath,
  installDesktopWorktreeRowSource,
} from '../paths';
import { writeChatTabsSnapshotForTests } from '../chat-tabs';
import { closeChatSearchService } from '../../chat-search/service';
import { readWorkspaceDestructiveRecoveries } from '../w5-destructive-recovery';
import { recordWorktreeActivity } from '../worktree-observer-records';
import { readWorkspaceWorktrees } from '../workspace-persistence';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { registerWorktreeHandlers } from '../../ipc/worktrees';
import * as branchCheck from '../worktree-archive-branch-check';
import { listWorktreeRecovery } from '../worktree-recovery-description';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import type { ArchiveIoOperationRequest } from '../../archive/archive-io-protocol';
import type { ArchiveWorktreeResponse } from '@canopy/desktop-shared/types';
import type { DestructiveRecoveryRecord } from '../w5-destructive-recovery';
import { getWorktreeItemStore } from '../worktree-item-store';
import { getWorkspaceDir } from '../paths';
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

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === 'object' && address ? address.port : 0;
}
import * as preferencesStore from '../preferences-store';
import * as mainProcessLogging from '../main-process-logging';
import { updatePreferencesFile } from '../preferences-store';

const TEST_TIMEOUT_MS = 60_000;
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

/**
 * The repository every test starts from, built once per file: about a dozen
 * Git processes, which tests that make three or four repositories paid
 * again for each one.
 */
let repositoryTemplate: string | undefined;
afterAll(() => {
  if (repositoryTemplate)
    rmSync(repositoryTemplate, { recursive: true, force: true });
});

/** A clone of a bare origin with `main` pushed; user Git config can't leak in. */
function createRepository(root: string): string {
  repositoryTemplate ??= buildRepository(
    mkdtempSync(path.join(os.tmpdir(), 'canopy-removal-template-')),
  );
  cpSync(repositoryTemplate, root, { recursive: true });
  const work = path.join(root, 'app');
  git(work, ['remote', 'set-url', 'origin', path.join(root, 'app.git')]);
  // The copy's index holds the template's file stats; refresh them, as a
  // fresh checkout's would be, so plumbing reads see a clean tree.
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

/** The worktree's chats and app data, which any removal step changes. */
async function appStateOf(worktreeId: string): Promise<unknown> {
  return {
    chatTabs: await contentsOf(
      getWorkspaceChatTabsFilePath(PROJECT, worktreeId),
    ),
    chatJournal: await contentsOf(
      getWorkspaceChatJournalFilePath(PROJECT, worktreeId),
    ),
    data: (
      await readdir(getWorktreeDataDir(PROJECT, worktreeId), {
        recursive: true,
      }).catch(() => [])
    ).sort(),
  };
}

/** The app error a renderer restores from an IPC rejection. */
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

// CAN-4098: the user-only worktree discard (CAN-5334) and the archive
// revision check, pinned before their orchestration moves into core. Its own
// project, repository, runtime and spies; nothing here depends on the suite
// below.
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
  let uninstallRowSource: () => void;
  let closeW5Store: (() => Promise<void>) | undefined;
  let runtime: DesktopCanopyDispatcher;
  const effects: string[] = [];
  /** Scripts, named as recorded, whose process exits 1. */
  const failing = new Set<string>();
  const spies: { mockRestore: () => void }[] = [];

  beforeAll(() => {
    uninstallRowSource = installDesktopWorktreeRowSource();
  });

  afterAll(async () => {
    uninstallRowSource();
    // Also here, so a failed afterEach can't leave the index worker running.
    await closeChatSearchService();
  });

  beforeEach(async () => {
    effects.length = 0;
    failing.clear();
    root = await mkdtemp(path.join(os.tmpdir(), 'canopy-removal-'));
    await mkdir(path.join(root, 'repos'), { recursive: true });
    repo = createRepository(path.join(root, 'repos'));
    originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = path.join(root, 'data');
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
    // The project's own teardown, which an archive or discard from main runs
    // only when the archive opts in with runTeardown (CAN-4098).
    await writeJson(getWorkspaceConfigPath(PROJECT_ID), {
      version: 1,
      type: 'single-repo',
      repoPath: repo,
      scripts: { teardown: 'echo down' },
    });
    closeW5Store = await installRoutedW5GoldenStore();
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
    // Core's discard drains through the live-resource port, which calls the
    // drain inside its own module.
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

  afterEach(async () => {
    await settleDetachedWork();
    // The search index follows this test's data dir; the next one opens its own.
    await closeChatSearchService();
    await runtime.shutdown();
    await closeW5Store?.();
    setArchivedContainerGitIoExecutorForTests();
    for (const spy of spies.splice(0)) spy.mockRestore();
    if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalDataDir;
    await rm(root, { recursive: true, force: true });
  }, TEST_TIMEOUT_MS);

  function invoke(channel: string, request: unknown): Promise<unknown> {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`${channel} is unregistered`);
    return Promise.resolve().then(() => handler(event, request));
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

  /** Its ordinary removal can't finish: the source repository is gone. */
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

  /** The text of an IPC rejection, as the renderer receives it. */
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

  /**
   * An app archive, or the project deletion that archives the worktree, that
   * stops at one archive IO step: before it runs (`fails`), or right after it
   * (`stops-after`), as a crash there would leave it.
   */
  async function interruptedArchive(
    row: WorktreeData,
    step: 'prepare-teardown',
    how: 'fails' | 'stops-after',
    removal: 'archive' | 'project-deletion' = 'archive',
  ): Promise<void> {
    const real = jest.requireMock<typeof ArchiveIoRunner>(
      '../../archive/archive-io-runner',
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

  /** The archived Git snapshots a verify reads are lost, as a prune leaves them. */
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

  /**
   * The archive's Git checkout removal fails once, after its quarantine move,
   * as a file Git can't remove would leave it. Every archive IO request runs
   * through the engine the runner mock above calls.
   */
  function failCheckoutRemovalOnce(): void {
    const engine = jest.requireActual<typeof ArchiveIoEngine>(
      '../../archive/archive-io-engine',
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

  /** Auto Delete inside the target's lease, as the sweep and an armed deletion call it. */
  /**
   * Auto Delete of a single-repo worktree; `revalidate` makes it the
   * inactivity removal, which pins the row's activity it judged.
   */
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

  describe('discard', () => {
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

    describe('a project deletion stopped right after its quarantine move is verified at discard, before any journal write', () => {
      /** `edited`: the checkout has an uncommitted change, so its snapshot is a commit of its own. */
      async function stoppedProjectDeletion(edited = false): Promise<{
        row: WorktreeData;
        described: Record<string, unknown>;
        journal: Record<string, unknown> | null;
      }> {
        const row = await createWorktree('removal/verify');
        if (edited)
          await writeFile(path.join(checkoutOf(row), 'README.md'), 'edited\n');
        await interruptedArchive(
          row,
          'prepare-teardown',
          'stops-after',
          'project-deletion',
        );
        const described = await describeDiscard(row);
        expect(described).toMatchObject({
          status: 'discardable',
          verifyAtDiscard: 'quarantine-against-snapshots',
        });
        const journal = await journalOf(row);
        effects.length = 0;
        return { row, described, journal };
      }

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
          const { row, journal } = await stoppedProjectDeletion(true);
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

  describe('T3b: project deletion archives each worktree with its teardown', () => {
    beforeEach(() => {
      // This host has no browser task registry, and its worktrees have no browser tasks.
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
      'a failing member teardown still runs the others, then refuses before the root teardown and removes nothing',
      async () => {
        const MEMBERS = 'members';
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
  });

  describe('a chat project', () => {
    const CHOSEN = 'shop';
    const OTHER = 'shop-2';
    const TASK = 'task-a';
    const createdAt = '2026-09-01T00:00:00.000Z';

    const remove = (projectId: string): Promise<unknown> =>
      invoke(IPC_CHANNELS.chatProjectDelete, {
        projectId,
        chatDisposition: 'delete',
      });
    const isListed = async (projectId: string): Promise<boolean> =>
      (await readAllSidebarItems()).items.some(({ id }) => id === projectId);
    const filesOfOther = async (): Promise<Record<string, string>> => {
      const files: Record<string, string> = {};
      for (const entry of await readdir(getWorkspaceDir(OTHER), {
        recursive: true,
        withFileTypes: true,
      }).catch(() => []))
        if (entry.isFile()) {
          const file = path.join(entry.parentPath, entry.name);
          files[file] = await readFile(file, 'base64');
        }
      return files;
    };

    beforeEach(async () => {
      spies.push(
        jest
          .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
          .mockResolvedValue([]),
      );
      await writeJson(getWorkspaceIndexFilePath(), {
        version: 1,
        workspaces: [CHOSEN, OTHER].map((id, order) => ({
          id,
          name: 'Shop',
          type: 'cowork',
          color: 'blue',
          collapsed: false,
          order,
        })),
      });
      for (const id of [CHOSEN, OTHER]) {
        await writeJson(getWorkspaceConfigPath(id), {
          version: 1,
          type: 'cowork',
          cowork: { createdAt },
        });
        await mkdir(path.join(getWorkspaceDir(id), 'home'), {
          recursive: true,
        });
        await writeFile(
          path.join(getWorkspaceDir(id), 'home', 'notes.md'),
          `Notes of ${id}`,
        );
      }
      await writeJson(getWorkspaceWorkEntriesFilePath(OTHER), {
        version: 1,
        entries: [{ id: TASK, title: 'Task', createdAt }],
      });
      for (const worktreeId of ['home', TASK]) {
        await writeChatTabsSnapshotForTests(OTHER, worktreeId, {
          version: 1,
          tabs: [
            {
              id: `chat-${worktreeId}`,
              title: 'Chat',
              messages: [],
              createdAt,
            },
          ],
          activeTabId: `chat-${worktreeId}`,
        });
        const attachments = getWorktreeAttachmentsDir(OTHER, worktreeId);
        await mkdir(attachments, { recursive: true });
        await writeFile(path.join(attachments, 'attached.txt'), worktreeId);
      }
      await refreshWorkspaceRegistries();
      registerChatProjectHandlers({
        dispatcher: runtime,
        resolveCaller: (): CanopyCallerDescriptor => USER,
      });
      await listWorkEntries(OTHER);
    });
    afterEach(() => {
      coworkMigrationMapTestExports.resetCache();
    });

    it.each([
      'finished',
      'stopped after the project had left the list',
    ] as const)(
      'is the only project that goes when its deletion %s and is asked for again, also when its ID is the older ID of another project',
      async (first) => {
        await writeCoworkMigrationMap({ [CHOSEN]: OTHER });
        const saved = await filesOfOther();
        expect(Object.keys(saved).length).toBeGreaterThanOrEqual(7);

        if (first === 'finished') await remove(CHOSEN);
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
          expect(await rejectionOf(remove(CHOSEN))).toContain(
            'A file is in use',
          );
          purge.mockRestore();
        }
        await settleDetachedWork();
        const afterFirst = {
          other: await filesOfOther(),
          otherIsListed: await isListed(OTHER),
          isListed: await isListed(CHOSEN),
        };
        const kept = { other: saved, otherIsListed: true, isListed: false };
        expect(afterFirst).toEqual(kept);

        const [again] = await Promise.allSettled([remove(CHOSEN)]);
        await settleDetachedWork();
        expect({
          other: await filesOfOther(),
          otherIsListed: await isListed(OTHER),
          isListed: await isListed(CHOSEN),
          again: again.status,
        }).toEqual({ ...kept, again: 'rejected' });
      },
      TEST_TIMEOUT_MS,
    );

    it(
      'stays when its deletion is asked for by its older ID',
      async () => {
        await writeCoworkMigrationMap({ 'older-shop': OTHER });
        const saved = await filesOfOther();
        const [answer] = await Promise.allSettled([remove('older-shop')]);
        await settleDetachedWork();
        expect({
          other: await filesOfOther(),
          otherIsListed: await isListed(OTHER),
          answer: answer.status,
        }).toEqual({ other: saved, otherIsListed: true, answer: 'rejected' });
        expect(await rejectionOf(remove('older-shop'))).toContain(
          'Chat project not found',
        );
      },
      TEST_TIMEOUT_MS,
    );
  });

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

    /** The renderer's archive (locked) or Delete (unlocked). */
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

    it.each([
      ['core.worktree.archive', wireArchive, 'archived'],
      ['core.worktree.delete', deleteOnTheWire, 'deleted'],
    ] as const)(
      '%s refuses a list written before the commit log, before any effect',
      async (_, remove, verb) => {
        const row = await createWorktree('removal/unlogged-list');
        const refused = `This worktree's revision can't be verified yet, so it wasn't ${verb}.`;
        // The same rows, rewritten outside the commit log ('diverged').
        const list = getWorkspaceWorktreesFilePath(PROJECT_ID);
        await writeFile(list, `${await readFile(list, 'utf8')}\n`);
        expect(await rejectionOf(remove(row))).toContain(refused);
        // A list the commit log has never seen ('untracked'), as one written
        // before the log: the same list under an empty log.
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
          await rejectionOf(
            archiveWithTeardown(row, {
              expectedCreatedAt: '2000-01-01T00:00:00.000Z',
            }),
          ),
        ).toContain('changed after archive was requested');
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

    it(
      "the multi-repo channel runs each member's teardown between the root scripts, then archives",
      async () => {
        const MEMBERS = 'members-archive';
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

        expect(
          await invoke(IPC_CHANNELS.workspaceArchiveWorktree, {
            workspaceId: MEMBERS,
            worktreeId,
            expectedCreatedAt: row.createdAt,
            lockAfterArchive: true,
            typedRefusal: true,
            runTeardown: true,
          }),
        ).toMatchObject({ success: true });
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

  /** The audit day file a persisted-only observability purge reads. */
  const auditDayFile = (): string =>
    getAgentObservabilityAuditDayFilePath('2026-01-01');

  /** One agent audit entry per worktree, as a chat turn there records it. */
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

  /** Whether the worktree's seeded audit entry is still stored. */
  async function observabilityKept(row: WorktreeData): Promise<boolean> {
    return ((await contentsOf(auditDayFile())) ?? '').includes(row.uuid);
  }

  // The D1a and D1b traces' answers: ids, times, hashes and generated names
  // differ per run, also inside an error's serialized copy.
  const VOLATILE =
    /(\\?")(operationId|createdAt|displayName|confirmation|revision|referenceId|occurredAt)\1:(?:\1[^"\\]*\1|\d+)/g;

  // CAN-4737 D1a: the single-repo archive and delete, pinned as a trace before
  // their orchestration moves into core-runtime. Each row records the journal
  // phases in order, the setup cancel, teardown runs and drain, the window
  // broadcasts, the answer and what is left; the move must leave every trace
  // unchanged. The expected traces were captured from the path before the move.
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
        /** Its seeded observability audit entry is still stored. */
        observability: boolean;
      };
    }
    const journal: string[] = [];
    const broadcasts: string[] = [];

    beforeEach(() => {
      journal.length = 0;
      broadcasts.length = 0;
      // Every journal write records each step's intent and completion. Each
      // phase is listed once, in intent order (the lifecycle queues intents),
      // with its latest state: concurrent steps such as the sidecar cleanups
      // complete in any order.
      const positions = new Map<string, number>();
      // Journal writes go through core-daemon's writer (CAN-9912 D3-3a).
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
        jest
          .spyOn(windowSend, 'sendToAllWindows')
          .mockImplementation((channel: string) => {
            broadcasts.push(channel);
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

    /** The answer, with the row's id and the test root made stable. */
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
        broadcasts: [...broadcasts],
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
          'worktree-archive checkout-removal done',
          'worktree-archive checkout-directory-removal done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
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
          'worktree-archive browser-retirement done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: ['workspace:worktrees-updated'],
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
          archived: false,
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
    /** Switches the checkout's branch during the archive's live drain. */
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
        // The confirmation's keep-branch choice, as the app sends it.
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
          // Armed on both drains: the archive's own, and the live-resource
          // port's, which calls its drain inside its own module.
          const drained = new Error('drain exploded');
          // spyOn returns the harness's existing spies.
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
        // Automations' rollback of a failed setup: no archive is kept.
        name: 'an internal rollback that keeps no archive',
        branch: 'trace/rollback',
        removal: (row) =>
          archiveInternally(row, { archiveTrigger: 'internal-rollback' }),
      },
      {
        // An external project's import removes the branch it created.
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
        // Pruned too: whether Git still registers a deleted checkout depends
        // on the platform (macOS's /var symlink defeats the path match).
        arrange: async (row) => {
          await rm(checkoutOf(row), { recursive: true, force: true });
          git(repo, ['worktree', 'prune']);
        },
      },
      {
        // An intent-to-add file refuses the Git snapshot: files only (v3).
        name: 'an app archive of a checkout the Git snapshot refuses',
        branch: 'trace/files-only',
        removal: (row) => archiveFromApp(row),
        arrange: async (row) => {
          await writeFile(path.join(checkoutOf(row), 'pending.txt'), 'new\n');
          git(checkoutOf(row), ['add', '-N', 'pending.txt']);
        },
      },
      {
        // Auto Delete pins the activity it judged; a touch since refuses.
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
        // The branch check before the archive passes; the capture's fails.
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
        broadcasts.length = 0;

        expect(await traceOf(row, branch, () => removal(row))).toEqual(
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

  // CAN-4737 D1b: the multi-repo archive and delete, pinned as D1a pins the
  // single-repo ones, before their orchestration moves into core-runtime. A
  // project has members `api` and `web` and, unless a row says otherwise, a
  // source repository for its root; `left` records each member's and the
  // root's checkout and branch. The expected traces were captured from the
  // path before the move.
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
      /** Each checkout or directory removal under a worktree, in call order. */
      removals: string[];
      answer: unknown;
      /** One per worktree, in creation order. */
      left: {
        repos: Record<string, CheckoutLeft>;
        row: boolean;
        archived: boolean;
        journal: boolean;
        /** Its seeded observability audit record is still stored. */
        observability: boolean;
      }[];
    }
    interface MultiRepoProject {
      /** Member repository paths, by member id. */
      repos: Record<string, string>;
      source?: string;
    }
    interface MultiRepoWorktree {
      row: WorktreeData;
      /** The root checkout, resolved while the row still names it. */
      dir: string;
    }
    const journal: string[] = [];
    const broadcasts: string[] = [];
    const removals: string[] = [];
    /** The worktrees whose removals are labelled, set once each is created. */
    let labelled: readonly MultiRepoWorktree[] = [];
    let realRoot = '';

    /**
     * `root`, a member id, `old` for a stale child, or `quarantine` for the
     * archive's quarantine sibling; `-2` marks the second worktree. Paths
     * outside every worktree are not removals of one.
     */
    function removalLabel(target: string): string | undefined {
      // Git reports macOS's /var temporary root as /private/var.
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
      broadcasts.length = 0;
      removals.length = 0;
      labelled = [];
      realRoot = await realpath(root);
      // Every checkout or directory removal reaches one of these, from
      // develop's archive body and from core's through the same host helpers
      // (the helpers themselves are module-internal and can't be spied):
      // the archive worker's Git worktree and quarantine removals, Git's
      // removal of a registered checkout under its repository's lock, and
      // the physical removal of a directory.
      const engine = jest.requireActual<typeof ArchiveIoEngine>(
        '../../archive/archive-io-engine',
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
      // As D1a's, except each step keeps its own entry: a multi-repo archive
      // repeats a phase per repository, and that count and order is its trace.
      const positions = new Map<string, number>();
      // Journal writes go through core-daemon's writer (CAN-9912 D3-3a).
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
        jest
          .spyOn(windowSend, 'sendToAllWindows')
          .mockImplementation((channel: string) => {
            broadcasts.push(channel);
          }),
      );
    });

    /** A source repository with the root files a project root needs. */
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
      fixture?: 'no-source' | 'member-group',
    ): Promise<MultiRepoProject> {
      const repos: Record<string, string> = {};
      for (const id of ['api', 'web']) {
        await mkdir(path.join(root, id));
        repos[id] = createRepository(path.join(root, id));
      }
      // A second member on api's repository shares its checkout and branch.
      if (fixture === 'member-group') repos['api-alias'] = `${repos.api}/`;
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

    /** The app's create, or the wire's when only some members are included. */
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
      // A create that needed repair would make every trace below meaningless.
      if (project.source && !(await exists(path.join(dir, '.git'))))
        throw new Error('The project root was not checked out');
      if (!(await exists(path.join(dir, 'repos', 'api'))))
        throw new Error('The api member was not checked out');
      return { row, dir };
    }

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

    /** The answer, with the rows' ids, checkout names and the test root made stable. */
    function stable(value: unknown, rows: readonly WorktreeData[]): unknown {
      // Git reports macOS's /var temporary root as /private/var.
      let text = JSON.stringify(value)
        .split(realRoot)
        .join('<root>')
        .split(root)
        .join('<root>');
      rows.forEach((row, index) => {
        const suffix = index === 0 ? '' : `-${index + 1}`;
        text = text.split(row.uuid).join(`<worktree${suffix}>`);
        // The checkout directory is named after the generated display name.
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

    /** Member teardowns run concurrently; each run of them is listed sorted. */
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
      // A deleted project leaves no list, archives or journals to read.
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
        // Without a source repository the root has no branch.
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
        broadcasts: [...broadcasts],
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

    /** Automations' rollback of a failed setup: no archive is kept. */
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

    // Filled from a capture run on the code before the move.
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
          'worktree-archive checkout-removal done',
          'worktree-archive checkout-directory-removal done',
          'worktree-archive checkout-removal done',
          'worktree-archive checkout-directory-removal done',
          'worktree-archive checkout-removal done',
          'worktree-archive checkout-directory-removal done',
          'worktree-archive pipeline-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
          'worktree-archive turn-diff-cleanup done',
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
          'worktree-archive browser-retirement done',
          'worktree-archive deferred-browser-retirement done',
          'worktree-archive watcher-commit done',
          'worktree-archive temporary-workspace-cleanup done',
        ],
        effects: ['drain live state'],
        broadcasts: [],
        removals: ['api', 'web', 'root'],
        answer: {
          resolved: {
            status: 'archived',
            success: true,
            warnings: [
              'Local branches were preserved because their deletion could not be safely verified.',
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
            archived: false,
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
      /** Creates the worktree on the wire with only these members. */
      includedRepositoryIds?: string[];
      /** A second worktree, created after the first. */
      alsoBranch?: string;
      arrange?: (
        worktree: MultiRepoWorktree,
        project: MultiRepoProject,
      ) => Promise<void> | void;
      removal: (worktree: MultiRepoWorktree) => Promise<unknown>;
    }
    const cases: MultiRepoCase[] = [
      {
        // A retained v2 container: children, then the root, each with its
        // branch deletion.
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
        // The other members' teardowns still run; the root's after-teardown
        // does not, and nothing is removed.
        name: 'an app archive whose member teardown fails',
        branch: 'trace/teardown-failed',
        removal: ({ row }) => archiveFromApp(row, { runTeardown: true }),
        arrange: failApiTeardown,
      },
      {
        // The branch check before the archive passes; the retained
        // container's root, captured after the drain, refuses.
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
        // A failed restore's rollback of its destination, as it calls it.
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
        // As D1a's import row: the branches are recorded in the row's journal
        // before any checkout is removed.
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
        // The gone member records no branch to delete; the others do.
        name: 'a rollback with its branches of a member checkout already gone',
        branch: 'trace/member-gone',
        removal: ({ row }) => rollback(row, { deleteBranch: true }),
        // Pruned too: whether Git still registers a deleted checkout depends
        // on the platform (macOS's /var symlink defeats the path match).
        arrange: async ({ dir }, { repos }) => {
          await rm(path.join(dir, 'repos', 'api'), {
            recursive: true,
            force: true,
          });
          git(repos.api, ['worktree', 'prune']);
        },
      },
      {
        // One checkout, at the owner's folder, and one branch deletion.
        name: 'a rollback of two members sharing one repository',
        branch: 'trace/member-group',
        fixture: 'member-group',
        removal: ({ row }) => rollback(row),
      },
      {
        // A folder under repos/ no member owns, as a removed member leaves.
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
        // An intent-to-add file refuses the Git snapshot: files only (v3).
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
        // A split's teardown of its source worktree, as it calls it when the
        // root is archived.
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
          // This host has no browser task registry, as in T3b.
          spies.push(
            jest
              .spyOn(browserLifecycle, 'prepareWorkspaceBrowserRetirement')
              .mockResolvedValue([]),
          );
        },
      },
      {
        // The Delete the app sends for a worktree whose directory is gone: no
        // archive is kept, and the branches it can't verify are preserved
        // with a warning.
        name: "the app's Delete with its branches of a worktree already gone",
        branch: 'trace/worktree-gone',
        removal: ({ row }) =>
          archiveFromApp(row, {
            lockAfterArchive: false,
            deleteBranch: true,
            deleteWithoutRetentionIfMissing: true,
          }),
        // Pruned too, in every repository, so macOS and Linux take the same
        // path (macOS's /var symlink defeats Git's path match).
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
        broadcasts.length = 0;
        removals.length = 0;

        const trace = await traceOf(worktrees, project, () =>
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
        // The timeout adds no warning, and none of this host's own warnings
        // marks cleanup, so only the retirement's report can mark it.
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

  // CAN-9079: the set_work_entry_auto_delete tool surface, as the
  // Orchestrator's SetProjectWorkEntryAutoDelete calls it, on a target that is
  // idle at the call removes it then, through the same attempt the scheduler
  // makes, instead of leaving an arm that waits for activity.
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

    // CAN-9569: the cases review f786cd1b found, and the races around them.
    /** Busy reasons as the arm reads them; `busy()` decides per call. */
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
    /** Runs `effect` when the idle attempt reads the branches, after the busy check. */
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

    /**
     * A busy arm stored by an earlier call, then a cancelled call on the idle
     * target. `busy` and `onBusyRead` steer each busy read.
     */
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
        // The first read is the caller's; the second is under the lease.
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
        // After the branch read: the late re-check, then the snapshot's read.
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

    // CAN-9654: a cancel that lands while the arms file is written, after
    // its guard, commits nothing: the write checks right before its rename.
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

    // CAN-9654: the lease recheck ends the attempt before removal starts, so
    // the call clears the earlier arm; a cancel during that write clears none.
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

    // CAN-9654: an Orchestrator whose MCP request drops, while its turn is
    // still running, cancels the call; the idle target stays and is not armed.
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
        );
        const service = new McpHttpProxyService();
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
              // As the real runtime: one destination for both (CAN-9801's
              // ambient gate reads `watcherDestination`).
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
          req.end(body);
          await atBusyRead;
          // The agent's client goes away while the call reads the target.
          const closed = new Promise<void>((resolve) =>
            req.on('close', resolve),
          );
          req.destroy();
          await closed;
          await new Promise((resolve) => setTimeout(resolve, 200));
          release();
          // The arm writer runs the call to its end before this listing.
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

  // CAN-10089: Settings → Git "Archive on merge" reads the stored pull request
  // state on every refresh. A merge refused once, or first seen already
  // merged, still arms; each merge arms once, so a disarm stays.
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
        // CAN-10677: a merge deletes with retention (restorable from Deleted),
        // never a locked archive; keeping one stays a person's choice.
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

        // The scheduler removes it into Deleted: an unlocked archive that
        // retention purges. Only the scheduler's own waits are skipped.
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
        // After the cutoff, before the worktree existed: a restored worktree.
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
        // Resolved by the first preferences read the scheduler makes, so the
        // test awaits that read instead of polling for it.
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

        // Unreadable preferences during removal evaluation must never disarm.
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
          // Skip only the scheduler's own wait (its settle window and read
          // backoff, both scheduled as `run`). Daemon read deadlines keep real
          // time: compressing those made every sidebar read time out under CI
          // load, so evaluation stayed degraded and never read the setting.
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
          // The setting is read only on the second pass, after the settle
          // window; the test's own timeout bounds a missing read.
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

    /** Runs the scheduler until `done`, skipping only its own waits. */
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
        // The minute tick, which tries a busy arm again.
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
        // Each phase fails one read the check makes, as a spawn error, a lock
        // timeout or a degraded daemon read surfaces in production.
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

        // Logged once per reason, not on every try.
        const logged = (reason: string): number =>
          warn.mock.calls.filter(([message]) => message.includes(reason))
            .length;
        const reasons = {
          head: 'Git could not read the checkout',
          status: 'Git could not read the checkout',
          setting: 'the Delete on merge setting could not be read',
        };
        // Three more failed reads once the check has logged its reason (other
        // modules read preferences too): every try keeps the arm.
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
          // Preferences outlive the test; later ones expect the setting on.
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
        // The merge predates the restarted cutoff, so it stays unarmed.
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
              // The first reply is lost after the daemon committed.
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
});

// CAN-10089: an arm asked for removal, so a chat-completion watcher whose
// chat is idle and hasn't changed for 10 minutes no longer holds its target
// (catfish and capybara waited on "1 watcher" for days). Its destination is
// still held, and inactivity Auto Delete keeps every watcher.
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
    root = await mkdtemp(path.join(os.tmpdir(), 'canopy-archive-branch-'));
    await mkdir(path.join(root, 'repos'), { recursive: true });
    repo = createRepository(path.join(root, 'repos'));
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    uninstallRowSource();
    await closeChatSearchService();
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

  afterEach(async () => {
    await settleDetachedWork();
    await closeChatSearchService();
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

  /** A worktree on `branchName` whose checkout git then renames to `renamed`. */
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
      // A typed caller also gets the error, so it rolls back and confirms
      // again.
      expect(
        await refusalOf(archiveConfirmed(row, 'archive/old', false, true)),
      ).toMatchObject({ code: 'external.worktree_branch_changed' });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the refusal comes before any removal step: journal, chats, files, branch, row and archive store are untouched',
    async () => {
      const row = await renamedAfterConfirm('archive/keep', 'archive/moved');
      const checkout = getWorktreeDir(PROJECT, row.uuid);
      await writeFile(path.join(checkout, 'uncommitted.txt'), 'work\n');
      await writeChatTabsSnapshotForTests(PROJECT, row.uuid, {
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

      // No removal journal was written, so recovery has nothing to offer.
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
      // The refusal's own read is older than the branch git shows now.
      jest
        .spyOn(branchCheck, 'readCheckoutBranch')
        .mockResolvedValueOnce({ kind: 'branch', name: 'archive/older' });
      await refusalOf(archiveConfirmed(row, 'archive/asked', false));

      expect((await rowOf(row.uuid)).branchName).toBe('archive/now');
    },
    TEST_TIMEOUT_MS,
  );

  // CAN-7042: a caller that opts in to typed refusals never sees its first
  // stranded archive attempt as an unexpected error.
  describe('CAN-7042 typed answer for a stranded core.worktree.archive attempt', () => {
    const interruptedArchive =
      'An interrupted archive needs manual recovery. Preserve its remaining checkout, retained payload and journals.';
    /** Awaited before an archive I/O request, ahead of its fault. */
    let gate:
      | ((request: ArchiveIoOperationRequest) => Promise<void>)
      | undefined;
    let fault: ((request: ArchiveIoOperationRequest) => void) | undefined;
    let row: WorktreeData;
    let created = 0;

    beforeEach(async () => {
      gate = undefined;
      fault = undefined;
      // The file's archive-io-runner mock calls the real engine per request.
      const engine = jest.requireActual<{
        executeArchiveIoRequest: (
          request: ArchiveIoOperationRequest,
          ...rest: unknown[]
        ) => Promise<unknown>;
      }>('../../archive/archive-io-engine');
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
    /** Every lifecycle journal file, with its bytes. */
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
            // A second window's resume takes the stranded journal over.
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
