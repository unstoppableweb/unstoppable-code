// CAN-4098 L6-0 capture: main's worktree removal effects on the unchanged
// lifecycle, before archive, restore and repair move into core. Driven
// through the real IPC handlers, desktop dispatcher and wire host, over the
// routed W5 record store, Git, script resolution and archive IO engine; every
// worktree is a legacy row whose checkout name is not its UUID. Only the
// script process is faked: it records each script main launches, in order.
import { installRoutedW5GoldenStore } from './fixtures/w5-routed-golden-store';
import type * as ArchiveEngine from '../../archive/archive-io-engine';
import type {
  ArchiveIoOperationRequest,
  ArchiveIoOperationType,
  ArchiveIoResultMap,
} from '../../archive/archive-io-protocol';
jest.mock('../../archive/archive-io-runner', () => ({
  // The real filesystem engine, without the Electron utility process.
  runArchiveIoRequest: async (
    request: ArchiveIoOperationRequest,
  ): Promise<ArchiveIoResultMap[ArchiveIoOperationType]> =>
    jest
      .requireActual<typeof ArchiveEngine>('../../archive/archive-io-engine')
      .executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
}));

/** Effects in the order main runs them; read by the fakes below. */
const mockEffects: string[] = [];
/** Scripts, named as recorded, whose process exits 1. */
const mockFailing = new Set<string>();
import type * as ScriptsService from '../../services/scripts-service';
jest.mock('../../services/scripts-service', () => ({
  ...jest.requireActual<typeof ScriptsService>(
    '../../services/scripts-service',
  ),
  cancelWorktreeSetup: (): Promise<void> => {
    mockEffects.push('cancel setup');
    return Promise.resolve();
  },
}));
import type * as ScriptExecution from '../script-execution';
jest.mock('../script-execution', () => ({
  ...jest.requireActual<typeof ScriptExecution>('../script-execution'),
  // The script process: main has resolved the configured command and found
  // its checkout by now, so a teardown it skips never reaches here.
  runDesktopScript: (
    run: ScriptExecution.DesktopScriptRun,
  ): Promise<ScriptExecution.DesktopScriptRunOutcome> => {
    const name =
      run.context.kind === 'workspace-repo'
        ? `${run.script.scriptName} ${run.context.repoId}`
        : run.script.scriptName;
    mockEffects.push(`run ${name}`);
    const failed = mockFailing.has(name);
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
}));
import type * as LiveCleanup from '../worktree-live-cleanup';
jest.mock('../worktree-live-cleanup', () => {
  const actual = jest.requireActual<typeof LiveCleanup>(
    '../worktree-live-cleanup',
  );
  return {
    ...actual,
    cleanupLiveWorktreeState: (
      ...args: Parameters<typeof actual.cleanupLiveWorktreeState>
    ): ReturnType<typeof actual.cleanupLiveWorktreeState> => {
      mockEffects.push('drain live state');
      return actual.cleanupLiveWorktreeState(...args);
    },
  };
});
const mockHandlers = new Map<
  string,
  (event: unknown, ...args: unknown[]) => Promise<unknown>
>();
jest.mock('../../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, ...args: unknown[]) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));
jest.mock('../../ipc/worktree-discovery', () => ({
  triggerDiscovery: jest.fn(),
}));
jest.mock('../post-archive-sync', () => ({
  queueTrackedGitHubWorktreeSync: jest.fn(),
}));
jest.mock('../../browser/browser-profile-lifecycle', () => ({
  prepareTaskBrowserRetirement: jest.fn(() => Promise.resolve('retirement')),
  settleFailedTaskBrowserRetirement: jest.fn(() => Promise.resolve()),
  retireRemovedBrowserTask: jest.fn(() => Promise.resolve()),
  prepareWorkspaceBrowserRetirement: jest.fn(() => Promise.resolve([])),
  commitTaskBrowserRetirement: jest.fn(() => Promise.resolve(false)),
  abortTaskBrowserRetirement: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../app-advisor/watchers', () => ({
  getAppAdvisorWatcherService: jest.fn(() => ({
    cancelLocalScope: jest.fn(() => Promise.resolve()),
    commitLocalScopeCancellation: jest.fn(() => Promise.resolve()),
    releaseLocalScopeFence: jest.fn(() => Promise.resolve()),
    cancelLocalWorkspace: jest.fn(() => Promise.resolve()),
    commitLocalWorkspaceCancellation: jest.fn(() => Promise.resolve()),
    releaseLocalWorkspaceFence: jest.fn(() => Promise.resolve()),
  })),
}));
jest.mock('../../chat-search/service', () => ({
  getChatSearchService: jest.fn(() => ({
    deleteWorkspaceDocs: jest.fn(() => Promise.resolve()),
    deleteWorktreeDocs: jest.fn(() => Promise.resolve()),
    worktreeContainerArchived: jest.fn(() => Promise.resolve()),
    worktreeContainerRestored: jest.fn(() => Promise.resolve()),
  })),
}));
jest.mock('../../ledger/lifecycle', () => ({
  registerLedgerLifecycleCaches: jest.fn(),
  captureLedgerWorkspaceIncarnations: jest.fn(() => Promise.resolve(null)),
  notifyLedgerWorkspaceDeleted: jest.fn(),
  notifyLedgerContainerArchived: jest.fn(),
}));
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    purgeWorktreeData: jest.fn(() => Promise.resolve()),
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
    interruptMatchingEntries: jest.fn(),
  })),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.mock('../desktop-telemetry', () => ({
  recordWorkspaceCrudTelemetry: jest.fn(),
  recordWorktreeCrudTelemetry: jest.fn(),
}));
import type * as CostLifecycle from '../../cost-index/lifecycle';
jest.mock('../../cost-index/lifecycle', () => ({
  ...jest.requireActual<typeof CostLifecycle>('../../cost-index/lifecycle'),
  prepareEntryCostArchive: jest.fn(() => Promise.resolve()),
  finishEntryCostArchive: jest.fn(() => Promise.resolve()),
}));
import type * as MainProcessLogging from '../main-process-logging';
jest.mock('../main-process-logging', () => ({
  ...jest.requireActual<typeof MainProcessLogging>('../main-process-logging'),
  logMainProcessWarn: jest.fn(),
}));

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import { __resetSidebarItemsStateForTests } from '../sidebar-items';
import { resetChatStateServiceForTests } from '../../services/chat-state-service';
import {
  readWorkspaceWorktrees,
  writeWorkspaceWorktrees,
} from '../workspace-persistence';
import { readDestructiveRecovery } from '../w5-destructive-recovery';
import { listArchivedContainerManifests } from '../archived-containers';
import { getArchivedContainerExecutionsDir } from '../paths';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CoreWorkspaceDeleteParamsSchema,
  CoreWorktreeArchiveParamsSchema,
  CoreWorktreeDeleteParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { registerProjectHandlers } from '../../ipc/projects';
import { registerWorkspaceHandlers } from '../../ipc/workspaces';
import { registerWorktreeHandlers } from '../../ipc/worktrees';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import { disposeElectronDaemonConnections } from '../../canopy-runtime/electron-daemon-access';
import { isRecord } from '../type-guards';
import { removeWorkspaceTarget } from '../auto-archive';
import { withWorkspaceTargetAutoArchiveLease } from '../workspace-target-exclusion';
import {
  acquireSplitDestinationWorktreeClaim,
  releaseSplitDestinationWorktreeClaim,
} from '../../services/split-lock-service';
import {
  createInitialState,
  normalizePipeline,
  saveExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor';
import { createElectronExecutionRuntime } from '../../pipelines/execution-runtime';
import {
  createW5BoundaryFixture,
  legacyWorktreeId,
} from './fixtures/w5-boundary-fixture';

jest.setTimeout(60_000);

let dir: string;
let root: string;
let repo: string;
let seededAt: string;
let closeW5Store: () => Promise<void>;
let runtime: DesktopCanopyDispatcher;
let originalDataDir: string | undefined;

/** The renderer, as the IPC handlers resolve it. */
const APP: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};
/** A wire client holding the lifecycle write grants. */
const WIRE: CanopyCallerDescriptor = {
  ...APP,
  clientInstanceId: 'agent-action:capture',
  grants: ['core.worktree.read', 'core.worktree.write', 'core.workspace.write'],
};

function ipc(channel: string, request: unknown): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} was not registered`);
  return Promise.resolve().then(() => handler({}, request));
}

let keys = 0;
const nextMeta = (): { idempotencyKey: string } => ({
  idempotencyKey: `capture-${(keys += 1)}`,
});

/** The revision and incarnation a wire client reads, then echoes. */
async function readForWire(
  workspaceId: string,
  worktreeId: string,
): Promise<{ expectedRevision: number; expectedCreatedAt: string }> {
  const read = await runtime.query(
    'core.worktree.get',
    { scope: { workspaceId }, worktreeId },
    { caller: WIRE },
  );
  return {
    expectedRevision: read.revision ?? 0,
    expectedCreatedAt: read.createdAt,
  };
}

/** Wire calls, as an agent or a Remote Control client sends them. */
const wireCall = {
  archiveWorktree: async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<unknown> =>
    runtime.instruction(
      'core.worktree.archive',
      CoreWorktreeArchiveParamsSchema.parse({
        scope: { workspaceId },
        worktreeId,
        ...(await readForWire(workspaceId, worktreeId)),
        archived: true,
      }),
      { caller: WIRE },
    ),
  deleteWorktree: async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<unknown> => {
    const meta = nextMeta();
    return runtime.instruction(
      'core.worktree.delete',
      CoreWorktreeDeleteParamsSchema.parse({
        scope: { workspaceId },
        worktreeId,
        ...(await readForWire(workspaceId, worktreeId)),
        _meta: meta,
      }),
      { caller: WIRE, metadata: meta },
    );
  },
  deleteWorkspace: (workspaceId: string): Promise<unknown> => {
    const meta = nextMeta();
    return runtime.instruction(
      'core.workspace.delete',
      CoreWorkspaceDeleteParamsSchema.parse({
        workspaceId,
        expectedRevision: 0,
        _meta: meta,
      }),
      { caller: WIRE, metadata: meta },
    );
  },
};

/** The UUID the legacy row `one` reads as; its checkout keeps the name. */
const id = (): string => legacyWorktreeId({ id: 'one', createdAt: seededAt });
const checkout = (): string => join(root, 'a', 'worktrees', 'one');

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args],
    { encoding: 'utf8', stdio: 'pipe' },
  ).trim();
}

function json(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

/** A finished workflow run recorded for a worktree, with a step log. */
async function seedExecution(
  executionId: string,
  worktreeId: string,
): Promise<string> {
  const runtime = createElectronExecutionRuntime();
  const state = createInitialState(
    normalizePipeline({
      name: 'Check',
      on: 'dispatch',
      jobs: { main: { steps: [{ id: 'work', run: 'echo ok' }] } },
    }),
    { cwd: dir, pipelineId: 'check', runtime, projectId: 'a', worktreeId },
    executionId,
  );
  state.status = 'success';
  await saveExecutionState(state, runtime.executionsDir);
  mkdirSync(join(runtime.executionsDir, executionId, 'logs'), {
    recursive: true,
  });
  writeFileSync(
    join(runtime.executionsDir, executionId, 'logs', 'work.log'),
    'ok',
  );
  return runtime.executionsDir;
}

async function rowNames(workspaceId = 'a'): Promise<string[]> {
  return (await readWorkspaceWorktrees(workspaceId)).map(
    (row) => row.displayName,
  );
}

async function archivedIds(workspaceId = 'a'): Promise<string[]> {
  return (await listArchivedContainerManifests(workspaceId)).map(
    (manifest) => manifest.originalWorktree?.uuid ?? manifest.id,
  );
}

beforeEach(async () => {
  mockEffects.length = 0;
  mockFailing.clear();
  resetChatStateServiceForTests();
  ({ dir, root, repo } = createW5BoundaryFixture((createdAt) => {
    seededAt = createdAt;
    return [{ id: 'one', branchName: 'old', createdAt }];
  }));
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = join(dir, 'data');
  __resetSidebarItemsStateForTests();
  closeW5Store = await installRoutedW5GoldenStore();
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
  const resolveCaller = (): CanopyCallerDescriptor => APP;
  registerWorktreeHandlers(() => null, { dispatcher: runtime, resolveCaller });
  registerWorkspaceHandlers(() => null, { dispatcher: runtime, resolveCaller });
  registerProjectHandlers(() => null, runtime, resolveCaller);
  // The project's own teardown, as its settings save it.
  json(join(root, 'a', 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: repo,
    repos: [],
    itemSortMode: 'manual',
    scripts: { teardown: 'echo down' },
  });
  git(repo, 'worktree', 'add', '-q', '-b', 'old', checkout());
});

afterEach(async () => {
  await settleDetachedWork();
  await disposeElectronDaemonConnections();
  setDesktopCanopyRuntime(null);
  await runtime.shutdown();
  mockHandlers.clear();
  await closeW5Store();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Project `m`: `api` and `docs` share one repository, so the legacy row
 * `topic` has one checkout for both at `repos/api` (CAN-8355), and `web` has
 * its own, even when the row includes only the alias `docs`. Returns the two
 * source repositories.
 */
function seedMultiRepo(includedRepoIds?: string[]): {
  shared: string;
  web: string;
} {
  const shared = join(dir, 'shared');
  const web = join(dir, 'web');
  for (const source of [shared, web]) {
    mkdirSync(source);
    git(source, 'init', '-q', '-b', 'main');
    git(source, 'commit', '-q', '--allow-empty', '-m', 'base');
  }
  const index: unknown = JSON.parse(
    readFileSync(join(root, 'index.json'), 'utf8'),
  );
  const workspaces =
    isRecord(index) && Array.isArray(index.workspaces)
      ? index.workspaces.filter(isRecord)
      : [];
  json(join(root, 'index.json'), {
    version: 1,
    workspaces: [
      ...workspaces,
      {
        id: 'm',
        name: 'Members',
        type: 'multi-repo',
        color: '#7C3AED',
        collapsed: false,
        order: 1,
      },
    ],
  });
  mkdirSync(join(root, 'm'));
  const teardown = { teardown: 'echo down' };
  json(join(root, 'm', 'workspace.json'), {
    version: 1,
    type: 'multi-repo',
    repos: [
      { id: 'api', name: 'api', repoPath: shared, scripts: teardown },
      { id: 'docs', name: 'docs', repoPath: shared, scripts: teardown },
      { id: 'web', name: 'web', repoPath: web, scripts: teardown },
    ],
    scripts: {
      'before-teardown': 'echo before',
      'after-teardown': 'echo after',
    },
  });
  json(join(root, 'm', 'worktrees.json'), {
    version: 1,
    worktrees: [
      {
        id: 'topic',
        branchName: 'topic',
        createdAt: seededAt,
        ...(includedRepoIds ? { includedRepoIds } : {}),
      },
    ],
  });
  git(shared, 'worktree', 'add', '-q', '-b', 'topic', memberCheckout('api'));
  git(web, 'worktree', 'add', '-q', '-b', 'topic', memberCheckout('web'));
  __resetSidebarItemsStateForTests();
  return { shared, web };
}
const topicId = (): string =>
  legacyWorktreeId({ id: 'topic', createdAt: seededAt }, 'm');
const memberCheckout = (member: string): string =>
  join(root, 'm', 'worktrees', 'topic', 'repos', member);

/**
 * Member teardowns run concurrently, each after its own filesystem checks, so
 * only their set is fixed: every listed member launches exactly once, between
 * `before` and `after`, and nothing else runs.
 */
function expectMemberTeardowns(
  before: string[],
  members: string[],
  after: string[],
): void {
  const end = before.length + members.length;
  expect(mockEffects.slice(0, before.length)).toEqual(before);
  expect(mockEffects.slice(before.length, end).sort()).toEqual(
    members.map((member) => `run teardown ${member}`).sort(),
  );
  expect(mockEffects.slice(end)).toEqual(after);
}

/**
 * `pre-log`: the seeded list, written before the commit log, whose revision
 * the wire can't verify. `logged`: the same rows rewritten from absence by a
 * logged W5 decision, as a list made in the app since then; they keep their
 * legacy names.
 */
type List = 'pre-log' | 'logged';
async function prepareList(workspaceId: string, list: List): Promise<void> {
  if (list === 'pre-log') return;
  const rows = await readWorkspaceWorktrees(workspaceId);
  rmSync(join(root, workspaceId, 'worktrees.json'));
  await writeWorkspaceWorktrees(workspaceId, rows);
}

function withSplitClaim(
  workspaceId: string,
  worktreeId: string,
  work: () => Promise<unknown>,
): Promise<unknown> {
  acquireSplitDestinationWorktreeClaim(workspaceId, worktreeId);
  return work().finally(() => {
    releaseSplitDestinationWorktreeClaim(workspaceId, worktreeId);
  });
}

describe('T3b: project deletion archives each worktree with its teardown', () => {
  it.each([
    [
      'the app (project:delete)',
      (): Promise<unknown> =>
        ipc(IPC_CHANNELS.projectDelete, { projectId: 'a' }),
    ],
    [
      'core.workspace.delete',
      (): Promise<unknown> => wireCall.deleteWorkspace('a'),
    ],
  ])(
    '%s cancels setup, runs teardown on the checkout, then drains live state, then removes the checkout',
    async (_, remove) => {
      await remove();

      expect(mockEffects).toEqual([
        'cancel setup',
        'run teardown',
        'drain live state',
      ]);
      expect(existsSync(checkout())).toBe(false);
      expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(
        checkout(),
      );
    },
  );

  it('a failed teardown refuses the deletion step-free: nothing removed, no recovery owed, and a retry succeeds', async () => {
    mockFailing.add('teardown');

    await expect(
      ipc(IPC_CHANNELS.projectDelete, { projectId: 'a' }),
    ).rejects.toThrow('Project deletion teardown failed: teardown exploded');

    expect(mockEffects).toEqual(['cancel setup', 'run teardown']);
    expect(existsSync(checkout())).toBe(true);
    expect(await rowNames()).toEqual(['one']);
    expect(await readDestructiveRecovery('a', id())).toBeNull();

    mockFailing.clear();
    mockEffects.length = 0;
    await ipc(IPC_CHANNELS.projectDelete, { projectId: 'a' });
    expect(mockEffects).toEqual([
      'cancel setup',
      'run teardown',
      'drain live state',
    ]);
    expect(existsSync(checkout())).toBe(false);
  });

  it('a deletion refused before the archive runs no teardown', async () => {
    await expect(
      withSplitClaim('a', id(), () =>
        ipc(IPC_CHANNELS.projectDelete, { projectId: 'a' }),
      ),
    ).rejects.toThrow(
      'Cannot delete a project while one of its worktrees is being split.',
    );

    expect(mockEffects).toEqual([]);
    expect(existsSync(checkout())).toBe(true);
    expect(await rowNames()).toEqual(['one']);
  });

  // CAN-8355: `docs` has no checkout of its own (it shares `repos/api`), so
  // its teardown finds no directory and is skipped as done; `api`'s runs once
  // in the shared checkout, even on a row that includes only `docs`.
  it.each([
    ['every member', undefined],
    ['the alias `docs` and `web`', ['docs', 'web']],
  ])(
    'a multi-repo worktree of %s runs root, each member with a checkout, then root teardown, and removes every member checkout once',
    async (_, includedRepoIds) => {
      const { shared, web } = seedMultiRepo(includedRepoIds);

      await ipc(IPC_CHANNELS.workspaceDelete, { workspaceId: 'm' });

      expectMemberTeardowns(
        ['cancel setup', 'run before-teardown'],
        ['api', 'web'],
        ['run after-teardown', 'drain live state'],
      );
      expect(existsSync(join(root, 'm', 'worktrees', 'topic'))).toBe(false);
      expect(git(shared, 'worktree', 'list', '--porcelain')).not.toContain(
        memberCheckout('api'),
      );
      expect(git(web, 'worktree', 'list', '--porcelain')).not.toContain(
        memberCheckout('web'),
      );
    },
  );

  it('a failing member teardown still runs the others, then refuses before the root teardown and removes nothing', async () => {
    seedMultiRepo();
    mockFailing.add('teardown api');

    await expect(
      ipc(IPC_CHANNELS.workspaceDelete, { workspaceId: 'm' }),
    ).rejects.toThrow(
      'Project deletion teardown failed: teardown api exploded',
    );

    expectMemberTeardowns(
      ['cancel setup', 'run before-teardown'],
      ['api', 'web'],
      [],
    );
    expect(existsSync(memberCheckout('api'))).toBe(true);
    expect(existsSync(memberCheckout('web'))).toBe(true);
    expect(await rowNames('m')).toEqual(['topic']);
  });
});

describe('archive and delete from the app or the wire run no teardown (D-4(a))', () => {
  /** The renderer's archive (locked) or Delete (unlocked) on either channel. */
  const appRemoval = (
    workspaceId: string,
    worktreeId: string,
    lockAfterArchive: boolean,
  ): Promise<unknown> =>
    workspaceId === 'a'
      ? ipc(IPC_CHANNELS.worktreeArchive, {
          projectId: workspaceId,
          worktreeId,
          expectedCreatedAt: seededAt,
          lockAfterArchive,
        })
      : ipc(IPC_CHANNELS.workspaceArchiveWorktree, {
          workspaceId,
          worktreeId,
          expectedCreatedAt: seededAt,
          lockAfterArchive,
        });
  type Removal = [
    label: string,
    remove: (workspaceId: string, worktreeId: string) => Promise<unknown>,
    list: List,
  ];
  // The app's channels run on a list written before the commit log, as an
  // upgraded install has it; the wire needs one the log wrote (below).
  const removals: Removal[] = [
    ["the app's archive", (w, t) => appRemoval(w, t, true), 'pre-log'],
    ["the app's Delete", (w, t) => appRemoval(w, t, false), 'pre-log'],
    ['core.worktree.archive', wireCall.archiveWorktree, 'logged'],
    ['core.worktree.delete', wireCall.deleteWorktree, 'logged'],
  ];

  it.each(removals)(
    '%s drains live state, then removes the checkout and keeps an archive',
    async (_, remove, list) => {
      await prepareList('a', list);
      await remove('a', id());

      expect(mockEffects).toEqual(['drain live state']);
      expect(existsSync(checkout())).toBe(false);
      expect(await rowNames()).toEqual([]);
      expect(await archivedIds()).toEqual([id()]);
    },
  );

  it.each(removals)(
    '%s, refused at admission, drains and removes nothing',
    async (_, remove, list) => {
      await prepareList('a', list);
      await expect(
        withSplitClaim('a', id(), () => remove('a', id())),
      ).rejects.toThrow('reserved by an active project split');

      expect(mockEffects).toEqual([]);
      expect(existsSync(checkout())).toBe(true);
      expect(await rowNames()).toEqual(['one']);
    },
  );

  it.each([
    ['core.worktree.archive', wireCall.archiveWorktree, 'archived'],
    ['core.worktree.delete', wireCall.deleteWorktree, 'deleted'],
  ] as const)(
    '%s refuses a list written before the commit log, before any effect',
    async (_, remove, verb) => {
      await expect(remove('a', id())).rejects.toThrow(
        `This worktree's revision can't be verified yet, so it wasn't ${verb}.`,
      );

      expect(mockEffects).toEqual([]);
      expect(existsSync(checkout())).toBe(true);
      expect(await rowNames()).toEqual(['one']);
    },
  );

  it.each(
    removals.flatMap(
      ([label, remove, list]): [...Removal, string[] | undefined][] => [
        [label, remove, list, undefined],
        [`${label}, alias-only row`, remove, list, ['docs', 'web']],
      ],
    ),
  )(
    'a multi-repo removal by %s removes each member checkout, the shared one once',
    async (_, remove, list, includedRepoIds) => {
      const { shared, web } = seedMultiRepo(includedRepoIds);
      await prepareList('m', list);

      await remove('m', topicId());

      expect(mockEffects).toEqual(['drain live state']);
      expect(existsSync(join(root, 'm', 'worktrees', 'topic'))).toBe(false);
      expect(git(shared, 'worktree', 'list', '--porcelain')).not.toContain(
        memberCheckout('api'),
      );
      expect(git(web, 'worktree', 'list', '--porcelain')).not.toContain(
        memberCheckout('web'),
      );
      expect(await rowNames('m')).toEqual([]);
      expect(await archivedIds('m')).toEqual([topicId()]);
    },
  );
});

describe('T3a: Auto Delete', () => {
  async function autoDelete(
    teardown: 'error' | 'force',
  ): ReturnType<typeof removeWorkspaceTarget> {
    const worktree = (await readWorkspaceWorktrees('a')).find(
      (row) => row.uuid === id(),
    );
    // Inside the target's exclusive lease, as the inactivity sweep and an
    // agent's armed deletion both call it.
    return withWorkspaceTargetAutoArchiveLease('a', id(), () =>
      removeWorkspaceTarget(
        {
          surface: 'single-repo',
          workspaceId: 'a',
          workspaceName: 'Original',
          targetId: id(),
          targetName: 'one',
          createdAt: seededAt,
          inactivityDays: 7,
          worktree,
        },
        { mode: 'delete', teardown, branch: { kind: 'keep' } },
        'auto-delete',
      ),
    );
  }

  it('cancels setup, runs teardown on the checkout, then drains live state, then keeps a deleted archive', async () => {
    expect(await autoDelete('error')).toEqual({
      status: 'success',
      warnings: [],
    });

    expect(mockEffects).toEqual([
      'cancel setup',
      'run teardown',
      'drain live state',
    ]);
    expect(existsSync(checkout())).toBe(false);
    expect(await archivedIds()).toEqual([id()]);
  });

  it('a failed teardown keeps the worktree untouched and asks for attention at the teardown', async () => {
    mockFailing.add('teardown');

    expect(await autoDelete('error')).toMatchObject({
      status: 'attention',
      recovery: {
        intent: 'delete',
        stoppingPoint: { phase: 'teardown-script' },
        subject: { workspaceId: 'a', worktreeId: id() },
      },
    });
    expect(mockEffects).toEqual(['cancel setup', 'run teardown']);
    expect(existsSync(checkout())).toBe(true);
    expect(await rowNames()).toEqual(['one']);
    expect(await readDestructiveRecovery('a', id())).toBeNull();
  });

  it('with force, a failed teardown becomes a warning and the deletion goes on', async () => {
    mockFailing.add('teardown');

    expect(await autoDelete('force')).toEqual({
      status: 'success',
      warnings: ['Auto Delete teardown failed: teardown exploded'],
    });
    expect(mockEffects).toEqual([
      'cancel setup',
      'run teardown',
      'drain live state',
    ]);
    expect(existsSync(checkout())).toBe(false);
  });

  it('a target refused before the archive runs no teardown', async () => {
    await expect(
      withSplitClaim('a', id(), () => autoDelete('error')),
    ).rejects.toThrow('reserved by an active project split');

    expect(mockEffects).toEqual([]);
    expect(existsSync(checkout())).toBe(true);
  });
});

describe('pipeline-cleanup', () => {
  it("moves the worktree's finished runs into its archive, and leaves other runs", async () => {
    const executions = await seedExecution('run-of-one', id());
    await seedExecution('run-elsewhere', 'other-worktree');

    await ipc(IPC_CHANNELS.worktreeArchive, {
      projectId: 'a',
      worktreeId: id(),
      expectedCreatedAt: seededAt,
    });

    const archived = getArchivedContainerExecutionsDir('a', id());
    expect(existsSync(join(executions, 'run-of-one.json'))).toBe(false);
    expect(existsSync(join(executions, 'run-of-one'))).toBe(false);
    expect(
      JSON.parse(readFileSync(join(archived, 'run-of-one.json'), 'utf8')),
    ).toMatchObject({ id: 'run-of-one', worktree_id: id(), status: 'success' });
    expect(
      readFileSync(join(archived, 'run-of-one', 'logs', 'work.log'), 'utf8'),
    ).toBe('ok');
    expect(existsSync(join(executions, 'run-elsewhere.json'))).toBe(true);
  });
});
