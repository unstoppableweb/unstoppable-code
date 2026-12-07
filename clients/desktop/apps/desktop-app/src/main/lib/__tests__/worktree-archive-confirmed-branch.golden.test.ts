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
import * as liveCleanup from '../worktree-live-cleanup';
import * as scriptExecution from '../script-execution';
import { CoreWorktreeArchiveParamsSchema } from '@canopy/protocol/canopy-core';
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
  const spies: { mockRestore: () => void }[] = [];

  beforeAll(() => {
    uninstallRowSource = installDesktopWorktreeRowSource();
  });

  afterAll(() => {
    uninstallRowSource();
  });

  beforeEach(async () => {
    effects.length = 0;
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
            effects.push(`run ${run.script.scriptName}`);
            return Promise.resolve({
              runId: run.runId ?? 'run',
              logRef: null,
              response: {
                success: true,
                exitCode: 0,
                output: '',
                timedOut: false,
                durationMs: 0,
              },
            });
          },
        ),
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
    runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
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
   * An app archive that stops at one archive IO step: before it runs
   * (`fails`), or right after it (`stops-after`), as a crash there would
   * leave it.
   */
  async function interruptedArchive(
    row: WorktreeData,
    step: 'prepare-teardown',
    how: 'fails' | 'stops-after',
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
      invoke(IPC_CHANNELS.worktreeArchive, {
        projectId: PROJECT_ID,
        worktreeId: row.uuid,
        expectedCreatedAt: row.createdAt,
      }),
    );
    setArchivedContainerGitIoExecutorForTests();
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
