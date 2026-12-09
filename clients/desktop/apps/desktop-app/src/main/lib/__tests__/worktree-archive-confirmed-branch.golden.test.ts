// CAN-9079: an archive confirmed for a branch, through the real worktree:archive
// IPC handler, real Git and the routed W5 authority on a temporary data dir.
// When the checkout's branch changed since confirmation, the refusal is a typed
// external app error that touches nothing and records the branch git shows,
// so confirming again names it and archives.
import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof IdentityTestHost
    >('@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host')
    .createTsxWorkerThreads(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  })),
}));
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

import { execFileSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS, type WorktreeData } from '@canopy/desktop-shared/types';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import { access } from 'node:fs/promises';
import type * as ArchiveIoRunner from '../../archive/archive-io-runner';
import type * as ArchiveIoEngine from '../../archive/archive-io-engine';
import * as liveCleanup from '../worktree-live-cleanup';
import * as scriptExecution from '../script-execution';
import * as scriptsService from '../../services/scripts-service';
import {
  CoreWorktreeArchiveParamsSchema,
  CoreWorktreeDeleteParamsSchema,
} from '@canopy/protocol/canopy-core';
import { registerProjectHandlers } from '../../ipc/projects';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { removeWorkspaceTarget } from '../auto-archive';
import * as autoArchive from '../auto-archive';
import * as autoArchiveBranches from '../auto-archive-branches';
import * as windowSend from '../window-send';
import { withWorkspaceTargetAutoArchiveLease } from '../workspace-target-exclusion';
import * as browserLifecycle from '../../browser/browser-profile-lifecycle';
import { BrowserRetirementTimeoutError } from '../browser-retirement-deadline';
import { warningRequiresDestructiveCleanup } from '../worktree-service';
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
  getWorkspaceIndexFilePath,
  getWorktreeDataDir,
  getWorktreeDir,
  getWorkspaceWorktreesFilePath,
  installDesktopWorktreeRowSource,
} from '../paths';
import { writeChatTabsSnapshotForTests } from '../chat-tabs';
import { readWorkspaceDestructiveRecoveries } from '../w5-destructive-recovery';
import { readWorkspaceWorktrees } from '../workspace-persistence';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { registerWorktreeHandlers } from '../../ipc/worktrees';
import * as branchCheck from '../worktree-archive-branch-check';
import { listWorktreeRecovery } from '../worktree-recovery-description';
import { existsSync } from 'node:fs';
import type { ArchiveIoOperationRequest } from '../../archive/archive-io-protocol';
import type { ArchiveWorktreeResponse } from '@canopy/desktop-shared/types';
import type { DestructiveRecoveryRecord } from '../w5-destructive-recovery';
import { getWorktreeItemStore } from '../worktree-item-store';
import { getWorkspaceDir } from '../paths';
import {
  disarmWorkEntryAutoDeleteByUser,
  listWorkEntryAutoDeleteSnapshots,
  setWorkEntryAutoDeleteFromAgent,
} from '../work-entry-auto-delete';
import { readArms } from '../work-entry-auto-delete/store';
import * as botEntryGuard from '../../bots/bot-entry-guard';
import { getWorkspaceWorkEntryAutoDeleteFilePath } from '../paths';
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

/** A clone of a bare origin with `main` pushed; user Git config can't leak in. */
function createRepository(root: string): string {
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
  return work;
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

  afterAll(() => {
    uninstallRowSource();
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
    // The project's own teardown, which an archive or discard from main never runs.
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
  ): Promise<{ expectedRevision: number; expectedCreatedAt: string }> {
    const read = await runtime.query(
      'core.worktree.get',
      { scope: { workspaceId: PROJECT_ID }, worktreeId: row.uuid },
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
  ): Promise<unknown> {
    return runtime.instruction(
      'core.worktree.archive',
      CoreWorktreeArchiveParamsSchema.parse({
        scope: { workspaceId: PROJECT_ID },
        worktreeId: row.uuid,
        ...read,
        archived: true,
      }),
      { caller: WIRE },
    );
  }

  async function deleteOnTheWire(row: WorktreeData): Promise<unknown> {
    const meta = { idempotencyKey: `removal-delete-${row.uuid}` };
    return runtime.instruction(
      'core.worktree.delete',
      CoreWorktreeDeleteParamsSchema.parse({
        scope: { workspaceId: PROJECT_ID },
        worktreeId: row.uuid,
        ...(await readForWire(row)),
        _meta: meta,
      }),
      { caller: WIRE, metadata: meta },
    );
  }

  /** Auto Delete inside the target's lease, as the sweep and an armed deletion call it. */
  function autoDelete(
    row: WorktreeData,
    teardown: 'error' | 'force',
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
          inactivityDays: 7,
          worktree: row,
        },
        { mode: 'delete', teardown, branch: { kind: 'keep' } },
        'auto-delete',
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

  describe('archive and delete from the app or the wire run no teardown (D-4(a))', () => {
    it(
      "the app's archive and core.worktree.delete each drain live state, then remove the checkout and keep an archive",
      async () => {
        const archived = await createWorktree('removal/app-archive');
        const deleted = await createWorktree('removal/wire-delete');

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
