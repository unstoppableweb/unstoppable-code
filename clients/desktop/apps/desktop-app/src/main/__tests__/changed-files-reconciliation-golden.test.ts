import type { useActivityStore as ActivityStoreHook } from '../../renderer/src/stores/activityStore';
import type { useProjectsStore as ProjectsStoreHook } from '../../renderer/src/stores/projectsStore';
import type { ipcTranscriptReadClient as IpcTranscriptReads } from '../../renderer/src/client/ipc-transcript-read-client';
import type { readPairedBackgroundOutput as ReadPairedBackgroundOutput } from '../../renderer/src/stores/chat/paired-computer/background-output-seam';
import type { createPairedComputerChatBackendCore as CreatePairedBackendCore } from '../../renderer/src/stores/chat/paired-computer/paired-computer-chat-backend';
// Real Git and registered activity IPC, through the production renderer refresh
// entry points and store. Only IPC registration and unrelated host APIs are fake.
jest.mock('@canopy/ui-shared/primitives/Skeleton', () => ({
  Skeleton: (): null => null,
}));
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { execFileSync } from 'node:child_process';
import * as childProcess from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import type * as ReaderModule from '../lib/task-output-reader';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { qualifyId } from '@canopy/protocol/authority-qualified-id';
import type { BackgroundProcess } from '@canopy/desktop-shared/types/activity-panel';
import type * as LiveTasksModule from '../../renderer/src/stores/liveBackgroundTaskStore';
import type * as PairedTeardownModule from '../../renderer/src/lib/paired-teardown';
import {
  buildCodeReviewScopeKey,
  CODE_REVIEW_CHAT_PROJECT_ID,
  IPC_CHANNELS,
  STANDALONE_CHAT_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  type WorkspaceType,
  type ActivityChangedFilesRequest,
  type ActivityChangedFilesResponse,
} from '@canopy/desktop-shared/types';
import {
  createDiffGoldenFixture,
  describeError,
  diffGoldenWorktreeUuid,
  git,
  MULTI_WS,
  POSIX,
  SINGLE_WS,
  WORKTREE as WORKTREE_NAME,
  type DiffGoldenFixture,
} from './helpers/diff-golden-fixtures';
import { registerActivityGoldenHandlers } from './helpers/activity-golden-registration';
import * as windowSend from '../lib/window-send';
import * as bridgeWindow from '../remote-control/host/bridge-window';
import * as chatTabsReader from '../lib/chat-tabs-reader';
import {
  buildSessionKey,
  destroyAllSessions,
  getLiveBackgroundTasksForChat,
} from '@canopy/core-runtime/node/agent/session';
import {
  recordSessionEvent,
  registerSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import {
  requestChangedFilesRefresh,
  clearWorktreeActivity,
} from '../../renderer/src/stores/changedFilesRefreshRuntime';
// CAN-9488: the activity-diff rows below (activity-diff-ipc-golden, #12066).
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import type { IpcMainInvokeEvent } from 'electron';
import { toAppError } from '@canopy/protocol/app-errors';
import { connectCanopyClient } from '@canopy/core-client/node';
import { CanopyOperationError } from '@canopy/core-runtime';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import { toIpcRejection } from '../ipc/app-error-rejection';
import { createDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import {
  createDaemonGitRoute,
  type DaemonGitQueryClient,
  type DaemonGitRoute,
} from '../canopy-runtime/daemon-git-route';
import { createReachableDaemonGitRoute } from '../canopy-runtime/daemon-git-reachability';
import { createElectronDaemonCallerLifetime } from '../canopy-runtime/electron-daemon-caller-lifetime';
import {
  createDesktopDaemonGitRoute,
  type DesktopDaemonGitRouteHost,
} from '../canopy-runtime/electron-daemon-git-access';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../canopy-runtime/electron-daemon-host';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import * as electronDaemonHealth from '../canopy-runtime/electron-daemon-health';
import { resetDaemonWorktreeActivitySessionForTests } from '../lib/daemon-worktree-activity-route';
import { createCoreWorktreeActivityModule } from '@canopy/core-runtime/node/worktree/daemon-worktree-activity';
import { registerRcReadsSuite } from '../../../../../packages/core-runtime/src/node/worktree/__tests__/rc-reads-suite';
import {
  readActivityOutputTail,
  resolveActivityOutputPath,
} from '@canopy/core-runtime/node/worktree/activity-full-output';
import * as viewRedaction from '../agent-secrets/view-redaction';
import { resolveRepository } from '../canopy-runtime/worker-git-adapter';
import { FakeSender } from '../canopy-runtime/__tests__/daemon-files-route-harness';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import {
  getCodeReviewRegistryFilePath,
  getCoworkWorkspaceRootDir,
} from '../lib/paths';
import { registerCodeReviewTarget } from '../lib/code-review-registry';
import {
  getWorkspaceType,
  listRegisteredWorkspaceIds,
  registerWorkspaceTypes,
} from '../lib/workspace-registry';
import { diffScopeAdmitted } from '../lib/worktree-health';
import * as mainGit from '../lib/git';
import * as workflowRunReader from '../lib/workflow-run-reader';
import {
  gitChangeSetReads,
  listUntrackedFilesStrict,
  moveWorktree,
  removeWorktree,
  workingTreeIgnoreState,
  WORKTREE_GIT_TIMEOUT_MS,
} from '../lib/git';
import { getWorktreeDeleteTimeoutMs } from '../lib/worktree-delete-config';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../core-daemon/src/daemon';

// Real Git reads on a loaded CI runner (a large shard of git-heavy goldens)
// can take over Jest's default 5s. The explicit-refresh tests also await their
// read while an older sample is held, so a refresh that waited on that sample
// would never settle and fail at this timeout. A timeout in those tests most
// likely means the explicit path waits on the in-flight batch: check
// requestChangedFilesRefreshInternal before raising this.
jest.setTimeout(15_000);

type Reader = (
  request: ActivityChangedFilesRequest,
) => Promise<ActivityChangedFilesResponse>;
type ActivityStore = typeof ActivityStoreHook;
type ProjectsStore = typeof ProjectsStoreHook;
const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    key: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(key, handler);
  },
}));

// CAN-8572: a passthrough, so a test can change a run's file just before
// its path resolves.
let mockBeforeRealpath: ((path: unknown) => void) | undefined;
let mockBeforeOpen: (() => Promise<void>) | undefined;
// CAN-8752: a test can rewrite a file in place once its first read is done.
let mockAfterFirstRead: (() => void) | undefined;
// CAN-8752: a test can grow a file once its size has been taken.
let mockAfterStat: (() => void) | undefined;
// CAN-10386: a test can learn when the real open settles, and answer the
// next readlink (the Linux /proc/self/fd recheck) itself.
let mockAfterOpen: (() => void) | undefined;
let mockReadlink: ((path: string) => Promise<string>) | undefined;
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const realpath = (
    ...args: Parameters<typeof actual.realpath>
  ): ReturnType<typeof actual.realpath> => {
    mockBeforeRealpath?.(args[0]);
    return actual.realpath(...args);
  };
  // CAN-8752: a test can swap a file just before it opens.
  const open = async (
    ...args: Parameters<typeof actual.open>
  ): ReturnType<typeof actual.open> => {
    const before = mockBeforeOpen;
    mockBeforeOpen = undefined;
    await before?.();
    const settled = mockAfterOpen;
    mockAfterOpen = undefined;
    const handle = await actual.open(...args).finally(() => settled?.());
    const grow = mockAfterStat;
    mockAfterStat = undefined;
    if (grow) {
      const stat = handle.stat.bind(handle);
      handle.stat = (async (...statArgs: Parameters<typeof stat>) => {
        const result = await stat(...statArgs);
        grow();
        return result;
      }) as typeof handle.stat;
    }
    const after = mockAfterFirstRead;
    mockAfterFirstRead = undefined;
    if (after) {
      const read = handle.read.bind(handle);
      let first = true;
      handle.read = async (
        ...readArgs: Parameters<typeof read>
      ): ReturnType<typeof read> => {
        const result = await read(...readArgs);
        if (first) after();
        first = false;
        return result;
      };
    }
    return handle;
  };
  const readlink = (
    ...args: Parameters<typeof actual.readlink>
  ): ReturnType<typeof actual.readlink> => {
    const answer = mockReadlink;
    mockReadlink = undefined;
    return answer ? answer(String(args[0])) : actual.readlink(...args);
  };
  return { ...actual, realpath, open, readlink };
});

// CAN-8378 (CAN-9488): a pass-through, so the 'cancelled Git reads' rows can
// see and stub Git's helper listing. The promisify hook is the real one, so
// promisified callers are unchanged; only that describe stubs execFile, and it
// restores the real one after each row.
jest.mock('node:child_process', () => {
  const actual = jest.requireActual<typeof childProcess>('node:child_process');
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const promisified: unknown = Reflect.get(actual.execFile, custom);
  return {
    ...actual,
    execFile: Object.assign(jest.fn(actual.execFile), {
      [custom]: promisified,
    }),
  };
});

let fixture: DiffGoldenFixture;
let registration: ReturnType<typeof registerActivityGoldenHandlers>;
const originalDataDir = process.env.CANOPY_DATA_DIR;
/** The seeded worktree's ID: the UUID its legacy row was given. */
const WORKTREE = diffGoldenWorktreeUuid(SINGLE_WS);
const key = `${SINGLE_WS}/${WORKTREE}`;
beforeAll(() => {
  fixture = createDiffGoldenFixture('can6090-reconciliation-');
  process.env.CANOPY_DATA_DIR = fixture.dataDir;
  registration = registerActivityGoldenHandlers();
});
// Cold store imports take seconds on a loaded runner; keep them out of the
// first test's timeout.
beforeAll(async () => {
  installHost(() =>
    Promise.reject(new Error('No changed-files reader is installed')),
  );
  await loadStores();
});
afterEach(() => clearWorktreeActivity(SINGLE_WS, WORKTREE));
afterAll(async () => {
  await registration.shutdown();
  fixture.cleanup();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
});

function holdFirstRead(failSecond = false): {
  read: Reader;
  sampled: Promise<void>;
  release: () => void;
} {
  const sampled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  return {
    sampled: sampled.promise,
    release: release.resolve,
    read: async (request): Promise<ActivityChangedFilesResponse> => {
      const index = ++reads;
      if (failSecond && index === 2)
        throw new Error('Checkout unavailable during explicit refresh');
      const handler = mockHandlers.get(IPC_CHANNELS.activityChangedFiles);
      if (!handler) throw new Error('Changed-files handler was not registered');
      const files = (await handler(
        {},
        request,
      )) as ActivityChangedFilesResponse;
      if (index === 1) {
        sampled.resolve();
        await release.promise;
      }
      return files;
    },
  };
}

function installHost(read: Reader): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      api: {
        activity: { getChangedFiles: read },
        getDiffStatsBatch: () => Promise.resolve([]),
      },
      setTimeout,
      clearTimeout,
    },
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { visibilityState: 'visible', hasFocus: () => true },
  });
}

async function loadStores(): Promise<{
  useProjectsStore: ProjectsStore;
  useActivityStore: ActivityStore;
}> {
  const { useProjectsStore } =
    await import('../../renderer/src/stores/projectsStore');
  const { useActivityStore } =
    await import('../../renderer/src/stores/activityStore');
  return { useProjectsStore, useActivityStore };
}

async function installReader(read: Reader): Promise<ActivityStore> {
  installHost(read);
  const { useProjectsStore, useActivityStore } = await loadStores();
  useProjectsStore.setState({
    projects: [
      {
        id: SINGLE_WS,
        type: 'single-repo',
        name: 'Fixture',
        color: '#38BDF8',
        repoPath: fixture.worktreePath(SINGLE_WS),
        collapsed: false,
        order: 0,
        worktrees: [
          {
            uuid: WORKTREE,
            displayName: WORKTREE_NAME,
            storageKey: WORKTREE_NAME,
            branchName: WORKTREE_NAME,
            createdAt: '2026-11-13T00:00:00.000Z',
          },
        ],
      },
    ],
  });
  useActivityStore.setState({
    changedFiles: { [key]: { uncommitted: [], committed: [] } },
  });
  return useActivityStore;
}

function drainPublication(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

it('explicit refresh publishes a real edit before an older sample can finish', async () => {
  const held = holdFirstRead();
  const store = await installReader(held.read);
  const old = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
    kind: 'automatic',
  });
  try {
    await held.sampled;
    writeFileSync(
      join(fixture.worktreePath(SINGLE_WS), 'fresh-after-sample.txt'),
      'fresh\n',
    );
    const explicit = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
      kind: 'explicit',
    });
    // The older sample stays held until the explicit read settles. Ordering,
    // not a wall-clock window, proves the explicit refresh does not wait on it.
    const files = await explicit;
    const hasFresh = (
      list: ActivityChangedFilesResponse | undefined,
    ): boolean =>
      list?.uncommitted.some(
        (file) => file.path === 'fresh-after-sample.txt',
      ) ?? false;
    expect(hasFresh(files)).toBe(true);
    // Published before the older sample is released...
    expect(hasFresh(store.getState().changedFiles[key])).toBe(true);
    held.release();
    await old;
    await drainPublication();
    // ...and the released older sample does not overwrite it.
    expect(hasFresh(store.getState().changedFiles[key])).toBe(true);
  } finally {
    held.release();
    await old;
  }
});

it('a later automatic request sees an external edit after the first sample', async () => {
  const held = holdFirstRead();
  await installReader(held.read);
  const first = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
    kind: 'automatic',
  });
  try {
    await held.sampled;
    writeFileSync(
      join(fixture.worktreePath(SINGLE_WS), 'external-edit.txt'),
      'outside renderer events\n',
    );
    const next = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
      kind: 'automatic',
    });
    held.release();
    const [, files] = await Promise.all([first, next]);
    expect(
      files?.uncommitted.some((file) => file.path === 'external-edit.txt'),
    ).toBe(true);
  } finally {
    held.release();
    await first;
  }
});

it('a response from a removed lifecycle cannot populate its recreated IDs', async () => {
  const held = holdFirstRead();
  const store = await installReader(held.read);
  const old = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
    kind: 'automatic',
  });
  try {
    await held.sampled;
    store.getState().cleanupWorktree(SINGLE_WS, WORKTREE);
    store.setState({
      changedFiles: { [key]: { uncommitted: [], committed: [] } },
    });
    held.release();
    await old;
    await drainPublication();
    expect(store.getState().changedFiles[key]).toEqual({
      uncommitted: [],
      committed: [],
    });
  } finally {
    held.release();
    await old;
  }
});

it('an explicit failure refuses the older response and permits a fresh retry', async () => {
  const held = holdFirstRead(true);
  const store = await installReader(held.read);
  const old = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
    kind: 'automatic',
  });
  try {
    await held.sampled;
    const explicit = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
      kind: 'explicit',
    });
    // Settles while the older sample is still held, as in the first test.
    const outcome = await explicit.then(
      () => null,
      (error: unknown) => error,
    );
    held.release();
    await old;
    await drainPublication();
    expect(outcome).toEqual(
      new Error('Checkout unavailable during explicit refresh'),
    );
    expect(store.getState().changedFiles[key]).toEqual({
      uncommitted: [],
      committed: [],
    });
    const retry = await requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
      kind: 'explicit',
    });
    expect(retry?.uncommitted.length).toBeGreaterThan(0);
  } finally {
    held.release();
    await old;
  }
});

it('a replacement lifecycle in the workspace list refuses an old sample', async () => {
  const held = holdFirstRead();
  const store = await installReader(held.read);
  const { useProjectsStore } = await loadStores();
  const old = requestChangedFilesRefresh(SINGLE_WS, WORKTREE, {
    kind: 'automatic',
  });
  try {
    await held.sampled;
    useProjectsStore.setState((state) => ({
      projects: state.projects.map((project) =>
        project.type === 'cowork'
          ? project
          : {
              ...project,
              worktrees: project.worktrees.map((row) => ({
                ...row,
                createdAt: '2026-11-14T00:00:00.000Z',
              })),
            },
      ),
    }));
    held.release();
    await old;
    await drainPublication();
    expect(store.getState().changedFiles[key]).toEqual({
      uncommitted: [],
      committed: [],
    });
  } finally {
    held.release();
    await old;
  }
});

// CAN-8572: a paired computer reads a chat's workflow run by ids alone, on
// the activity handlers registered above, as the remote device.
// A remote-control bridge sender, which the desktop resolves to a
// `remote-device:<id>` principal with the desktop grants.
const remoteEvent = { sender: { id: 9_001 }, remoteDeviceId: 'device-01' };

describe('activity:read-chat-workflow-run (CAN-8572)', () => {
  const CHAT = { projectId: 'proj-wf', worktreeId: 'wt-wf', chatId: 'chat-wf' };
  let root: string;
  /** A run's transcript dir, with its run state and journal when asked. */
  function seedRun(
    runId: string,
    files: { state?: string; journal?: string } = {},
  ): string {
    const session = join(root, 'projects', 'demo', `session-${runId}`);
    const dir = join(session, 'subagents', 'workflows', runId);
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(session, 'workflows'), { recursive: true });
    if (files.state !== undefined)
      writeFileSync(join(session, 'workflows', `${runId}.json`), files.state);
    if (files.journal !== undefined)
      writeFileSync(join(dir, 'journal.jsonl'), files.journal);
    return dir;
  }
  const state = (runId: string, workflowName: string): string =>
    JSON.stringify({ runId, status: 'completed', workflowName });
  const journal = `${JSON.stringify({ type: 'started', agentId: 'agent-1', label: 'Check' })}\n`;
  /** A Workflow tool result's launch receipt. */
  /**
   * A tool call and its result carrying a launch receipt, as Claude records
   * them: the call names the tool, the result names none.
   */
  const receiptBlocks = (
    runId: string,
    dir: string,
    toolName = 'Workflow',
  ): Array<Record<string, unknown>> => [
    { type: 'tool_use', toolUseId: `tu-${runId}`, toolName, input: '{}' },
    {
      type: 'tool_result',
      toolUseId: `tu-${runId}`,
      toolName: '',
      isError: false,
      output: [
        'Workflow launched in background.',
        `Run ID: ${runId}`,
        `Transcript dir: ${dir}`,
        'Summary: Audit',
      ].join('\n'),
    },
  ];
  /** Each chat's transcript, as the transcript query serves it. */
  let chats: Map<string, unknown[]>;
  let pageCallers: unknown[];
  const readChatRun = async (
    request: unknown,
    event: unknown,
  ): Promise<{ result: unknown }> => {
    const handler = mockHandlers.get(IPC_CHANNELS.activityReadChatWorkflowRun);
    if (!handler)
      throw new Error('The chat workflow run read was not registered');
    return { result: await handler(event, request) };
  };

  let previousClaudeRoot: string | undefined;
  beforeEach(() => {
    // The Claude root is the fixture, so this computer's own path policy
    // admits its runs wherever tmp is. (HOME wouldn't do: os.homedir() reads
    // the real environment, not this test's copy of process.env.)
    previousClaudeRoot = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = fixture.dir;
    root = join(fixture.dir, `claude-${Math.random().toString(36).slice(2)}`);
    chats = new Map();
    pageCallers = [];
    const runtime = registration.runtime;
    if (!runtime) throw new Error('Activity handlers were not registered');
    jest
      .spyOn(runtime, 'queryChatTranscriptPageForLegacyIpc')
      .mockImplementation((params, options) => {
        pageCallers.push(options.caller);
        const messages = chats.get(params.scope.chatId) ?? [];
        return Promise.resolve({
          canonicalResult: {},
          legacyResult: { messages, transcriptRevision: 1 },
        } as never);
      });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (previousClaudeRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeRoot;
  });

  /**
   * Stands the block page query in for a row's paged blocks: each page
   * serves `pages[n]`, with a cursor while more remain, and page `failAt`
   * fails.
   */
  let querySpy: jest.SpyInstance | undefined;
  const pageBlocks = (
    pages: unknown[][],
    failAt?: number,
  ): { callers: unknown[] } => {
    const callers: unknown[] = [];
    const runtime = registration.runtime;
    // Only the query is stood in again: the chats' pages stay as they are.
    querySpy?.mockRestore();
    const query = runtime.query.bind(runtime);
    querySpy = jest.spyOn(runtime, 'query').mockImplementation(((
      operation: string,
      params: { cursor?: string },
      options: { caller: unknown },
    ) => {
      if (operation !== 'core.chat.transcript.blocks.page')
        return query(operation as never, params as never, options as never);
      callers.push(options.caller);
      const index = Number(params.cursor ?? '0');
      if (index === failAt)
        return Promise.reject(new Error('Block page unavailable'));
      return Promise.resolve({
        messageId: 'm-paged',
        firstBlockOrdinal: 0,
        blocks: pages[index] ?? [],
        blockCount: pages.flat().length,
        transcriptRevision: 1,
        ...(index + 1 < pages.length
          ? { nextBlockOrdinal: 1, cursor: String(index + 1) }
          : {}),
      });
    }) as never);
    return { callers };
  };
  /** A chat whose one row keeps its blocks in block pages. */
  const chatWithPagedRow = (chatId: string): void => {
    chats.set(chatId, [
      {
        id: 'm-paged',
        role: 'assistant',
        timestamp: 1,
        blocks: [],
        blocksRef: { version: 1, manifest: {}, blockCount: 2 },
      },
    ]);
  };

  const chatWith = (chatId: string, blocks: unknown[]): void => {
    chats.set(chatId, [
      { id: `m-${chatId}`, role: 'assistant', timestamp: 1, blocks },
    ]);
  };

  it("reads the run its own chat's launch receipt names, as the caller", async () => {
    const dir = seedRun('wf_own', { state: state('wf_own', 'Deploy check') });
    chatWith(CHAT.chatId, receiptBlocks('wf_own', dir));
    await expect(
      readChatRun({ ...CHAT, runId: 'wf_own' }, remoteEvent),
    ).resolves.toMatchObject({
      result: { runId: 'wf_own', workflowName: 'Deploy check' },
    });
    // The receipt was read as the remote device, so only a chat it may read.
    expect(pageCallers).toContainEqual(
      expect.objectContaining({ principalId: 'remote-device:device-01' }),
    );
  });

  it("refuses another chat's run, a run with no receipt here, and a receipt that isn't a Workflow result, though each run's files are readable", async () => {
    const otherDir = seedRun('wf_other-chat', {
      state: state('wf_other-chat', 'Other chat'),
    });
    chatWith('chat-other', receiptBlocks('wf_other-chat', otherDir));
    const loneDir = seedRun('wf_no-receipt', {
      state: state('wf_no-receipt', 'No receipt'),
    });
    const bashDir = seedRun('wf_bash', {
      state: state('wf_bash', 'From Bash'),
    });
    chatWith(CHAT.chatId, receiptBlocks('wf_bash', bashDir, 'Bash'));
    for (const runId of ['wf_other-chat', 'wf_no-receipt', 'wf_bash'])
      expect(await readChatRun({ ...CHAT, runId }, remoteEvent)).toEqual({
        result: null,
      });
    // The same runs read through their own chats' receipts, so the refusals
    // above are the guard's, not missing files.
    expect(
      await readChatRun(
        { ...CHAT, chatId: 'chat-other', runId: 'wf_other-chat' },
        remoteEvent,
      ),
    ).toMatchObject({ result: { workflowName: 'Other chat' } });
    chatWith(CHAT.chatId, receiptBlocks('wf_no-receipt', loneDir));
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_no-receipt' }, remoteEvent),
    ).toMatchObject({ result: { workflowName: 'No receipt' } });
  });

  it('reads only the run its receipt names: a run beside it in the same session answers null (CAN-9286)', async () => {
    const launched = seedRun('wf_launched', {
      state: state('wf_launched', 'Launched here'),
    });
    // Another run's state in the same session, which no receipt here names.
    writeFileSync(
      join(launched, '..', '..', '..', 'workflows', 'wf_beside.json'),
      state('wf_beside', 'Not this chat'),
    );
    chatWith(CHAT.chatId, receiptBlocks('wf_launched', launched));
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_beside' }, remoteEvent),
    ).toEqual({ result: null });
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_launched' }, remoteEvent),
    ).toMatchObject({ result: { workflowName: 'Launched here' } });
  });

  it("never follows a link out of the run: its run state, its journal or an agent's meta", async () => {
    const leaked = seedRun('wf_leaked', {
      state: state('wf_leaked', 'Leaked run'),
      journal,
    });
    writeFileSync(
      join(leaked, 'agent-agent-1.meta.json'),
      JSON.stringify({ agentType: 'Leaked agent' }),
    );
    const leakedState = join(
      leaked,
      '..',
      '..',
      '..',
      'workflows',
      'wf_leaked.json',
    );
    // A run whose run state links to another run's.
    const stateLink = seedRun('wf_state-link');
    symlinkSync(
      leakedState,
      join(stateLink, '..', '..', '..', 'workflows', 'wf_state-link.json'),
    );
    // A run whose journal links to another run's.
    const journalLink = seedRun('wf_journal-link');
    symlinkSync(
      join(leaked, 'journal.jsonl'),
      join(journalLink, 'journal.jsonl'),
    );
    // A run whose session's run-state dir is itself a link to a dir holding
    // a run state of its name.
    const stateDirLink = seedRun('wf_state-dir-link');
    const elsewhere = join(root, 'elsewhere-states');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(
      join(elsewhere, 'wf_state-dir-link.json'),
      state('wf_state-dir-link', 'Leaked run'),
    );
    const linkedStates = join(stateDirLink, '..', '..', '..', 'workflows');
    rmSync(linkedStates, { recursive: true });
    symlinkSync(elsewhere, linkedStates);
    // A run whose journal is a hard link to another run's.
    const hardLink = seedRun('wf_hard-link');
    linkSync(join(leaked, 'journal.jsonl'), join(hardLink, 'journal.jsonl'));
    // A run whose run state links to another run's state beside it, in its
    // own session's run-state dir, so the link resolves inside that dir.
    const siblingLink = seedRun('wf_sibling-link');
    const siblingStates = join(siblingLink, '..', '..', '..', 'workflows');
    writeFileSync(
      join(siblingStates, 'wf_sibling.json'),
      state('wf_sibling', 'Leaked run'),
    );
    symlinkSync(
      join(siblingStates, 'wf_sibling.json'),
      join(siblingStates, 'wf_sibling-link.json'),
    );
    // A live run whose agent's meta links out of the run.
    const metaLink = seedRun('wf_meta-link', { journal });
    symlinkSync(
      join(leaked, 'agent-agent-1.meta.json'),
      join(metaLink, 'agent-agent-1.meta.json'),
    );
    chatWith(CHAT.chatId, [
      ...receiptBlocks('wf_state-link', stateLink),
      ...receiptBlocks('wf_journal-link', journalLink),
      ...receiptBlocks('wf_meta-link', metaLink),
      ...receiptBlocks('wf_state-dir-link', stateDirLink),
      ...receiptBlocks('wf_hard-link', hardLink),
      ...receiptBlocks('wf_sibling-link', siblingLink),
    ]);
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_state-link' }, remoteEvent),
    ).toEqual({ result: null });
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_journal-link' }, remoteEvent),
    ).toEqual({ result: null });
    for (const runId of [
      'wf_state-dir-link',
      'wf_hard-link',
      'wf_sibling-link',
    ])
      expect(await readChatRun({ ...CHAT, runId }, remoteEvent)).toEqual({
        result: null,
      });
    const live = await readChatRun(
      { ...CHAT, runId: 'wf_meta-link' },
      remoteEvent,
    );
    expect(live).toMatchObject({ result: { runId: 'wf_meta-link' } });
    expect(JSON.stringify(live)).not.toContain('Leaked agent');
  });

  it('refuses a request that names a path or a run id that is not a run', async () => {
    const dir = seedRun('wf_own', { state: state('wf_own', 'Deploy check') });
    chatWith(CHAT.chatId, receiptBlocks('wf_own', dir));
    expect(
      await readChatRun({ ...CHAT, runId: 'task-1' }, remoteEvent),
    ).toEqual({ result: null });
    expect(await readChatRun({ ...CHAT, runId: dir }, remoteEvent)).toEqual({
      result: null,
    });
    // Refused by its shape, before any chat is read.
    expect(pageCallers).toEqual([]);
  });

  it('reads a receipt from a row whose blocks are paged, as the caller, and finds none when a page fails or the row runs past the cap', async () => {
    const dir = seedRun('wf_paged', { state: state('wf_paged', 'Paged run') });
    chatWithPagedRow(CHAT.chatId);
    const [call, result] = receiptBlocks('wf_paged', dir);
    const read = pageBlocks([[call], [result]]);
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_paged' }, remoteEvent),
    ).toMatchObject({ result: { workflowName: 'Paged run' } });
    expect(read.callers).toContainEqual(
      expect.objectContaining({ principalId: 'remote-device:device-01' }),
    );
    // A later page that fails: no receipt, though an earlier page held it.
    const failing = pageBlocks([[call, result], []], 1);
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_paged' }, remoteEvent),
    ).toEqual({ result: null });
    expect(failing.callers).toHaveLength(2);
    // A row past the cap: no receipt, though its first page holds it.
    const long = pageBlocks([
      [call, result],
      ...Array.from({ length: 20 }, () => []),
    ]);
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_paged' }, remoteEvent),
    ).toEqual({ result: null });
    expect(long.callers).toHaveLength(8);
  });

  it('skips a paged row that fails or runs past the cap, and still finds the receipt beside it', async () => {
    const dir = seedRun('wf_beside', {
      state: state('wf_beside', 'Beside run'),
    });
    chats.set(CHAT.chatId, [
      {
        id: 'm-paged',
        role: 'assistant',
        timestamp: 1,
        blocks: [],
        blocksRef: { version: 1, manifest: {}, blockCount: 1 },
      },
      {
        id: 'm-receipt',
        role: 'assistant',
        timestamp: 2,
        blocks: receiptBlocks('wf_beside', dir),
      },
    ]);
    const failing = pageBlocks([[]], 0);
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_beside' }, remoteEvent),
    ).toMatchObject({ result: { workflowName: 'Beside run' } });
    expect(failing.callers).toHaveLength(1);
    const long = pageBlocks(Array.from({ length: 20 }, () => []));
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_beside' }, remoteEvent),
    ).toMatchObject({ result: { workflowName: 'Beside run' } });
    expect(long.callers).toHaveLength(8);
  });

  it('reads each row once, a page at a time, and stops at the page cap when no receipt names the run', async () => {
    let blockReads = 0;
    const row = (index: number): Record<string, unknown> => {
      const message: Record<string, unknown> = {
        id: `m-${index}`,
        role: 'assistant',
        timestamp: index,
      };
      Object.defineProperty(message, 'blocks', {
        enumerable: true,
        get: (): unknown[] => {
          blockReads += 1;
          return [{ type: 'text', text: `row ${index}` }];
        },
      });
      return message;
    };
    const pagesRead: number[] = [];
    jest
      .spyOn(registration.runtime, 'queryChatTranscriptPageForLegacyIpc')
      .mockImplementation((params) => {
        const index = Number(params.before ?? '0');
        pagesRead.push(index);
        return Promise.resolve({
          canonicalResult: {},
          legacyResult: {
            messages: Array.from({ length: 5 }, (_, n) => row(index * 5 + n)),
            transcriptRevision: 1,
            before: String(index + 1),
          },
        } as never);
      });
    expect(
      await readChatRun({ ...CHAT, runId: 'wf_missing' }, remoteEvent),
    ).toEqual({ result: null });
    // 20 pages of 5 rows, each row's blocks read once: no page is kept and
    // read again.
    expect(pagesRead).toHaveLength(20);
    expect(blockReads).toBe(100);
  });

  it('refuses a run state swapped for a link to its sibling just before its path resolves', async () => {
    const swapped = seedRun('wf_swapped', {
      state: state('wf_swapped', 'Own run'),
    });
    const states = join(swapped, '..', '..', '..', 'workflows');
    writeFileSync(
      join(states, 'wf_sibling.json'),
      state('wf_sibling', 'Leaked run'),
    );
    chatWith(CHAT.chatId, receiptBlocks('wf_swapped', swapped));
    const target = join(states, 'wf_swapped.json');
    mockBeforeRealpath = (path): void => {
      if (path !== target) return;
      mockBeforeRealpath = undefined;
      rmSync(target);
      symlinkSync(join(states, 'wf_sibling.json'), target);
    };
    try {
      const outcome = await readChatRun(
        { ...CHAT, runId: 'wf_swapped' },
        remoteEvent,
      );
      expect(JSON.stringify(outcome)).not.toContain('Leaked run');
    } finally {
      mockBeforeRealpath = undefined;
    }
  });

  // CAN-9219: an agent's transcript, by its chat's ids or by path.
  const agentLines = [
    JSON.stringify({ type: 'user', message: { content: 'Check the build' } }),
    JSON.stringify({ type: 'assistant', message: { content: 'Done' } }),
  ];
  /** A run with one agent's transcript, named in `chatId`'s receipt. */
  const seedAgentRun = (runId: string, chatId = CHAT.chatId): string => {
    const dir = seedRun(runId);
    writeFileSync(join(dir, 'agent-a1.jsonl'), `${agentLines.join('\n')}\n`);
    chatWith(chatId, receiptBlocks(runId, dir));
    return dir;
  };
  const readChatAgent = async (
    request: unknown,
    event: unknown,
  ): Promise<unknown> => {
    const handler = mockHandlers.get(
      IPC_CHANNELS.activityReadChatWorkflowAgentTranscript,
    );
    if (!handler)
      throw new Error("The chat workflow agent's read was not registered");
    return handler(event, request);
  };
  const readAgentByPath = async (
    request: unknown,
    event: unknown,
  ): Promise<unknown> => {
    const handler = mockHandlers.get(
      IPC_CHANNELS.activityReadWorkflowAgentTranscript,
    );
    if (!handler) throw new Error("The agent's path read was not registered");
    return handler(event, request);
  };
  const localEvent = { sender: { id: 1 } };
  /**
   * A daemon that does not serve the transcript read (an earlier build):
   * this computer's own path read stays main's in-process reader. The
   * daemon's answer is proven in the CAN-9912 real-daemon golden.
   */
  const withUnservedTranscriptDaemon = async (
    run: () => Promise<void>,
  ): Promise<void> => {
    resetDaemonWorktreeActivitySessionForTests();
    const spies = [
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'authority-unserved',
          canonicalDataRoot: fixture.dataDir,
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: { has: () => false },
                query: jest.fn(),
              },
            }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
      jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >),
    ];
    try {
      await run();
    } finally {
      for (const spy of spies) spy.mockRestore();
      resetDaemonWorktreeActivitySessionForTests();
    }
  };

  it("reads an agent's transcript inside its own chat's run, by ids alone (CAN-9219)", async () => {
    seedAgentRun('wf_agent');
    await expect(
      readChatAgent({ ...CHAT, runId: 'wf_agent', agentId: 'a1' }, remoteEvent),
    ).resolves.toMatchObject({ lines: agentLines });
    expect(pageCallers).toContainEqual(
      expect.objectContaining({ principalId: 'remote-device:device-01' }),
    );
    // Another chat's run, an unsafe agent id and a missing agent read none.
    seedAgentRun('wf_elsewhere', 'chat-other');
    for (const request of [
      { ...CHAT, runId: 'wf_elsewhere', agentId: 'a1' },
      { ...CHAT, runId: 'wf_agent', agentId: '../a1' },
      { ...CHAT, runId: 'wf_agent', agentId: 'a/1' },
      { ...CHAT, runId: 'wf_agent', agentId: 'missing' },
    ])
      await expect(readChatAgent(request, remoteEvent)).resolves.toEqual({
        lines: [],
      });
    // That other run reads through its own chat, so the refusal is the guard's.
    await expect(
      readChatAgent(
        { ...CHAT, chatId: 'chat-other', runId: 'wf_elsewhere', agentId: 'a1' },
        remoteEvent,
      ),
    ).resolves.toMatchObject({ lines: agentLines });
  });

  it("serves a one-window paired window a chat's run and agent transcript only while the chat is open, checked again after the read (CAN-9286)", async () => {
    const dir = seedRun('wf_open', { state: state('wf_open', 'Deploy check') });
    writeFileSync(join(dir, 'agent-a1.jsonl'), `${agentLines.join('\n')}\n`);
    chatWith(CHAT.chatId, receiptBlocks('wf_open', dir));
    const oneWindow = { sender: { id: 9_002 }, remoteDeviceId: 'device-01' };
    jest
      .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
      .mockImplementation((sender) => sender.id === 9_002);
    // The task's live tabs: the chat closes now, or while its read runs.
    let open = true;
    let closeDuringRead = false;
    jest.spyOn(chatTabsReader, 'readChatTabsFile').mockImplementation(() => {
      const tabs = open ? [{ id: CHAT.chatId }] : [];
      if (closeDuringRead) open = false;
      return Promise.resolve({ tabs } as never);
    });
    const run = { ...CHAT, runId: 'wf_open' };
    const agent = { ...run, agentId: 'a1' };
    // An open chat reads both.
    await expect(readChatRun(run, oneWindow)).resolves.toMatchObject({
      result: { runId: 'wf_open', workflowName: 'Deploy check' },
    });
    await expect(readChatAgent(agent, oneWindow)).resolves.toMatchObject({
      lines: agentLines,
    });
    // A closed chat reads neither, and its receipt is never searched.
    open = false;
    const searched = pageCallers.length;
    await expect(readChatRun(run, oneWindow)).resolves.toEqual({
      result: null,
    });
    await expect(readChatAgent(agent, oneWindow)).resolves.toEqual({
      lines: [],
    });
    expect(pageCallers).toHaveLength(searched);
    // A chat closed while its read runs reads nothing either.
    open = true;
    closeDuringRead = true;
    await expect(readChatRun(run, oneWindow)).resolves.toEqual({
      result: null,
    });
    open = true;
    await expect(readChatAgent(agent, oneWindow)).resolves.toEqual({
      lines: [],
    });
    closeDuringRead = false;
    // Every other caller reads as before, a closed chat included.
    open = false;
    await expect(readChatRun(run, remoteEvent)).resolves.toMatchObject({
      result: { runId: 'wf_open' },
    });
  });

  it("never follows an agent's transcript out of its run (CAN-9219)", async () => {
    const dir = seedAgentRun('wf_linked');
    const outside = join(root, 'outside.jsonl');
    writeFileSync(outside, `${JSON.stringify({ leaked: 'Leaked agent' })}\n`);
    symlinkSync(outside, join(dir, 'agent-out.jsonl'));
    const outcome = await readChatAgent(
      { ...CHAT, runId: 'wf_linked', agentId: 'out' },
      remoteEvent,
    );
    expect(outcome).toEqual({ lines: [] });
  });

  it("holds another computer's path-based agent read to a run's own dir, and leaves this computer's as it was (CAN-9219)", async () => {
    const dir = seedAgentRun('wf_path');
    // A workflows path that isn't a run's dir, with an agent file in it.
    const notRun = join(dir, '..');
    writeFileSync(join(notRun, 'agent-a1.jsonl'), `${agentLines[0]}\n`);
    // A run-shaped name that resolves to another run.
    const alias = join(root, 'alias', 'subagents', 'workflows', 'wf_alias');
    mkdirSync(join(alias, '..'), { recursive: true });
    symlinkSync(dir, alias);
    for (const transcriptDir of [notRun, alias])
      await expect(
        readAgentByPath({ transcriptDir, agentId: 'a1' }, remoteEvent),
      ).resolves.toEqual({ lines: [] });
    // The run's own dir reads for another computer.
    await expect(
      readAgentByPath({ transcriptDir: dir, agentId: 'a1' }, remoteEvent),
    ).resolves.toMatchObject({ lines: agentLines });
    // This computer keeps its path policy: the same non-run dir still reads.
    await withUnservedTranscriptDaemon(async () => {
      await expect(
        readAgentByPath({ transcriptDir: notRun, agentId: 'a1' }, localEvent),
      ).resolves.toMatchObject({ lines: [agentLines[0]] });
    });
  });

  (process.platform === 'win32' ? it.skip : it)(
    'reads an agent whose transcript is a FIFO without waiting on it, by path or by ids (CAN-9219)',
    async () => {
      const dir = seedAgentRun('wf_agent-fifo');
      execFileSync('mkfifo', [join(dir, 'agent-pipe.jsonl')]);
      await withUnservedTranscriptDaemon(async () => {
        await expect(
          readAgentByPath({ transcriptDir: dir, agentId: 'pipe' }, localEvent),
        ).resolves.toEqual({ lines: [], truncated: false });
      });
      await expect(
        readChatAgent(
          { ...CHAT, runId: 'wf_agent-fifo', agentId: 'pipe' },
          remoteEvent,
        ),
      ).resolves.toEqual({ lines: [] });
    },
  );

  (process.platform === 'win32' ? it.skip : it)(
    'reads a run whose journal is a FIFO without waiting on it',
    async () => {
      const fifo = seedRun('wf_fifo');
      execFileSync('mkfifo', [join(fifo, 'journal.jsonl')]);
      chatWith(CHAT.chatId, receiptBlocks('wf_fifo', fifo));
      expect(
        await readChatRun({ ...CHAT, runId: 'wf_fifo' }, remoteEvent),
      ).toEqual({ result: null });
    },
  );
});

// CAN-8978: a paired computer's transcripts name their tool uses' ids, and
// the Activity store keys its tool uses by them, so an id such as __proto__
// or constructor must stay an ordinary key.
describe("takes a transcript's tool-use ids, such as __proto__ or constructor, as plain ids (CAN-8978)", () => {
  const CHAT = 'device-01:chat-1';
  let store: ActivityStore;
  let previous: ReturnType<ActivityStore['getState']>;
  beforeEach(async () => {
    ({ useActivityStore: store } = await loadStores());
    previous = store.getState();
    store.setState({ bgProcesses: {}, toolUses: {} });
  });
  afterEach(() => {
    store.setState({
      bgProcesses: previous.bgProcesses,
      toolUses: previous.toolUses,
    });
  });
  /** The worktree's tool-use record, which must stay a plain record. */
  const record = (): object => {
    const toolUses = store.getState().toolUses[key] ?? {};
    expect(Object.getPrototypeOf(toolUses)).toBe(Object.prototype);
    expect(Object.keys(toolUses)).toEqual(['__proto__']);
    return toolUses;
  };

  it('from its streamed blocks', () => {
    const activity = store.getState();
    activity.handleToolUseBlock(
      SINGLE_WS,
      WORKTREE,
      CHAT,
      '__proto__',
      'Bash',
      {
        command: 'sleep 600',
        run_in_background: true,
      },
    );
    activity.handleSdkSystemEvent(SINGLE_WS, WORKTREE, CHAT, {
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-p',
      tool_use_id: '__proto__',
    });
    // A result for a tool use it never named is ignored.
    expect(() =>
      activity.handleToolResultBlock(
        SINGLE_WS,
        WORKTREE,
        CHAT,
        'constructor',
        'done',
        false,
      ),
    ).not.toThrow();
    expect(
      Object.getOwnPropertyDescriptor(record(), '__proto__')?.value,
    ).toMatchObject({ toolName: 'Bash', taskId: 'task-p' });
    expect(
      (store.getState().bgProcesses[key] ?? []).map((row) => [
        row.toolUseId,
        row.taskId,
        row.status,
      ]),
    ).toEqual([['__proto__', 'task-p', 'running']]);
  });

  it('from its transcripts as they load again', () => {
    const load = (started: boolean): void =>
      store.getState().reconstructFromMessages(SINGLE_WS, WORKTREE, [
        {
          id: CHAT,
          messages: [
            {
              timestamp: 1_700_000_000_000,
              blocks: [
                {
                  type: 'tool_use',
                  toolUseId: '__proto__',
                  toolName: 'Bash',
                  input: JSON.stringify({
                    command: 'sleep 600',
                    run_in_background: true,
                  }),
                },
                ...(started
                  ? [
                      {
                        type: 'system',
                        subtype: 'task_started',
                        task_id: 'task-p',
                        tool_use_id: '__proto__',
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
      ]);
    load(true);
    // Loaded again without the task's start, its task id carries over.
    load(false);
    expect(
      Object.getOwnPropertyDescriptor(record(), '__proto__')?.value,
    ).toMatchObject({ toolName: 'Bash', taskId: 'task-p' });
  });
});
// CAN-9017: the Claude CLI writes background output under CLAUDE_CODE_TMPDIR
// when a person sets it, so Activity reads it from there too: only from the
// CLI's own claude-<uid> subfolder of the real folder.
(process.platform === 'win32' ? describe.skip : describe)(
  "reads background output from Claude's configured temp folder (CAN-9017)",
  () => {
    const original = process.env.CLAUDE_CODE_TMPDIR;
    let base: string;
    let configured: string;
    let output: string;
    const readOutput = (outputFile: string): Promise<unknown> => {
      const handler = mockHandlers.get(IPC_CHANNELS.activityReadFullOutput);
      if (!handler) throw new Error('Full-output handler was not registered');
      return handler({}, { outputFile });
    };
    /** The refusal's code, or 'read' when the handler answered. */
    const outcome = (outputFile: string): Promise<unknown> =>
      readOutput(outputFile).then(
        () => 'read',
        (error: unknown) => readErrorClassification(error)?.code,
      );
    beforeEach(() => {
      // Outside every temp folder Activity already reads from, so only the
      // configured folder can allow it.
      const temps = [tmpdir(), '/tmp', '/private/tmp'].map((root) => {
        try {
          return realpathSync(root);
        } catch {
          return root;
        }
      });
      const outside = [homedir(), process.cwd()]
        .map((root) => realpathSync(root))
        .find((root) =>
          temps.every((temp) => {
            const rel = relative(temp, root);
            return rel.startsWith('..') || isAbsolute(rel);
          }),
        );
      if (!outside) throw new Error('No folder outside the temp folders');
      base = mkdtempSync(join(outside, '.can9017-'));
      // Modes set, not left to the umask: the confined open checks them.
      mkdirSync(join(base, 'real'), { mode: 0o755 });
      // Named through a link, as a person may set it: compared on its real path.
      symlinkSync(join(base, 'real'), join(base, 'named'));
      configured = join(base, 'named');
      const tasks = join(
        base,
        'real',
        `claude-${process.getuid?.() ?? 0}`,
        'project',
        'tasks',
      );
      mkdirSync(tasks, { recursive: true, mode: 0o755 });
      output = join(tasks, 'task-1.output');
      writeFileSync(output, 'line one\nline two\n');
    });
    afterEach(() => {
      if (original === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
      else process.env.CLAUDE_CODE_TMPDIR = original;
      rmSync(base, { recursive: true, force: true });
    });

    it("reads a task's output under the CLI's own subfolder of the folder it names", async () => {
      process.env.CLAUDE_CODE_TMPDIR = configured;
      expect(await readOutput(output)).toMatchObject({
        lines: ['line one', 'line two'],
      });
    });

    it('refuses a link out of that subfolder, one that leads nowhere, and a file beside it', async () => {
      process.env.CLAUDE_CODE_TMPDIR = configured;
      const secret = join(base, 'secret.txt');
      writeFileSync(secret, 'secret\n');
      const tasks = join(output, '..');
      symlinkSync(secret, join(tasks, 'linked.output'));
      // A folder link: the file under it isn't written yet.
      symlinkSync(base, join(tasks, 'escape'));
      writeFileSync(join(base, 'real', 'beside.output'), 'beside\n');
      // A link that leads nowhere yet: one that appears later is outside.
      symlinkSync(join(base, 'later.txt'), join(tasks, 'dangling.output'));
      for (const outputFile of [
        join(tasks, 'linked.output'),
        join(tasks, 'escape', 'later.output'),
        join(tasks, 'dangling.output'),
        join(base, 'real', 'beside.output'),
      ])
        expect(await outcome(outputFile)).toBe('input.not_accepted');
    });

    it('refuses a path that steps back out of a link, which the poller would open as written', async () => {
      process.env.CLAUDE_CODE_TMPDIR = configured;
      const tasks = join(output, '..');
      // `linked/..` is `tasks` as written, but the link's parent on disk.
      mkdirSync(join(base, 'real', 'deep', 'inner'), { recursive: true });
      writeFileSync(join(base, 'real', 'deep', 'task-1.output'), 'outside\n');
      symlinkSync(join(base, 'real', 'deep', 'inner'), join(tasks, 'linked'));
      const stepped = join(tasks, 'linked') + '/../task-1.output';
      const start = mockHandlers.get(IPC_CHANNELS.activityStartOutputPolling);
      const stop = mockHandlers.get(IPC_CHANNELS.activityStopOutputPolling);
      if (!start || !stop)
        throw new Error('Polling handlers were not registered');
      const ids = {
        projectId: SINGLE_WS,
        worktreeId: WORKTREE,
        chatId: 'chat-9017',
        taskId: 'task-9017',
      };
      try {
        expect(
          await Promise.resolve()
            .then(() => start({}, { ...ids, outputFile: stepped }))
            .then(
              () => 'polling',
              (error: unknown) => readErrorClassification(error)?.code,
            ),
        ).toBe('input.not_accepted');
        expect(await outcome(stepped)).toBe('input.not_accepted');
      } finally {
        await stop({}, ids);
      }
    });

    it('refuses a link whose target steps back through another link, as the system resolves it', async () => {
      process.env.CLAUDE_CODE_TMPDIR = configured;
      const tasks = join(output, '..');
      // `inner/..` is `tasks` as text, but the inner link's parent on disk.
      mkdirSync(join(base, 'real', 'deep', 'inner'), { recursive: true });
      writeFileSync(join(base, 'real', 'deep', 'task-1.output'), 'outside\n');
      symlinkSync(join(base, 'real', 'deep', 'inner'), join(tasks, 'inner'));
      symlinkSync('inner/../task-1.output', join(tasks, 'chained.output'));
      expect(await outcome(join(tasks, 'chained.output'))).toBe(
        'input.not_accepted',
      );
    });

    // CAN-10386, the one narrowing: the confined open holds this folder as
    // the by-id read always has, so a named folder its group or others can
    // write, where an entry could be swapped, now reads nothing.
    it('reads nothing there when others can write the folder it names (CAN-10386)', async () => {
      process.env.CLAUDE_CODE_TMPDIR = configured;
      chmodSync(join(base, 'real'), 0o775);
      expect(await readOutput(output)).toEqual({ lines: [], truncated: false });
      chmodSync(join(base, 'real'), 0o755);
      expect(await readOutput(output)).toMatchObject({
        lines: ['line one', 'line two'],
      });
    });

    // CAN-10386: a named folder inside /tmp holds its files on its own, so
    // a folder above it that others can write doesn't make them unreadable.
    it('reads the folder it names inside /tmp below a folder others can write (CAN-10386)', async () => {
      const shared = mkdtempSync(join('/tmp', 'can10386-named-'));
      try {
        // Sticky, as /tmp is: others can add entries but not rename this one.
        chmodSync(shared, 0o1777);
        const tasks = join(
          shared,
          `claude-${process.getuid?.() ?? 0}`,
          'project',
          'tasks',
        );
        mkdirSync(tasks, { recursive: true, mode: 0o755 });
        writeFileSync(join(tasks, 'task-1.output'), 'named\n');
        process.env.CLAUDE_CODE_TMPDIR = shared;
        expect(await readOutput(join(tasks, 'task-1.output'))).toEqual({
          lines: ['named'],
          truncated: false,
        });
      } finally {
        rmSync(shared, { recursive: true, force: true });
      }
    });

    // CAN-10386: but only while every folder from /tmp down to it stays in
    // place; below a folder others can write that isn't sticky, one could
    // be swapped while the file opens.
    it('reads nothing from the folder it names inside /tmp below a folder others can rename in (CAN-10386)', async () => {
      const shared = mkdtempSync(join('/tmp', 'can10386-open-'));
      try {
        const named = join(shared, 'mine');
        const tasks = join(
          named,
          `claude-${process.getuid?.() ?? 0}`,
          'project',
          'tasks',
        );
        mkdirSync(tasks, { recursive: true, mode: 0o755 });
        writeFileSync(join(tasks, 'task-1.output'), 'named\n');
        chmodSync(shared, 0o777);
        process.env.CLAUDE_CODE_TMPDIR = named;
        expect(await readOutput(join(tasks, 'task-1.output'))).toEqual({
          lines: [],
          truncated: false,
        });
      } finally {
        rmSync(shared, { recursive: true, force: true });
      }
    });

    it("refuses a paired computer's window the folder", async () => {
      process.env.CLAUDE_CODE_TMPDIR = configured;
      const handler = mockHandlers.get(IPC_CHANNELS.activityReadFullOutput);
      if (!handler) throw new Error('Full-output handler was not registered');
      expect(
        await handler(remoteEvent, { outputFile: output }).then(
          () => 'read',
          (error: unknown) => readErrorClassification(error)?.code,
        ),
      ).toBe('input.not_accepted');
      // This computer's own window reads it.
      expect(await outcome(output)).toBe('read');
    });

    it('reads nothing there when the folder is unset or relative', async () => {
      delete process.env.CLAUDE_CODE_TMPDIR;
      expect(await outcome(output)).toBe('input.not_accepted');
      // Relative, though from here it names the same real folder.
      process.env.CLAUDE_CODE_TMPDIR = relative(
        process.cwd(),
        join(base, 'real'),
      );
      expect(await outcome(output)).toBe('input.not_accepted');
    });
  },
);

// CAN-8927: a paired computer's task settles its Activity rows from that
// computer's live tasks, as a local task's rows settle from this computer's,
// through the paired live-task read the paired chat backend installs.
describe("settles a paired task's Activity rows from that computer's live tasks (CAN-8927)", () => {
  const MAC = 'Mb8kQz3Vh2xN0pRt5LwY7a';
  const LINUX = 'Lx4_Tn9-Wd2Kc7Hs1Qe6Zb';
  const qMac = (id: string): string =>
    qualifyId({ kind: 'paired-computer', deviceId: MAC }, id);
  const PAIRED_PROJECT = qMac('proj-1');
  const PAIRED_WORKTREE = qMac('wt-1');
  const PAIRED_KEY = `${PAIRED_PROJECT}/${PAIRED_WORKTREE}`;
  type Read = LiveTasksModule.LiveBgTasksRead;
  type ChatRead = Read['chats'][string];
  let store: ActivityStore;
  let liveTasks: typeof LiveTasksModule;
  let teardown: typeof PairedTeardownModule;
  /** What the paired computer answers its next read with. */
  let reply: () => Promise<Read>;
  let previous: ReturnType<ActivityStore['getState']>;
  beforeAll(async () => {
    ({ useActivityStore: store } = await loadStores());
    liveTasks =
      await import('../../renderer/src/stores/liveBackgroundTaskStore');
    teardown = await import('../../renderer/src/lib/paired-teardown');
  });
  beforeEach(() => {
    previous = store.getState();
    liveTasks.setPairedLiveTaskSource(() => reply());
  });
  afterEach(() => {
    liveTasks.setPairedLiveTaskSource(null);
    store.setState({
      bgProcesses: previous.bgProcesses,
      toolUses: previous.toolUses,
    });
  });
  const liveChat = (...taskIds: string[]): ChatRead => ({
    sessionActive: true,
    liveTasks: taskIds.map((taskId) => ({
      taskId,
      taskType: 'local_agent',
      status: 'running',
    })),
  });
  const answer = (chats: Record<string, ChatRead>): void => {
    reply = (): Promise<Read> =>
      Promise.resolve({
        chats: Object.fromEntries(
          Object.entries(chats).map(([chat, state]) => [qMac(chat), state]),
        ),
      });
  };
  const rowIn = (
    chat: string,
    id: string,
    taskId: string,
    status: BackgroundProcess['status'] = 'running',
  ): BackgroundProcess => ({
    id,
    chatId: qMac(chat),
    toolUseId: `tool-${id}`,
    taskId,
    toolName: 'Bash',
    kind: 'bash',
    description: `${taskId} there`,
    status,
    startedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    outputLines: [],
    canStop: false,
  });
  /** Each row as `chat/task: status`. */
  const statuses = (at = PAIRED_KEY): Record<string, string> =>
    Object.fromEntries(
      (store.getState().bgProcesses[at] ?? []).map((row) => [
        `${row.chatId.split(':').pop()}/${row.taskId}`,
        row.status,
      ]),
    );
  const settle = (): Promise<void> =>
    store
      .getState()
      .resolveBackgroundProcesses(PAIRED_PROJECT, PAIRED_WORKTREE, [
        qMac('chat-1'),
      ]);
  const seed = (rows: BackgroundProcess[]): void =>
    store.setState({
      bgProcesses: { ...store.getState().bgProcesses, [PAIRED_KEY]: rows },
    });

  it('settles every chat from one read: adopts what runs there, stops what ended, and keeps a transcript ending', async () => {
    answer({ 'chat-1': liveChat('task-1', 'task-5'), 'chat-3': liveChat() });
    seed([
      rowIn('chat-1', 'bg-1', 'task-1'),
      rowIn('chat-1', 'bg-2', 'task-2'),
      rowIn('chat-1', 'bg-6', 'task-6', 'completed'),
      rowIn('chat-2', 'bg-3', 'task-3'),
      rowIn('chat-3', 'bg-4', 'task-4'),
    ]);
    await settle();
    expect(statuses()).toEqual({
      'chat-1/task-1': 'running',
      // Gone from its chat's live set there.
      'chat-1/task-2': 'stopped',
      // Its transcript's ending stands.
      'chat-1/task-6': 'completed',
      // Its chat's session ended there.
      'chat-2/task-3': 'stopped',
      'chat-3/task-4': 'stopped',
      // Running there with no row: it gets one, and no Stop here.
      'chat-1/task-5': 'running',
    });
    expect(
      store
        .getState()
        .bgProcesses[PAIRED_KEY]?.find((row) => row.taskId === 'task-5'),
    ).toMatchObject({ chatId: qMac('chat-1'), canStop: false });
  });

  it('leaves the rows a capped read could have missed, and settles them once a read is complete', async () => {
    reply = (): Promise<Read> =>
      Promise.resolve({
        // Chat-1's own list was cut there, and other chats may be missing.
        chats: { [qMac('chat-1')]: { ...liveChat('cap-0'), truncated: true } },
        truncatedChats: true,
      });
    seed([
      rowIn('chat-1', 'bg-2', 'task-2'),
      rowIn('chat-2', 'bg-3', 'task-3'),
    ]);
    await settle();
    expect(statuses()).toMatchObject({
      'chat-1/task-2': 'running',
      'chat-2/task-3': 'running',
      'chat-1/cap-0': 'running',
    });
    answer({ 'chat-1': liveChat('cap-0') });
    await settle();
    expect(statuses()).toMatchObject({
      'chat-1/task-2': 'stopped',
      'chat-2/task-3': 'stopped',
      'chat-1/cap-0': 'running',
    });
  });

  it("writes nothing for a read that failed, keeps a transcript's later ending, and revives only a row a read stopped", async () => {
    reply = (): Promise<Read> =>
      Promise.reject(new Error('That computer went away.'));
    seed([
      rowIn('chat-1', 'bg-r', 'task-r'),
      rowIn('chat-1', 'bg-x', 'task-x'),
    ]);
    await settle();
    expect(statuses()).toEqual({
      'chat-1/task-r': 'running',
      'chat-1/task-x': 'running',
    });
    answer({ 'chat-1': liveChat() });
    await settle();
    expect(statuses()).toEqual({
      'chat-1/task-r': 'stopped',
      'chat-1/task-x': 'stopped',
    });
    // Its transcript then ends task-x on its own.
    store
      .getState()
      .handleSdkSystemEvent(PAIRED_PROJECT, PAIRED_WORKTREE, qMac('chat-1'), {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-x',
        status: 'completed',
      });
    // A read taken before that ending still lists both: only the row a read
    // alone had stopped runs again.
    answer({ 'chat-1': liveChat('task-r', 'task-x') });
    await settle();
    expect(statuses()).toEqual({
      'chat-1/task-r': 'running',
      'chat-1/task-x': 'completed',
    });
  });

  it("drops a read a teardown overtook, and keeps one for a computer the teardown didn't drop", async () => {
    let resolveRead: (read: Read) => void = () => undefined;
    let asked = 0;
    reply = (): Promise<Read> =>
      new Promise<Read>((resolve) => {
        asked += 1;
        resolveRead = resolve;
      });
    /** Once that computer has been asked, before it answers: the read. */
    const readOut = async (): Promise<{ pending: Promise<void> }> => {
      const before = asked;
      const pending = settle();
      for (let turn = 0; turn < 100 && asked === before; turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 1));
      expect(asked).toBe(before + 1);
      // Wrapped, so awaiting this doesn't wait for the answer.
      return { pending };
    };
    seed([rowIn('chat-1', 'bg-1', 'task-1')]);
    // Another computer is unpaired while the read is out: it still applies.
    let { pending } = await readOut();
    teardown.clearPairedComputers({ deviceIds: new Set([LINUX]) });
    resolveRead({ chats: { [qMac('chat-1')]: liveChat() } });
    await pending;
    expect(statuses()).toEqual({ 'chat-1/task-1': 'stopped' });
    // This computer is unpaired while it's out: its rows leave, and the late
    // reply doesn't bring them back.
    seed([rowIn('chat-1', 'bg-1', 'task-1')]);
    ({ pending } = await readOut());
    teardown.clearPairedComputers({ deviceIds: new Set([MAC]) });
    resolveRead({ chats: { [qMac('chat-1')]: liveChat('task-9') } });
    await pending;
    expect(store.getState().bgProcesses[PAIRED_KEY]).toBeUndefined();
  });

  it('settles a paired row as a local row settles from the same live tasks', async () => {
    const LOCAL_CHAT = 'chat-local';
    const localRow = (id: string, taskId: string): BackgroundProcess => ({
      ...rowIn('chat-1', id, taskId),
      chatId: LOCAL_CHAT,
      canStop: true,
    });
    store.setState({
      bgProcesses: {
        ...store.getState().bgProcesses,
        [key]: [localRow('bg-1', 'task-1'), localRow('bg-2', 'task-2')],
      },
    });
    seed([
      rowIn('chat-1', 'bg-1', 'task-1'),
      rowIn('chat-1', 'bg-2', 'task-2'),
    ]);
    // This computer's own live tasks, read the way a local task's are.
    const activity = (
      globalThis as unknown as {
        window: { api: { activity: Record<string, unknown> } };
      }
    ).window.api.activity;
    activity.listLiveBgTasks = (): Promise<Read> =>
      Promise.resolve({
        chats: { [LOCAL_CHAT]: liveChat('task-1', 'task-3') },
      });
    try {
      await store
        .getState()
        .resolveBackgroundProcesses(SINGLE_WS, WORKTREE, [LOCAL_CHAT]);
    } finally {
      delete activity.listLiveBgTasks;
    }
    answer({ 'chat-1': liveChat('task-1', 'task-3') });
    await settle();
    /** What a person sees of each row, by task. */
    const shown = (at: string): Record<string, unknown> =>
      Object.fromEntries(
        (store.getState().bgProcesses[at] ?? []).map((row) => [
          row.taskId ?? row.id,
          { status: row.status, kind: row.kind, description: row.description },
        ]),
      );
    expect(shown(PAIRED_KEY)).toEqual(shown(key));
    expect(Object.keys(shown(key)).sort()).toEqual([
      'task-1',
      'task-2',
      'task-3',
    ]);
    // Stop stays refused for a paired computer's rows.
    expect(
      (store.getState().bgProcesses[PAIRED_KEY] ?? []).every(
        (row) => !row.canStop,
      ),
    ).toBe(true);
  });

  it('revives a row a read stopped after its launch receipt merged into it', async () => {
    // A read creates task-z's row, and a later one stops it.
    answer({ 'chat-1': liveChat('task-z') });
    seed([]);
    await settle();
    answer({ 'chat-1': liveChat() });
    await settle();
    expect(statuses()).toEqual({ 'chat-1/task-z': 'stopped' });
    // Its launch and receipt stream in, and merge into that row.
    const activity = store.getState();
    activity.handleToolUseBlock(
      PAIRED_PROJECT,
      PAIRED_WORKTREE,
      qMac('chat-1'),
      'tool-z',
      'Bash',
      { command: 'sleep 600', run_in_background: true },
    );
    activity.handleToolResultBlock(
      PAIRED_PROJECT,
      PAIRED_WORKTREE,
      qMac('chat-1'),
      'tool-z',
      'Command running in background with ID: task-z. Output is being written to: /tmp/task-z.output',
      false,
    );
    // That computer lists it again: it runs, as one row.
    answer({ 'chat-1': liveChat('task-z') });
    await settle();
    expect(statuses()).toEqual({ 'chat-1/task-z': 'running' });
  });

  it('keeps a row a read created once its transcript backs it, past the cap on read-created rows (CAN-9401)', async () => {
    // A read creates task-c's row, and its transcript's start backs it.
    answer({ 'chat-1': liveChat('task-c') });
    seed([]);
    await settle();
    store
      .getState()
      .handleSdkSystemEvent(PAIRED_PROJECT, PAIRED_WORKTREE, qMac('chat-1'), {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-c',
        tool_use_id: 'tool-c',
      });
    // 500 newer rows a read created and no longer lists fill the cap.
    const later = Date.now() + 10_000_000;
    seed([
      ...(store.getState().bgProcesses[PAIRED_KEY] ?? []),
      ...Array.from({ length: 500 }, (_, index) => ({
        ...rowIn('chat-1', `bg-f${index}`, `task-f${index}`, 'stopped'),
        createdByRead: true as const,
        stoppedByRead: true as const,
        updatedAt: later + index,
      })),
    ]);
    // The task ends there: its row is now the oldest, but no longer one a
    // read created, so the cap keeps it.
    answer({ 'chat-1': liveChat() });
    await settle();
    expect(
      store
        .getState()
        .bgProcesses[PAIRED_KEY]?.find((row) => row.taskId === 'task-c'),
    ).toMatchObject({ status: 'stopped' });
  });

  it("keeps a row a read created once its provider's own completion backs it, past the cap (CAN-9401)", async () => {
    answer({ 'chat-1': liveChat('task-d') });
    seed([]);
    await settle();
    // Its transcript reports it done; the launch never loaded here.
    store
      .getState()
      .handleSdkSystemEvent(PAIRED_PROJECT, PAIRED_WORKTREE, qMac('chat-1'), {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-d',
        status: 'completed',
        summary: 'done',
      });
    const later = Date.now() + 10_000_000;
    seed([
      ...(store.getState().bgProcesses[PAIRED_KEY] ?? []),
      ...Array.from({ length: 500 }, (_, index) => ({
        ...rowIn('chat-1', `bg-d${index}`, `task-d${index}`, 'stopped'),
        createdByRead: true as const,
        stoppedByRead: true as const,
        updatedAt: later + index,
      })),
    ]);
    answer({ 'chat-1': liveChat() });
    await settle();
    expect(
      store
        .getState()
        .bgProcesses[PAIRED_KEY]?.find((row) => row.taskId === 'task-d'),
    ).toMatchObject({ status: 'completed' });
  });

  it('still caps a row a read created that only a session-end stop touched (CAN-9401)', async () => {
    answer({ 'chat-1': liveChat('task-y') });
    seed([]);
    await settle();
    // The session ends there, and that computer writes the task's stop; it
    // reaches this one as a paired chat event does.
    const { qualifyChatEvent } =
      await import('../../renderer/src/stores/chat/paired-computer/translate');
    const stop = qualifyChatEvent(MAC, {
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      chatId: 'chat-1',
      data: {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-y',
        status: 'stopped',
        summary: 'Session ended',
        canopy_synthetic: true,
      },
    });
    store
      .getState()
      .handleSdkSystemEvent(
        stop.projectId,
        stop.worktreeId,
        stop.chatId,
        stop.data as Record<string, unknown>,
      );
    const later = Date.now() + 10_000_000;
    seed([
      ...(store.getState().bgProcesses[PAIRED_KEY] ?? []),
      ...Array.from({ length: 500 }, (_, index) => ({
        ...rowIn('chat-1', `bg-y${index}`, `task-y${index}`, 'stopped'),
        createdByRead: true as const,
        stoppedByRead: true as const,
        updatedAt: later + index,
      })),
    ]);
    answer({ 'chat-1': liveChat() });
    await settle();
    // Still one a read alone knows: the oldest goes, and 500 stay.
    expect(
      (store.getState().bgProcesses[PAIRED_KEY] ?? []).filter(
        (row) => row.createdByRead === true,
      ),
    ).toHaveLength(500);
    expect(
      store
        .getState()
        .bgProcesses[PAIRED_KEY]?.some((row) => row.taskId === 'task-y'),
    ).toBe(false);
  });

  it('keeps a row a read created and its transcript started across a rebuild without its launch (CAN-9401)', async () => {
    answer({ 'chat-1': liveChat('task-s') });
    seed([]);
    await settle();
    store
      .getState()
      .handleSdkSystemEvent(PAIRED_PROJECT, PAIRED_WORKTREE, qMac('chat-1'), {
        type: 'system',
        subtype: 'task_started',
        task_id: 'task-s',
        tool_use_id: 'tool-s',
      });
    // The task ends there, then its chat's transcript is rebuilt before the
    // launch blocks have loaded.
    answer({ 'chat-1': liveChat() });
    await settle();
    store
      .getState()
      .reconstructFromMessages(PAIRED_PROJECT, PAIRED_WORKTREE, [
        { id: qMac('chat-1'), messages: [] },
      ]);
    expect(statuses()).toMatchObject({ 'chat-1/task-s': 'stopped' });
  });

  it("ends only its own chat's row when two chats share a task id", async () => {
    answer({ 'chat-1': liveChat(), 'chat-2': liveChat('task-1') });
    seed([
      rowIn('chat-1', 'bg-1', 'task-1'),
      rowIn('chat-2', 'bg-2', 'task-1'),
    ]);
    await settle();
    expect(statuses()).toEqual({
      'chat-1/task-1': 'stopped',
      'chat-2/task-1': 'running',
    });
  });

  it("gives a row its workflow's run id from that computer's live task, before its transcript loads (CAN-9441)", async () => {
    const { pairedLiveChatState } =
      await import('../../renderer/src/stores/chat/paired-computer/activity-reads');
    // Only a `wf_` run id crosses; anything else is dropped, not the task.
    const read = pairedLiveChatState({
      sessionActive: true,
      liveTasks: [
        { taskId: 'task-w', toolUseId: 'tool-w', runId: 'wf_new' },
        { taskId: 'task-1', runId: 'wf_old' },
        { taskId: 'task-x', runId: '../wf_x' },
        { taskId: 'task-y', runId: 7 },
      ],
    });
    expect(read?.liveTasks.map((task) => task.runId)).toEqual([
      'wf_new',
      'wf_old',
      undefined,
      undefined,
    ]);
    if (!read) throw new Error('The read was dropped.');
    answer({ 'chat-1': read });
    // A row the read created earlier, before that computer had its receipt.
    seed([rowIn('chat-1', 'bg-1', 'task-1')]);
    await settle();
    const runIds = Object.fromEntries(
      (store.getState().bgProcesses[PAIRED_KEY] ?? []).map(
        (row): [string, string | undefined] => [
          row.taskId ?? row.id,
          row.runId,
        ],
      ),
    );
    expect(runIds).toEqual({
      'task-1': 'wf_old',
      'task-w': 'wf_new',
      'task-x': undefined,
      'task-y': undefined,
    });
  });
  it("gives an open row the run id a later receipt's push names, keeping its status (CAN-9441)", async () => {
    answer({ 'chat-1': liveChat('task-w') });
    await settle();
    const row = (): BackgroundProcess | undefined =>
      store
        .getState()
        .bgProcesses[PAIRED_KEY]?.find((entry) => entry.taskId === 'task-w');
    expect(row()?.runId).toBeUndefined();
    liveTasks.deliverLiveBackgroundTaskPush({
      projectId: PAIRED_PROJECT,
      worktreeId: PAIRED_WORKTREE,
      chatId: qMac('chat-1'),
      sessionActive: true,
      liveTasks: [{ taskId: 'task-w', status: 'running', runId: 'wf_late' }],
    });
    expect(row()).toMatchObject({ runId: 'wf_late', status: 'running' });
  });
});

// CAN-9441: the host puts a Workflow launch's run id on the live task it
// reports, whichever of the receipt and the task comes first, so a paired
// window can read the run before the chat's transcript loads.
describe("puts a workflow launch's run id on its live task (CAN-9441)", () => {
  const CHAT = { projectId: 'shop', worktreeId: 'release', chatId: 'chat-1' };
  const key = buildSessionKey(CHAT.projectId, CHAT.worktreeId, CHAT.chatId);
  beforeEach(() => {
    const session: Partial<AgentSession> = {
      isDisposed: (): boolean => false,
      destroy: (): Promise<void> => Promise.resolve(),
    };
    registerSession(
      key,
      session as AgentSession,
      new AbortController(),
      'claude',
    );
  });
  afterEach(() => destroyAllSessions());
  const start = (taskId: string): void =>
    recordSessionEvent(key, {
      type: 'system',
      subtype: 'task_started',
      task_id: taskId,
      tool_use_id: `toolu_${taskId}`,
      task_type: 'local_workflow',
      description: 'Review',
    });
  const receipt = (taskId: string, runId: string): void =>
    recordSessionEvent(key, {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: `toolu_${taskId}`,
            content: [
              {
                type: 'text',
                text: `Workflow launched in background.\nTask ID: ${taskId}\nRun ID: ${runId}\nTranscript dir: /tmp/subagents/workflows/${runId}`,
              },
            ],
          },
        ],
      },
    });
  const runIds = (): Record<string, string | undefined> =>
    Object.fromEntries(
      (
        getLiveBackgroundTasksForChat(
          CHAT.projectId,
          CHAT.worktreeId,
          CHAT.chatId,
        ) ?? []
      ).map((task) => [task.taskId, task.runId]),
    );

  it('whether the task starts before or after its receipt', () => {
    start('task-a');
    receipt('task-a', 'wf_after');
    receipt('task-b', 'wf_before');
    start('task-b');
    expect(runIds()).toEqual({ 'task-a': 'wf_after', 'task-b': 'wf_before' });
  });

  it('and only a run id', () => {
    start('task-c');
    receipt('task-c', 'wf_../../etc');
    expect(runIds()).toEqual({ 'task-c': undefined });
  });
});

// CAN-9010: a request path can name any file under the temp folders, so
// another computer's window reads no background output by path; this
// computer's own windows read it as before.
// CAN-8398: the daemon's side of the background output and slash-command reads.
registerRcReadsSuite();

describe("refuses another computer's window background output by path (CAN-9010)", () => {
  let base: string;
  let output: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'can9010-'));
    output = join(base, 'task-1.output');
    writeFileSync(output, 'line one\nline two\n');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  const handler = (
    channel: string,
  ): ((event: unknown, request: unknown) => Promise<unknown>) => {
    const registered = mockHandlers.get(channel);
    if (!registered) throw new Error(`${channel} was not registered`);
    return async (event, request) => registered(event, request);
  };
  /** The refusal's code, or 'done' when the handler answered. */
  const outcome = (call: Promise<unknown>): Promise<unknown> =>
    call.then(
      () => 'done',
      (error: unknown) => readErrorClassification(error)?.code,
    );
  const ids = {
    projectId: SINGLE_WS,
    worktreeId: WORKTREE,
    chatId: 'chat-9010',
    taskId: 'task-9010',
  };

  it('refuses a full read of a temp file, which this computer reads on core-daemon (CAN-8398)', async () => {
    const read = handler(IPC_CHANNELS.activityReadFullOutput);
    const query = jest.fn();
    expect(await outcome(read(remoteEvent, { outputFile: output }))).toBe(
      'input.not_accepted',
    );
    // The daemon's own module and reader answer; only the checked path
    // crosses, never which window asked.
    const daemonQueries = createCoreWorktreeActivityModule({
      listActivityEntities: () => Promise.resolve([]),
      readWorkflowRun: () => Promise.resolve(null),
      readFullOutput: async ({ outputFile }) =>
        readActivityOutputTail(
          (await resolveActivityOutputPath(outputFile, null)).path,
          { os: hostOperatingSystem() },
        ),
    }).handlers.queries;
    query.mockImplementation((operation: string, params: unknown) =>
      daemonQueries[operation]?.(params, {
        signal: new AbortController().signal,
      } as never),
    );
    resetDaemonWorktreeActivitySessionForTests();
    const spies = [
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'authority-8398',
          canonicalDataRoot: fixture.dataDir,
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: {
                  has: (_section: string, name: string) =>
                    name === 'core.worktree.activityFullOutput.read',
                },
                query,
              },
            }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
      jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >),
    ];
    try {
      expect(await read({}, { outputFile: output })).toEqual({
        lines: ['line one', 'line two'],
        truncated: false,
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
      resetDaemonWorktreeActivitySessionForTests();
    }
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      'core.worktree.activityFullOutput.read',
      { outputFile: output },
    );
  });

  it('refuses to poll a temp file, which this computer polls', async () => {
    const start = handler(IPC_CHANNELS.activityStartOutputPolling);
    const stop = handler(IPC_CHANNELS.activityStopOutputPolling);
    try {
      expect(
        await outcome(start(remoteEvent, { ...ids, outputFile: output })),
      ).toBe('input.not_accepted');
      expect(await outcome(start({}, { ...ids, outputFile: output }))).toBe(
        'done',
      );
    } finally {
      await stop({}, ids);
    }
  });
});

// CAN-9024: a poll that ends on a line's newline sends no empty row after it,
// while a line the program printed empty still arrives, and a line split
// across polls arrives whole.
it('streams background output across polls with no empty row after each poll (CAN-9024)', async () => {
  const start = mockHandlers.get(IPC_CHANNELS.activityStartOutputPolling);
  const stop = mockHandlers.get(IPC_CHANNELS.activityStopOutputPolling);
  if (!start || !stop) throw new Error('Output handlers were not registered');
  const pushes = jest.spyOn(windowSend, 'sendToAllWindows');
  const folder = mkdtempSync(join(tmpdir(), 'bg-output-golden-'));
  const outputFile = join(folder, 'task.output');
  const request = {
    projectId: 'project',
    worktreeId: 'worktree',
    chatId: 'chat',
    taskId: 'poll-boundary',
    outputFile,
  };
  const pushed = (): string[][] =>
    pushes.mock.calls
      .filter(([channel]) => channel === IPC_CHANNELS.activityBgProcessOutput)
      .map(([, event]): string[] => {
        const lines: unknown = Reflect.get(Object(event), 'lines');
        return Array.isArray(lines)
          ? lines.filter((line): line is string => typeof line === 'string')
          : [];
      });
  /** Each write waits for the poll that reads it, not for a fixed time. */
  const polled = async (line: string): Promise<void> => {
    for (let turn = 0; turn < 200 && !pushed().flat().includes(line); turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 50));
  };
  try {
    writeFileSync(outputFile, 'one\ntwo\n');
    await start({}, request);
    await polled('two');
    writeFileSync(outputFile, 'one\ntwo\n\nthree\r\nfou');
    await polled('three');
    writeFileSync(outputFile, 'one\ntwo\n\nthree\r\nfour\nfive\n');
    await polled('five');
    const polls = pushed();
    expect(polls.length).toBeGreaterThanOrEqual(3);
    // No poll ends on an empty row; the printed blank line is kept.
    for (const lines of polls)
      expect(lines).not.toEqual([...lines.slice(0, -1), '']);
    expect(polls.flat()).toEqual(['one', 'two', '', 'three', 'four', 'five']);
  } finally {
    await stop({}, request);
    pushes.mockRestore();
    rmSync(folder, { recursive: true, force: true });
  }
});

// CAN-10386: each poll opens the output file confined, as the file checked,
// so a folder swapped for a link between a poll's check and its open is not
// followed; polling reads on once the folder is back.
(process.getuid === undefined ? it.skip : it)(
  'polls nothing through a folder swapped for a link just before the open (CAN-10386)',
  async () => {
    const start = mockHandlers.get(IPC_CHANNELS.activityStartOutputPolling);
    const stop = mockHandlers.get(IPC_CHANNELS.activityStopOutputPolling);
    if (!start || !stop) throw new Error('Output handlers were not registered');
    const pushes = jest.spyOn(windowSend, 'sendToAllWindows');
    const base = mkdtempSync(join(tmpdir(), 'can10386-poll-'));
    const folder = join(base, 'tasks');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(folder, { mode: 0o700 });
    mkdirSync(elsewhere, { mode: 0o700 });
    const outputFile = join(folder, 'task.output');
    writeFileSync(join(elsewhere, 'task.output'), 'one\nevil\n');
    const request = {
      projectId: 'project',
      worktreeId: 'worktree',
      chatId: 'chat',
      taskId: 'poll-swap',
      outputFile,
    };
    const pushed = (): string[] =>
      pushes.mock.calls
        .filter(([channel]) => channel === IPC_CHANNELS.activityBgProcessOutput)
        .flatMap(([, event]): string[] => {
          const lines: unknown = Reflect.get(Object(event), 'lines');
          return Array.isArray(lines)
            ? lines.filter((line): line is string => typeof line === 'string')
            : [];
        });
    const until = async (done: () => boolean): Promise<void> => {
      for (let turn = 0; turn < 200 && !done(); turn += 1)
        await new Promise((resolve) => setTimeout(resolve, 50));
    };
    let swapped = false;
    try {
      writeFileSync(outputFile, 'one\n');
      await start({}, request);
      await until(() => pushed().includes('one'));
      // The file grows, and the next poll's open finds its folder swapped.
      writeFileSync(outputFile, 'one\nmine\n');
      let opened = false;
      mockBeforeOpen = (): Promise<void> => {
        renameSync(folder, `${folder}-before`);
        symlinkSync(elsewhere, folder);
        swapped = true;
        return Promise.resolve();
      };
      // The swapped poll's open has settled before the folder comes back.
      mockAfterOpen = (): void => {
        opened = true;
      };
      await until(() => swapped && opened);
      rmSync(folder);
      renameSync(`${folder}-before`, folder);
      await until(() => pushed().includes('mine') || pushed().includes('evil'));
      expect(pushed()).toEqual(['one', 'mine']);
    } finally {
      mockBeforeOpen = undefined;
      await stop({}, request);
      pushes.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  },
);

// CAN-10386: a window may name the output file relative to this process's
// folder; each poll opens it as checked, made absolute, while its events
// still name it as sent.
it('polls an output file named relative to this process (CAN-10386)', async () => {
  const start = mockHandlers.get(IPC_CHANNELS.activityStartOutputPolling);
  const stop = mockHandlers.get(IPC_CHANNELS.activityStopOutputPolling);
  if (!start || !stop) throw new Error('Output handlers were not registered');
  const pushes = jest.spyOn(windowSend, 'sendToAllWindows');
  const folder = mkdtempSync(join(tmpdir(), 'can10386-relative-'));
  writeFileSync(join(folder, 'task.output'), 'one\ntwo\n');
  const was = process.cwd();
  const request = {
    projectId: 'project',
    worktreeId: 'worktree',
    chatId: 'chat',
    taskId: 'poll-relative',
    outputFile: 'task.output',
  };
  const events = (): unknown[] =>
    pushes.mock.calls
      .filter(([channel]) => channel === IPC_CHANNELS.activityBgProcessOutput)
      .map(([, event]) => event);
  try {
    process.chdir(folder);
    await start({}, request);
    for (let turn = 0; turn < 200 && events().length === 0; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 50));
    const sent = events();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      outputFile: 'task.output',
      lines: ['one', 'two'],
    });
  } finally {
    process.chdir(was);
    await stop({}, request);
    pushes.mockRestore();
    rmSync(folder, { recursive: true, force: true });
  }
});

// CAN-8752: a background task's recorded output file is read only as the
// regular file it is, inside a temp folder or an output root.
(process.getuid === undefined ? describe.skip : describe)(
  "reads a task's recorded output file only as the regular file it is (CAN-8752)",
  () => {
    let folder: string;
    let read: typeof ReaderModule.readTaskOutputFile;
    beforeAll(async () => {
      ({ readTaskOutputFile: read } =
        await import('../lib/task-output-reader'));
    });
    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), 'can8752-'));
    });
    afterEach(() => {
      mockBeforeOpen = undefined;
      mockReadlink = undefined;
      rmSync(folder, { recursive: true, force: true });
    });

    it('reads a file in a temp folder, and none outside every root', async () => {
      const output = join(folder, 'task-1.output');
      writeFileSync(output, 'line one\nline two\n');
      expect(await read(output, undefined, true)).toMatchObject({
        lines: ['line one', 'line two'],
      });
      const outside = mkdtempSync(join(homedir(), '.can8752-'));
      try {
        const escaped = join(outside, 'task-2.output');
        writeFileSync(escaped, 'secret\n');
        expect(await read(escaped, undefined, true)).toBeNull();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it('refuses a link to a file', async () => {
      const target = join(folder, 'target.txt');
      writeFileSync(target, 'target\n');
      const link = join(folder, 'task-l.output');
      symlinkSync(target, link);
      expect(await read(link, undefined, true)).toBeNull();
    });

    it('refuses a folder and a FIFO', async () => {
      const dir = join(folder, 'task-d.output');
      mkdirSync(dir);
      expect(await read(dir, undefined, true)).toBeNull();
      const fifo = join(folder, 'task-f.output');
      execFileSync('mkfifo', [fifo]);
      expect(await read(fifo, undefined, true)).toBeNull();
    });

    it('reads a group-writable folder only below a private root, and refuses a linked root', async () => {
      const outside = mkdtempSync(join(homedir(), '.can8752-'));
      try {
        const shared = join(outside, 'shared');
        mkdirSync(shared);
        chmodSync(shared, 0o775);
        const grouped = join(shared, 'task-g.output');
        writeFileSync(grouped, 'group\n');
        // As claude-<uid> (0700) under umask 002.
        expect(await read(grouped, undefined, true, [outside])).toMatchObject({
          lines: ['group'],
        });
        chmodSync(outside, 0o755);
        expect(await read(grouped, undefined, true, [outside])).toBeNull();
        chmodSync(outside, 0o700);
        writeFileSync(join(outside, 'task-r.output'), 'linked\n');
        expect(
          await read(join(outside, 'task-r.output'), undefined, true, [
            outside,
          ]),
        ).toMatchObject({ lines: ['linked'] });
        const root = join(folder, 'root');
        symlinkSync(outside, root);
        expect(
          await read(join(root, 'task-r.output'), undefined, true, [root]),
        ).toBeNull();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it('holds a private root inside a wider one, and refuses one whose parent others can rename in', async () => {
      const base = mkdtempSync(join(homedir(), '.can8752-'));
      try {
        // A wider root others can read, matched first, holding a private
        // claude-<uid>.
        chmodSync(base, 0o755);
        const claude = join(base, 'claude-root');
        mkdirSync(join(claude, 'project'), { recursive: true });
        chmodSync(claude, 0o700);
        chmodSync(join(claude, 'project'), 0o775);
        const output = join(claude, 'project', 'task-p.output');
        writeFileSync(output, 'private\n');
        expect(
          await read(output, undefined, true, [base, claude]),
        ).toMatchObject({ lines: ['private'] });
        // Its parent writable by others, and not sticky.
        chmodSync(base, 0o777);
        expect(await read(output, undefined, true, [claude])).toBeNull();
        chmodSync(base, 0o1777);
        expect(await read(output, undefined, true, [claude])).toMatchObject({
          lines: ['private'],
        });
      } finally {
        chmodSync(base, 0o700);
        rmSync(base, { recursive: true, force: true });
      }
    });

    it('refuses a file replaced between its check and its open', async () => {
      const output = join(folder, 'task-1.output');
      writeFileSync(output, 'line one\n');
      mockBeforeOpen = (): Promise<void> => {
        renameSync(output, join(folder, 'kept.output'));
        writeFileSync(output, 'swapped in\n');
        return Promise.resolve();
      };
      expect(await read(output, undefined, true)).toBeNull();
    });

    it('refuses, as a path refusal, a file that turns into a link at the full read open (CAN-10386)', async () => {
      const output = join(folder, 'task-1.output');
      writeFileSync(output, 'line one\n');
      writeFileSync(join(folder, 'elsewhere.output'), 'elsewhere\n');
      mockBeforeOpen = (): Promise<void> => {
        rmSync(output);
        symlinkSync(join(folder, 'elsewhere.output'), output);
        return Promise.resolve();
      };
      await expect(
        readActivityOutputTail(output, { os: hostOperatingSystem() }),
      ).rejects.toThrow('outputFile must be under a temp directory');
    });

    // On Linux the open file's /proc/self/fd link must be the path checked.
    // One removed since the open is named "<path> (deleted)": a file that's
    // simply gone rejects as missing, while a link anywhere else is refused
    // (CAN-10386). The link is answered here, so this runs on any host.
    it('reads a file removed after its Linux open as gone, and refuses a descriptor elsewhere (CAN-10386)', async () => {
      const output = join(folder, 'task-1.output');
      writeFileSync(output, 'line one\n');
      const resolved = join(realpathSync(folder), 'task-1.output');
      mockReadlink = (): Promise<string> => {
        rmSync(output);
        return Promise.resolve(`${resolved} (deleted)`);
      };
      await expect(
        readActivityOutputTail(output, { os: 'linux' }),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      // Gone from the path, but the descriptor names another file: refused.
      writeFileSync(output, 'line one\n');
      mockReadlink = (): Promise<string> => {
        rmSync(output);
        return Promise.resolve(
          join(realpathSync(tmpdir()), 'elsewhere.output'),
        );
      };
      await expect(
        readActivityOutputTail(output, { os: 'linux' }),
      ).rejects.toThrow('outputFile must be under a temp directory');
    });

    // A temp folder others can write in without the sticky bit doesn't keep
    // its entries in place, so a file directly in it isn't read (CAN-10386).
    // os.tmpdir() reads the real environment, not this test's copy, so the
    // real module's is stubbed for the one read.
    it('refuses a file directly in a temp folder others can write in that is not sticky (CAN-10386)', async () => {
      const loose = mkdtempSync(join(process.cwd(), '.can10386-loose-'));
      chmodSync(loose, 0o777);
      writeFileSync(join(loose, 'task-1.output'), 'secret\n');
      const temp = jest
        .spyOn(
          jest.requireActual<{ tmpdir: () => string }>('node:os'),
          'tmpdir',
        )
        .mockReturnValue(loose);
      try {
        await expect(
          readActivityOutputTail(join(loose, 'task-1.output'), {
            os: hostOperatingSystem(),
          }),
        ).rejects.toThrow('outputFile must be under a temp directory');
      } finally {
        temp.mockRestore();
        rmSync(loose, { recursive: true, force: true });
      }
    });

    // Nor is one in a private temp folder below a folder others can rename
    // entries in: the temp folder itself could be swapped (CAN-10386).
    it('refuses a file in a private temp folder below a folder others can rename entries in (CAN-10386)', async () => {
      const above = mkdtempSync(join(process.cwd(), '.can10386-above-'));
      const inner = join(above, 'tmp');
      mkdirSync(inner, { mode: 0o700 });
      chmodSync(above, 0o777);
      writeFileSync(join(inner, 'task-1.output'), 'secret\n');
      const temp = jest
        .spyOn(
          jest.requireActual<{ tmpdir: () => string }>('node:os'),
          'tmpdir',
        )
        .mockReturnValue(inner);
      try {
        await expect(
          readActivityOutputTail(join(inner, 'task-1.output'), {
            os: hostOperatingSystem(),
          }),
        ).rejects.toThrow('outputFile must be under a temp directory');
      } finally {
        temp.mockRestore();
        rmSync(above, { recursive: true, force: true });
      }
    });
  },
);

// CAN-8752: a background task's output by its ids alone, from the file this
// computer's own provider reported for exactly that task.
(process.getuid === undefined ? describe.skip : describe)(
  "reads a task's output by its ids, from the host's own record (CAN-8752)",
  () => {
    const CHAT = { projectId: 'shop', worktreeId: 'release', chatId: 'chat-1' };
    let folder: string;
    let daemonHealth: jest.SpyInstance | undefined;
    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), 'can8752-'));
      // These rows pin Electron main's in-process reader (its fallback when
      // core-daemon is unreachable, CAN-9912): a latched daemon answers in
      // process before the route opens any file the open hooks would catch.
      daemonHealth = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => true,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);
    });
    afterEach(async () => {
      daemonHealth?.mockRestore();
      daemonHealth = undefined;
      mockBeforeOpen = undefined;
      await destroyAllSessions();
      rmSync(folder, { recursive: true, force: true });
    });
    /** A session for that chat, and a background Bash launch in it. */
    const launch = (
      chat: typeof CHAT,
      taskId: string,
      outputFile: string,
      closing = 'You will be notified automatically when it completes.',
    ): void => {
      const key = buildSessionKey(chat.projectId, chat.worktreeId, chat.chatId);
      const session: Partial<AgentSession> = {
        isDisposed: (): boolean => false,
        destroy: (): Promise<void> => Promise.resolve(),
      };
      registerSession(
        key,
        session as AgentSession,
        new AbortController(),
        'claude',
      );
      const toolUseId = `toolu_${taskId}`;
      recordSessionEvent(key, {
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: toolUseId,
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'npm test',
      });
      recordSessionEvent(key, {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: toolUseId,
              content: `Command running in background with ID: ${taskId}. Output is being written to: ${outputFile}. ${closing}`,
            },
          ],
        },
      });
    };
    const read = (
      request: Record<string, unknown>,
      event: unknown = { sender: { id: 1 } },
    ): Promise<unknown> => {
      const handler = mockHandlers.get(IPC_CHANNELS.activityReadTaskOutput);
      if (!handler) throw new Error('activity:read-task-output not registered');
      return handler(event, request);
    };
    const notFound = { status: 'not_found' };

    it('serves the recorded file to this computer and to the separate Remote Control window, by ids alone', async () => {
      const output = join(folder, 'task-1.output');
      writeFileSync(output, 'line one\nline two\n');
      launch(CHAT, 'task-1', output);
      const answer = { status: 'ok', lines: ['line one', 'line two'] };
      expect(await read({ ...CHAT, taskId: 'task-1' })).toMatchObject(answer);
      expect(
        await read({ ...CHAT, taskId: 'task-1' }, remoteEvent),
      ).toMatchObject(answer);
    });

    it("records the file from the provider's current receipt, whose closing sentence is followed by another (CAN-8752)", async () => {
      const output = join(folder, 'task-current.output');
      writeFileSync(output, 'ready in 412 ms\n');
      launch(
        CHAT,
        'task-current',
        output,
        'You will be notified when it completes. To check interim output, use Read on that file path.',
      );
      expect(await read({ ...CHAT, taskId: 'task-current' })).toMatchObject({
        status: 'ok',
        lines: ['ready in 412 ms'],
      });
    });

    it('names the output file each read came from, so a read after an offset in a replaced file starts over from it (CAN-9783)', async () => {
      const output = join(folder, 'task-gen.output');
      writeFileSync(output, 'first one\nfirst two\n');
      launch(CHAT, 'task-gen', output);
      const request = { ...CHAT, taskId: 'task-gen' };
      const first = (await read(request)) as {
        nextOffset: number;
        generation: string;
      };
      expect(first.generation).toMatch(/^[0-9a-f]{16}$/);
      // The same file reads on from its offset.
      writeFileSync(output, 'first one\nfirst two\nfirst three\n');
      const after = {
        ...request,
        fromOffset: first.nextOffset,
        generation: first.generation,
      };
      expect(await read(after)).toMatchObject({
        status: 'ok',
        lines: ['first three'],
        reset: false,
        generation: first.generation,
      });
      // Replaced under the same task id, past the old offset: read from
      // its start, as a reset, naming the new file.
      writeFileSync(`${output}.next`, 'second one\nsecond two\nsecond three\n');
      renameSync(`${output}.next`, output);
      const replaced = (await read(after)) as { generation: string };
      expect(replaced).toMatchObject({
        status: 'ok',
        lines: ['second one', 'second two', 'second three'],
        reset: true,
      });
      expect(replaced.generation).toMatch(/^[0-9a-f]{16}$/);
      expect(replaced.generation).not.toBe(first.generation);
      // A generation that isn't one is refused as input.
      await expect(
        read({ ...after, generation: 'not-a-generation' }),
      ).rejects.toThrow();
    });

    it("serves a one-window paired window a task's output only while its chat is open, checked again after the read (CAN-8752)", async () => {
      const output = join(folder, 'task-open.output');
      writeFileSync(output, 'open output\n');
      launch(CHAT, 'task-open', output);
      const oneWindow = { sender: { id: 9_002 }, remoteDeviceId: 'device-01' };
      const isOneWindow = jest
        .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
        .mockImplementation((sender) => sender.id === 9_002);
      // The task's live tabs: the chat closes now, or while its read runs.
      let open = true;
      let closeDuringRead = false;
      const tabs = jest
        .spyOn(chatTabsReader, 'readChatTabsFile')
        .mockImplementation(() => {
          const live = open ? [{ id: CHAT.chatId }] : [];
          if (closeDuringRead) open = false;
          return Promise.resolve({ tabs: live } as never);
        });
      try {
        const request = { ...CHAT, taskId: 'task-open' };
        expect(await read(request, oneWindow)).toMatchObject({
          status: 'ok',
          lines: ['open output'],
        });
        open = false;
        expect(await read(request, oneWindow)).toEqual(notFound);
        open = true;
        closeDuringRead = true;
        expect(await read(request, oneWindow)).toEqual(notFound);
        // Every other caller reads as before, a closed chat included.
        closeDuringRead = false;
        open = false;
        expect(await read(request, remoteEvent)).toMatchObject({
          status: 'ok',
        });
      } finally {
        isOneWindow.mockRestore();
        tabs.mockRestore();
      }
    });

    it("serves a one-window paired window only pages of whole lines, so a page never starts or ends inside a secret its screening can't see whole (CAN-8752)", async () => {
      const secretLine = 'token canary-split-secret-value';
      const longLine = 'x'.repeat(70 * 1024);
      const output = join(folder, 'task-lines.output');
      writeFileSync(output, `${secretLine}\nnext line\n${longLine}\n`);
      launch(CHAT, 'task-lines', output);
      const oneWindow = { sender: { id: 9_002 }, remoteDeviceId: 'device-01' };
      const isOneWindow = jest
        .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
        .mockImplementation((sender) => sender.id === 9_002);
      const tabs = jest
        .spyOn(chatTabsReader, 'readChatTabsFile')
        .mockResolvedValue({ tabs: [{ id: CHAT.chatId }] } as never);
      try {
        const request = { ...CHAT, taskId: 'task-lines' };
        const inside = { ...request, fromOffset: secretLine.indexOf('split') };
        const afterSecret = { ...request, fromOffset: secretLine.length + 1 };
        const intoLong = {
          ...request,
          fromOffset: secretLine.length + 1 + 'next line\n'.length,
        };
        // From a line's start, whole lines.
        expect(await read(request, oneWindow)).toMatchObject({
          status: 'ok',
          lines: [secretLine, 'next line', longLine],
        });
        expect(await read(afterSecret, oneWindow)).toMatchObject({
          status: 'ok',
          lines: ['next line'],
        });
        // From inside the secret, nothing; nor a page that ends inside a
        // line longer than a page.
        expect(await read(inside, oneWindow)).toEqual(notFound);
        expect(await read(intoLong, oneWindow)).toEqual(notFound);
        // This computer's own window reads any page, as before.
        expect(await read(inside, { sender: { id: 1 } })).toMatchObject({
          status: 'ok',
          lines: ['split-secret-value', 'next line'],
        });
        expect(await read(intoLong, { sender: { id: 1 } })).toMatchObject({
          status: 'ok',
          lines: ['x'.repeat(64 * 1024)],
        });
      } finally {
        isOneWindow.mockRestore();
        tabs.mockRestore();
      }
    });

    it("never marks a paired window's page whole from a byte read apart from the page, when the file is rewritten in place between reads (CAN-8752)", async () => {
      const output = join(folder, 'task-rewritten.output');
      // Only the byte before the requested offset changes, to a newline.
      writeFileSync(output, 'xxxxxxxx-split-value\nnext\n');
      launch(CHAT, 'task-rewritten', output);
      const oneWindow = { sender: { id: 9_002 }, remoteDeviceId: 'device-01' };
      const isOneWindow = jest
        .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
        .mockImplementation((sender) => sender.id === 9_002);
      const tabs = jest
        .spyOn(chatTabsReader, 'readChatTabsFile')
        .mockResolvedValue({ tabs: [{ id: CHAT.chatId }] } as never);
      try {
        mockAfterFirstRead = (): void =>
          writeFileSync(output, 'xxxxxxxx\nsplit-value\nnext\n', {
            flag: 'r+',
          });
        expect(
          await read(
            { ...CHAT, taskId: 'task-rewritten', fromOffset: 9 },
            oneWindow,
          ),
        ).toEqual(notFound);
      } finally {
        mockAfterFirstRead = undefined;
        isOneWindow.mockRestore();
        tabs.mockRestore();
      }
    });

    /** A task, finished, whose output file is `content`. */
    const finished = (taskId: string, content: string): string => {
      const output = join(folder, `${taskId}.output`);
      writeFileSync(output, content);
      launch(CHAT, taskId, join(folder, 'missing.output'));
      recordSessionEvent(
        buildSessionKey(CHAT.projectId, CHAT.worktreeId, CHAT.chatId),
        {
          type: 'system',
          subtype: 'task_updated',
          task_id: taskId,
          patch: { status: 'completed', output_file: output },
        },
      );
      return output;
    };

    it("never hands a paired window a finished task's unfinished last line, yet tells it the output is done (CAN-8752)", async () => {
      // Finishing doesn't seal the file: its last line may be cut mid-write.
      const output = finished('task-unfinished', 'line one\ntoken split-sec');
      const oneWindow = { sender: { id: 9_002 }, remoteDeviceId: 'device-01' };
      const isOneWindow = jest
        .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
        .mockImplementation((sender) => sender.id === 9_002);
      const tabs = jest
        .spyOn(chatTabsReader, 'readChatTabsFile')
        .mockResolvedValue({ tabs: [{ id: CHAT.chatId }] } as never);
      const request = { ...CHAT, taskId: 'task-unfinished' };
      try {
        expect(await read(request, oneWindow)).toMatchObject({
          status: 'ok',
          lines: ['line one'],
          done: true,
        });
        expect(
          await read(
            { ...request, fromOffset: 'line one\n'.length },
            oneWindow,
          ),
        ).toMatchObject({ status: 'ok', lines: [], done: true });
        // Grown once its size was taken: still only whole lines, not done.
        mockAfterStat = (): void =>
          writeFileSync(output, 'ret-value\n', { flag: 'a' });
        expect(await read(request, oneWindow)).toMatchObject({
          status: 'ok',
          lines: ['line one'],
          done: false,
        });
        // This computer's own window reads the last line, as before.
        writeFileSync(output, 'line one\ntoken split-sec');
        expect(await read(request)).toMatchObject({
          status: 'ok',
          lines: ['line one', 'token split-sec'],
          done: true,
        });
      } finally {
        mockAfterStat = undefined;
        isOneWindow.mockRestore();
        tabs.mockRestore();
      }
    });

    it("isn't done for this computer while a finished task's unterminated last line waits past a full page of lines (CAN-8752)", async () => {
      const full = Array.from({ length: 500 }, (_, i) => `line ${i}`);
      finished('task-full-page', `head\n${full.join('\n')}\nlast`);
      const request = { ...CHAT, taskId: 'task-full-page' };
      const first = await read({ ...request, fromOffset: 'head\n'.length });
      expect(first).toMatchObject({ status: 'ok', lines: full, done: false });
      const { nextOffset } = first as { nextOffset: number };
      expect(await read({ ...request, fromOffset: nextOffset })).toMatchObject({
        status: 'ok',
        lines: ['last'],
        done: true,
      });
    });

    it("isn't done while a finished task's file goes on past the size taken when it was opened (CAN-8752)", async () => {
      const output = finished('task-growing', 'line one\n');
      const request = { ...CHAT, taskId: 'task-growing' };
      mockAfterStat = (): void =>
        writeFileSync(output, 'line two\n', { flag: 'a' });
      try {
        const first = await read(request);
        expect(first).toMatchObject({
          status: 'ok',
          lines: ['line one'],
          done: false,
        });
        const { nextOffset } = first as { nextOffset: number };
        expect(
          await read({ ...request, fromOffset: nextOffset }),
        ).toMatchObject({ status: 'ok', lines: ['line two'], done: true });
      } finally {
        mockAfterStat = undefined;
      }
    });

    it('serves the file a task_updated patch reports, over the receipt', async () => {
      const output = join(folder, 'task-u.output');
      writeFileSync(output, 'updated\n');
      launch(CHAT, 'task-u', join(folder, 'missing.output'));
      recordSessionEvent(
        buildSessionKey(CHAT.projectId, CHAT.worktreeId, CHAT.chatId),
        {
          type: 'system',
          subtype: 'task_updated',
          task_id: 'task-u',
          patch: { status: 'completed', output_file: output },
        },
      );
      expect(await read({ ...CHAT, taskId: 'task-u' })).toMatchObject({
        status: 'ok',
        lines: ['updated'],
      });
    });

    it('keeps a running task readable past 64 later launches that finished', async () => {
      const output = join(folder, 'task-run.output');
      writeFileSync(output, 'still running\n');
      launch(CHAT, 'task-run', output);
      const key = buildSessionKey(CHAT.projectId, CHAT.worktreeId, CHAT.chatId);
      for (let i = 0; i < 64; i += 1) {
        const taskId = `task-done-${i}`;
        const file = join(folder, `${taskId}.output`);
        recordSessionEvent(key, {
          type: 'system',
          subtype: 'task_started',
          task_id: taskId,
          tool_use_id: `toolu_${taskId}`,
          task_type: 'local_bash',
          is_backgrounded: true,
          description: 'npm test',
        });
        recordSessionEvent(key, {
          type: 'system',
          subtype: 'task_notification',
          task_id: taskId,
          status: 'completed',
          output_file: file,
        });
      }
      expect(await read({ ...CHAT, taskId: 'task-run' })).toMatchObject({
        status: 'ok',
        lines: ['still running'],
      });
    });

    it("keeps 64 running tasks' records when a finished task reports its first file", async () => {
      const first = join(folder, 'task-live-0.output');
      writeFileSync(first, 'first running\n');
      launch(CHAT, 'task-live-0', first);
      const key = buildSessionKey(CHAT.projectId, CHAT.worktreeId, CHAT.chatId);
      const start = (taskId: string): void =>
        recordSessionEvent(key, {
          type: 'system',
          subtype: 'task_started',
          task_id: taskId,
          tool_use_id: `toolu_${taskId}`,
          task_type: 'local_bash',
          is_backgrounded: true,
          description: 'npm test',
        });
      for (let i = 1; i < 64; i += 1) {
        const taskId = `task-live-${i}`;
        start(taskId);
        recordSessionEvent(key, {
          type: 'system',
          subtype: 'task_updated',
          task_id: taskId,
          patch: { output_file: join(folder, `${taskId}.output`) },
        });
      }
      start('task-finished');
      recordSessionEvent(key, {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task-finished',
        status: 'completed',
        output_file: join(folder, 'task-finished.output'),
      });
      expect(await read({ ...CHAT, taskId: 'task-live-0' })).toMatchObject({
        status: 'ok',
        lines: ['first running'],
      });
    });

    it("refuses another chat's task id", async () => {
      const output = join(folder, 'task-1.output');
      writeFileSync(output, 'line one\n');
      launch(CHAT, 'task-1', output);
      expect(
        await read({ ...CHAT, chatId: 'chat-2', taskId: 'task-1' }),
      ).toEqual(notFound);
    });
  },
);

// CAN-9185: a paired chat's delegate card reads its child pages on that
// computer, by that computer's own ids, only where it serves them.
describe("reads a paired chat's delegate child pages on that computer (CAN-9185)", () => {
  const DEVICE = 'Mb8kQz3Vh2xN0pRt5LwY7a';
  const paired = (id: string): string =>
    qualifyId({ kind: 'paired-computer', deviceId: DEVICE }, id);
  const pageRequest = {
    scope: {
      workspaceId: paired('proj-1'),
      worktreeId: paired('wt-1'),
      chatId: paired('chat-1'),
    },
    target: {
      kind: 'delegation' as const,
      chatId: paired('chat-1'),
      delegationId: 'deleg-1',
      runGeneration: 1,
    },
  };
  /**
   * That computer, connected and announcing `capabilities`, or still
   * connecting when `connecting`, with its state changes sent through
   * `changeState`.
   */
  function pairedApi(
    capabilities: string[],
    connecting = false,
  ): {
    api: unknown;
    invoke: jest.Mock;
    changeState: (state: unknown) => void;
  } {
    const state = connecting
      ? { status: 'connecting' }
      : { status: 'connected', version: {}, capabilities };
    let stateListener: (state: unknown) => void = () => undefined;
    const invoke = jest.fn((_device: string, channel: string) =>
      Promise.resolve(
        channel === 'chat:read-delegation-page'
          ? {
              ok: true,
              value: { messages: [], totalMessages: 0, transcriptRevision: 7 },
            }
          : undefined,
      ),
    );
    return {
      invoke,
      changeState: (next) => stateListener(next),
      api: {
        hold: () => Promise.resolve({ holdId: 'hold-1', state }),
        release: () => Promise.resolve(),
        invoke,
        send: () => undefined,
        getState: () => Promise.resolve(state),
        update: () => Promise.resolve(),
        localProjectFacts: () => Promise.resolve({}),
        onUpdate: () => () => undefined,
        onStateChanged: (_device: string, listener: (s: unknown) => void) => {
          stateListener = listener;
          return () => undefined;
        },
      },
    };
  }
  /** The window's transcript reads, with that computer's backend wired in. */
  async function windowReads(api: unknown): Promise<typeof IpcTranscriptReads> {
    const { createPairedComputerChatBackendCore } =
      await import('../../renderer/src/stores/chat/paired-computer/paired-computer-chat-backend');
    const { setPairedDelegationPageReads } =
      await import('../../renderer/src/stores/chat/paired-computer/delegation-page-seam');
    const core = createPairedComputerChatBackendCore({
      getApi: () => api as never,
    });
    setPairedDelegationPageReads(core.delegationPageReads);
    return (
      await import('../../renderer/src/client/ipc-transcript-read-client')
    ).ipcTranscriptReadClient;
  }
  const delegateReads = (invoke: jest.Mock): unknown[][] =>
    (invoke.mock.calls as unknown[][]).filter((call) =>
      String(call[1]).startsWith('chat:read-delegation-'),
    );

  afterEach(async () => {
    (
      await import('../../renderer/src/stores/chat/paired-computer/delegation-page-seam')
    ).setPairedDelegationPageReads(null);
  });

  it("reads a delegate's child page there, sending that computer's own ids", async () => {
    const { api, invoke } = pairedApi(['delegationPages']);
    const reads = await windowReads(api);
    await expect(
      reads.delegationPage(pageRequest, new AbortController().signal),
    ).resolves.toEqual({
      ok: true,
      value: { rows: [], transcriptRevision: 7 },
    });
    const sent = delegateReads(invoke);
    expect(sent).toHaveLength(1);
    const [device, channel, args] = sent[0] as [string, string, unknown[]];
    expect([device, channel]).toEqual([DEVICE, 'chat:read-delegation-page']);
    expect(args[0]).toMatchObject({
      projectId: 'proj-1',
      worktreeId: 'wt-1',
      chatId: 'chat-1',
      target: { chatId: 'chat-1', delegationId: 'deleg-1' },
    });
  });

  it("answers unavailable, sending no read, where that computer doesn't serve delegate pages", async () => {
    const { api, invoke } = pairedApi(['composer']);
    const reads = await windowReads(api);
    await expect(
      reads.delegationPage(pageRequest, new AbortController().signal),
    ).resolves.toEqual({ ok: false, kind: 'unavailable' });
    expect(delegateReads(invoke)).toEqual([]);
  });

  it('refuses a read whose target names another chat than its scope, sending nothing', async () => {
    const { api, invoke } = pairedApi(['delegationPages']);
    const reads = await windowReads(api);
    await expect(
      reads.delegationPage(
        {
          ...pageRequest,
          target: { ...pageRequest.target, chatId: paired('chat-2') },
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ ok: false, kind: 'unavailable' });
    expect(delegateReads(invoke)).toEqual([]);
  });

  it('answers unavailable when a read started while connecting is refused because the handshake ended without delegate pages', async () => {
    const { api, invoke, changeState } = pairedApi([], true);
    // Main refuses the read once the handshake shows no delegationPages,
    // and its refusal's code doesn't cross IPC.
    invoke.mockImplementation((_device: string, channel: string) => {
      if (!channel.startsWith('chat:read-delegation-'))
        return Promise.resolve(undefined);
      changeState({
        status: 'connected',
        version: {},
        capabilities: ['composer'],
      });
      return Promise.reject(new Error('Error invoking remote method: refused'));
    });
    const reads = await windowReads(api);
    await expect(
      reads.delegationPage(pageRequest, new AbortController().signal),
    ).resolves.toEqual({ ok: false, kind: 'unavailable' });
    expect(delegateReads(invoke)).toHaveLength(1);
  });

  it("reads a delegate's field body past a full page that computer redacted as failed (CAN-9785)", async () => {
    const { api, invoke } = pairedApi(['delegationPages']);
    const reads = await windowReads(api);
    const content = {
      ...pageRequest,
      messageId: 'message-1',
      blockOrdinal: 0,
      field: 'output' as const,
      offset: 0,
      limit: 65_536,
    };
    const answer = (text: string): void => {
      invoke.mockImplementation((_device: string, channel: string) =>
        Promise.resolve(
          channel === 'chat:read-delegation-content'
            ? {
                ok: true,
                value: { text, nextOffset: 65_536, byteLength: 70_000 },
              }
            : undefined,
        ),
      );
    };
    // A full page whose cut-off `<local_memory` tail that computer redacted.
    answer(`${'x'.repeat(65_536 - 13)}Kept on this computer.`);
    await expect(
      reads.content(content, new AbortController().signal),
    ).resolves.toMatchObject({ ok: true });
    answer('x'.repeat(65_536 + 23));
    await expect(
      reads.content(content, new AbortController().signal),
    ).resolves.toEqual({ ok: false, kind: 'failed' });
  });
});

describe("reads a paired task's background output on that computer (CAN-8752)", () => {
  const DEVICE = 'Mb8kQz3Vh2xN0pRt5LwY7a';
  const paired = (id: string): string =>
    qualifyId({ kind: 'paired-computer', deviceId: DEVICE }, id);
  const chat = {
    projectId: paired('proj-1'),
    worktreeId: paired('wt-1'),
    chatId: paired('chat-1'),
  };
  const output = {
    status: 'ok',
    lines: ['deploy token [secret:API_TOKEN]'],
    nextOffset: 31,
    reset: false,
    truncated: false,
    done: true,
  };
  /** That computer, connected, announcing `capabilities` and answering `reply`. */
  async function pairedOutputReads(
    capabilities: string[],
    reply: (taskId: string) => unknown,
  ): Promise<{
    invoke: jest.Mock;
    seam: { readPairedBackgroundOutput: typeof ReadPairedBackgroundOutput };
    readTaskOutput: (taskId: string) => Promise<unknown>;
  }> {
    const state = { status: 'connected', version: {}, capabilities };
    const invoke = jest.fn(
      (_device: string, channel: string, args: unknown[]) =>
        Promise.resolve(
          channel === 'activity:read-task-output'
            ? reply((args[0] as { taskId: string }).taskId)
            : undefined,
        ),
    );
    const api: unknown = {
      hold: () => Promise.resolve({ holdId: 'hold-1', state }),
      release: () => Promise.resolve(),
      invoke,
      send: () => undefined,
      getState: () => Promise.resolve(state),
      update: () => Promise.resolve(),
      localProjectFacts: () => Promise.resolve({}),
      onUpdate: () => () => undefined,
      onStateChanged: () => () => undefined,
    };
    const { createPairedComputerChatBackendCore } =
      await import('../../renderer/src/stores/chat/paired-computer/paired-computer-chat-backend');
    const seam =
      await import('../../renderer/src/stores/chat/paired-computer/background-output-seam');
    const core = createPairedComputerChatBackendCore({
      getApi: () => api as never,
    });
    seam.setPairedBackgroundOutputSource((target, taskId) =>
      core.readTaskOutput(target, taskId),
    );
    return {
      invoke,
      seam,
      readTaskOutput: (taskId) => core.readTaskOutput(chat, taskId),
    };
  }
  const unavailable = { lines: [], truncated: false, unavailable: true };
  const outputReads = (invoke: jest.Mock): unknown[][] =>
    (invoke.mock.calls as unknown[][]).filter(
      (call) => call[1] === 'activity:read-task-output',
    );

  afterEach(async () => {
    (
      await import('../../renderer/src/stores/chat/paired-computer/background-output-seam')
    ).setPairedBackgroundOutputSource(null);
  });

  it("reads it there by that computer's own chat ids and the task's id alone, keeping only the reply's known fields", async () => {
    const { invoke, seam, readTaskOutput } = await pairedOutputReads(
      ['backgroundOutput'],
      () => ({ ...output, outputFile: '/Users/sam/.claude/tasks/task-1' }),
    );
    await expect(readTaskOutput('task-1')).resolves.toEqual(output);
    await expect(
      seam.readPairedBackgroundOutput(chat, ['task-1']),
    ).resolves.toEqual({ lines: output.lines, truncated: false });
    expect(outputReads(invoke)).toHaveLength(2);
    expect(outputReads(invoke)[1]).toEqual([
      DEVICE,
      'activity:read-task-output',
      [
        {
          projectId: 'proj-1',
          worktreeId: 'wt-1',
          chatId: 'chat-1',
          taskId: 'task-1',
        },
      ],
    ]);
  });

  it("tries the provider's task id, then the launch receipt's, and answers unavailable, so the dialog drops what it showed, when that computer withholds both", async () => {
    let found = 'receipt-1';
    const { invoke, seam } = await pairedOutputReads(
      ['backgroundOutput'],
      (taskId) => (taskId === found ? output : { status: 'not_found' }),
    );
    await expect(
      seam.readPairedBackgroundOutput(chat, ['task-1', 'receipt-1']),
    ).resolves.toEqual({ lines: output.lines, truncated: false });
    expect(
      outputReads(invoke).map(
        (call) => (call[2] as [{ taskId: string }])[0].taskId,
      ),
    ).toEqual(['task-1', 'receipt-1']);
    // Withheld, as a chat whose secret values were forgotten is.
    found = '';
    await expect(
      seam.readPairedBackgroundOutput(chat, ['task-1', 'receipt-1']),
    ).resolves.toEqual(unavailable);
  });

  it("starts a new read once a row learns its provider's task id, by a new generation", async () => {
    const { pairedOutputGeneration } =
      await import('../../renderer/src/stores/chat/paired-computer/background-output-seam');
    const before = pairedOutputGeneration({});
    expect(pairedOutputGeneration({ taskId: 'task-1' })).not.toBe(before);
    expect(
      pairedOutputGeneration({ taskId: 'task-1', outputTaskId: 'receipt-1' }),
    ).not.toBe(pairedOutputGeneration({ taskId: 'task-1' }));
  });

  it('reads a reply outside its schema as not found: too many lines, too much text, a bad offset or a missing field', async () => {
    for (const reply of [
      { ...output, lines: Array.from({ length: 2_001 }, () => 'x') },
      { ...output, lines: ['x'.repeat(700_000), 'y'.repeat(400_000)] },
      // 600,000 characters, 1.2 MB once encoded: the cap counts UTF-8 bytes.
      { ...output, lines: ['é'.repeat(600_000)] },
      { ...output, nextOffset: -1 },
      { ...output, done: undefined },
      { ...output, lines: [7] },
    ]) {
      const { seam } = await pairedOutputReads(
        ['backgroundOutput'],
        () => reply,
      );
      await expect(
        seam.readPairedBackgroundOutput(chat, ['task-1']),
      ).resolves.toEqual(unavailable);
    }
  });

  it("tells a Windows computer's missing output apart from an old version in its output dialog (CAN-9163)", async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { useRemoteControlStore } =
      await import('../../renderer/src/stores/remoteControlStore');
    const { PairedActivityUpdateNotice, PairedOutputUnavailableNotice } =
      await import('../../renderer/src/components/activity/PairedActivityUpdateNotice');
    /** `notice` rendered for this paired computer on `platform`. */
    const render = (
      notice: typeof PairedOutputUnavailableNotice,
      platform: string,
    ): string => {
      // A server render reads the store's initial state, so the paired
      // computer's record goes there for the render.
      const { hosts } = useRemoteControlStore.getInitialState().state;
      hosts.splice(0, hosts.length, {
        deviceId: DEVICE,
        name: 'Studio PC',
        platform,
      } as never);
      try {
        return renderToStaticMarkup(
          createElement(notice, { projectId: chat.projectId }),
        );
      } finally {
        hosts.splice(0, hosts.length);
      }
    };
    // The output dialog's row: a Windows computer never offers
    // backgroundOutput, so it isn't asked to update; an older one is.
    const windows = render(PairedOutputUnavailableNotice, 'win32');
    expect(windows).toContain('Studio PC');
    expect(windows).toContain('show background output here yet');
    expect(windows).not.toContain('Update');
    expect(render(PairedOutputUnavailableNotice, 'darwin')).toContain(
      'to see this here',
    );
    // Other sections' notice still asks a Windows computer to update.
    expect(render(PairedActivityUpdateNotice, 'win32')).toContain(
      'to see this here',
    );
  });

  it("reads nothing where that computer doesn't serve background output", async () => {
    const { invoke, seam } = await pairedOutputReads(
      ['activityReads', 'workflowRuns'],
      () => output,
    );
    await expect(
      seam.readPairedBackgroundOutput(chat, ['task-1']),
    ).rejects.toThrow();
    expect(outputReads(invoke)).toEqual([]);
  });
});

describe('bounds a paired reply at what that computer can send (CAN-9785)', () => {
  const DEVICE = 'Mb8kQz3Vh2xN0pRt5LwY7a';
  const paired = (id: string): string =>
    qualifyId({ kind: 'paired-computer', deviceId: DEVICE }, id);
  const chat = {
    projectId: paired('proj-1'),
    worktreeId: paired('wt-1'),
    chatId: paired('chat-1'),
  };
  /** That computer's backend, connected, answering every read with `reply`. */
  async function pairedReads(
    reply: unknown,
  ): Promise<ReturnType<typeof CreatePairedBackendCore>> {
    const state = {
      status: 'connected',
      version: {},
      capabilities: ['workflowAgentTranscripts', 'toolOutput', 'images'],
    };
    const api: unknown = {
      hold: () => Promise.resolve({ holdId: 'hold-1', state }),
      release: () => Promise.resolve(),
      invoke: () => Promise.resolve(reply),
      send: () => undefined,
      getState: () => Promise.resolve(state),
      update: () => Promise.resolve(),
      localProjectFacts: () => Promise.resolve({}),
      onUpdate: () => () => undefined,
      onStateChanged: () => () => undefined,
    };
    const { createPairedComputerChatBackendCore } =
      await import('../../renderer/src/stores/chat/paired-computer/paired-computer-chat-backend');
    return createPairedComputerChatBackendCore({ getApi: () => api as never });
  }

  it("reads a workflow agent's transcript past twice the host's 4 MiB as no lines", async () => {
    const read = async (reply: unknown): Promise<unknown> =>
      (await pairedReads(reply)).readChatWorkflowAgentTranscript(
        chat,
        'wf_abc123',
        'a1',
      );
    // A full tail its redaction lengthened past 4 Mi characters still reads.
    const lines = ['x'.repeat(4 * 1024 * 1024), 'y'.repeat(4 * 1024 * 1024)];
    await expect(read({ lines })).resolves.toEqual({ lines });
    await expect(read({ lines: [...lines, 'z'] })).resolves.toEqual({
      lines: [],
    });
    // That computer's word that its newest record is past it (CAN-9791).
    const tooLarge = { lines: [], tooLarge: true };
    await expect(read(tooLarge)).resolves.toEqual(tooLarge);
  });

  it('refuses a tool output page longer than the bytes it asked for', async () => {
    const sha = 'a'.repeat(64);
    const request = {
      messageId: 'message-1',
      toolUseId: 'tool-1',
      requestId: 'request-1',
      reference: {
        version: 1 as const,
        artifactId: `sha256-v1-${sha}`,
        byteLength: 100_000,
        sha256: sha,
        encoding: 'utf-8' as const,
        mediaType: 'text/plain' as const,
      },
      offset: 0,
      limit: 4096,
    };
    const read = async (text: string): Promise<unknown> =>
      (
        await pairedReads({ text, byteLength: 100_000, nextOffset: 4096 })
      ).readToolOutput(chat, request);
    await expect(read('x'.repeat(4096))).resolves.toMatchObject({
      byteLength: 100_000,
    });
    await expect(read('x'.repeat(4097))).rejects.toThrow();
  });

  it("shows no image for a data URL longer than a 5 MiB image's", async () => {
    const read = async (dataUrl: string): Promise<unknown> =>
      (await pairedReads({ dataUrl })).readImageBlock(chat, 'message-1', 0);
    const largest = `data:image/png;base64,${'A'.repeat(4 * Math.ceil((5 * 1024 * 1024) / 3))}`;
    await expect(read(largest)).resolves.toBe(largest);
    await expect(read(`${largest}${'A'.repeat(64)}`)).resolves.toBeNull();
  });
});

// CAN-9185 2b-2: a stream card that computer settled stays a card when the
// paired chat is reopened (CAN-9414).
describe("shows a paired chat's delegate cards (CAN-9185)", () => {
  const DEVICE = 'Mb8kQz3Vh2xN0pRt5LwY7a';

  it("reads a paired card's child pages there only for a stream card, so a logged card keeps its notice", async () => {
    const { pairedDelegateCardSource } =
      await import('../../renderer/src/components/chat/paired-delegate-read-source');
    const paired = {
      scope: { workspaceId: 'proj', worktreeId: 'wt', chatId: 'chat-1' },
    };
    expect(pairedDelegateCardSource(paired, true, 'chat-stream-v2')).toBe(
      paired,
    );
    // A logged card has no child pages there; it shows the notice instead.
    expect(pairedDelegateCardSource(paired, true, 'chat-log-v1')).toBeNull();
    expect(pairedDelegateCardSource(paired, true, undefined)).toBeNull();
    // Where that computer doesn't serve them, no card reads there.
    expect(
      pairedDelegateCardSource(paired, false, 'chat-stream-v2'),
    ).toBeNull();
  });

  it('keeps a stream card that computer settled, with no route of its own, as a card (CAN-9414)', async () => {
    const { sanitizePairedMessage } =
      await import('../../renderer/src/stores/chat/paired-computer/translate');
    const settled = {
      type: 'delegated_agent_call',
      agentBlockId: 'agent-block-1',
      delegationId: 'deleg-1',
      runGeneration: 1,
      sequence: 2,
      parentHarnessId: 'claude',
      parentTurnId: 'turn-1',
      parentToolCallId: 'tool-1',
      createdAt: 1_786_104_000_000,
      selectedModelId: 'claude-sonnet-4-6',
      runtimeModelId: 'claude-sonnet-4-6',
      targetHarnessId: 'claude',
      description: 'Review the diff',
      prompt: 'Review the diff',
      executionMode: 'foreground',
      transcriptStore: 'chat-stream-v2',
      status: 'completed',
      finalText: 'Done',
      outputTruncated: false,
    };
    const reopened = sanitizePairedMessage(DEVICE, {
      id: 'message-1',
      role: 'assistant',
      timestamp: 1_786_104_000_000,
      blocks: [settled],
    } as never) as unknown as {
      readonly blocks: readonly Record<string, unknown>[];
    };
    expect(reopened.blocks).toHaveLength(1);
    expect(reopened.blocks[0]).toMatchObject({
      type: 'delegated_agent_call',
      status: 'completed',
      routeSnapshot: {
        selectedModelId: 'claude-sonnet-4-6',
        runtimeModelId: 'claude-sonnet-4-6',
        harnessId: 'claude',
      },
    });
  });
});

type Outcome = { result: unknown } | { error: Record<string, unknown> };

const localEvent: Partial<IpcMainInvokeEvent> = {};

async function ipc(
  channel: string,
  request: unknown,
  event: unknown = localEvent,
): Promise<Outcome> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} was not registered`);
  try {
    return { result: await handler(event, request) };
  } catch (error) {
    return { error: describeError(error, fixture.scrub) };
  }
}

const changedFiles = (request: unknown, event?: unknown): Promise<Outcome> =>
  ipc(IPC_CHANNELS.activityChangedFiles, request, event);
const fileDiff = (request: unknown): Promise<Outcome> =>
  ipc(IPC_CHANNELS.activityFileDiff, request);

it('classifies refused start-polling and full-read requests as input.not_accepted', async () => {
  const start = mockHandlers.get(IPC_CHANNELS.activityStartOutputPolling);
  const readFull = mockHandlers.get(IPC_CHANNELS.activityReadFullOutput);
  if (!start || !readFull)
    throw new Error('Output handlers were not registered');
  const ids = { projectId: 'project', worktreeId: 'worktree', chatId: 'chat' };
  const refused = (run: () => Promise<unknown>): Promise<unknown> =>
    Promise.resolve()
      .then(run)
      .then(
        () => undefined,
        (thrown: unknown) => toAppError(thrown),
      );

  expect(
    await refused(() =>
      start({}, { ...ids, taskId: '../x', outputFile: '/tmp/x.output' }),
    ),
  ).toMatchObject({ code: 'input.not_accepted' });
  expect(
    await refused(() =>
      start({}, { ...ids, taskId: '1', outputFile: '/etc/hosts' }),
    ),
  ).toMatchObject({ code: 'input.not_accepted' });
  expect(
    await refused(() => readFull({}, { outputFile: '/etc/hosts' })),
  ).toMatchObject({ code: 'input.not_accepted' });
});

// CAN-9488: restored from activity-diff-ipc-golden (#12066).
// CAN-8378: cancelling a Git read with a signal also ends what Git started.
(POSIX ? describe : describe.skip)('cancelled Git reads (CAN-8378)', () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** SIGKILLs `pid` only while its command line is still one this fixture started. */
  const killOwn = (pid: number, command: RegExp): void => {
    if (pid <= 0 || !alive(pid)) return;
    try {
      const line = childProcess.execFileSync(
        '/bin/ps',
        ['-o', 'command=', '-p', `${pid}`],
        { encoding: 'utf8' },
      );
      if (command.test(line)) process.kill(pid, 'SIGKILL');
    } catch {
      /* It exited. */
    }
  };
  const waitUntil = async (done: () => boolean, ms: number): Promise<void> => {
    for (let waited = 0; waited < ms && !done(); waited += 50) await delay(50);
  };
  const nameStatus = {
    kind: 'diff-name-status',
    range: { kind: 'worktree', base: 'HEAD' },
  } as const;
  const { execFile: realExecFile } =
    jest.requireActual<typeof childProcess>('node:child_process');
  const settlesWithin = (
    reading: Promise<unknown>,
    ms: number,
  ): Promise<boolean> =>
    Promise.race([
      reading.then(
        () => true,
        () => true,
      ),
      delay(ms).then(() => false),
    ]);
  // A stub a row queued but never reached must not leak into the next row.
  afterEach(() =>
    jest
      .mocked(childProcess.execFile)
      .mockReset()
      .mockImplementation(realExecFile),
  );
  afterAll(() =>
    jest
      .mocked(childProcess.execFile)
      .mockReset()
      .mockImplementation(realExecFile),
  );
  /** `stray`: the hook first leaves a reparented `sleep 30` holding Git's stderr. */
  type Hook = { ignoreTerm?: boolean; ms?: number; stray?: boolean };
  /** A committed checkout; a `hook` records its pid and blocks Git for `ms` (30 s). */
  async function checkout(hook?: Hook & { pidFile: string }): Promise<string> {
    const repo = await mkdtemp(join(tmpdir(), 'git-cancel-'));
    git(repo, ['init', '-q']);
    // Absolute worktree links whatever the developer's Git config says; the relative-pointer rows opt in.
    git(repo, ['config', 'worktree.useRelativePaths', 'false']);
    await writeFile(join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', '.']);
    git(repo, [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'a',
    ]);
    if (hook !== undefined) {
      const path = join(repo, '.git', 'fsmonitor-hook');
      const script = `${hook.ignoreTerm ? "process.on('SIGTERM', () => {}); " : ''}require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, ${hook.ms ?? 30_000})`;
      await writeFile(
        path,
        `#!/bin/sh\n${hook.stray ? `(/bin/sleep 30 </dev/null >/dev/null & echo $! > ${JSON.stringify(`${hook.pidFile}.stray`)})\n` : ''}exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)} ${JSON.stringify(hook.pidFile)}\n`,
        { mode: 0o755 },
      );
      git(repo, ['config', 'core.fsmonitor', path]);
    }
    return repo;
  }
  /** Starts a read (the change-set read by default) blocked by the hook, then runs `body` once the hook is up. */
  async function whileHookRuns(
    body: (run: {
      controller: AbortController;
      reading: Promise<unknown>;
      hookPid: number;
    }) => Promise<void>,
    hook: Hook = {},
    start: (repo: string, signal: AbortSignal) => Promise<unknown> = (
      repo,
      signal,
    ) => gitChangeSetReads(repo, signal).read(nameStatus),
  ): Promise<void> {
    const scratch = await mkdtemp(join(tmpdir(), 'git-cancel-hook-'));
    const pidFile = join(scratch, 'hook.pid');
    const repo = await checkout({ ...hook, pidFile });
    const controller = new AbortController();
    const reading = start(repo, controller.signal);
    reading.catch(() => undefined);
    let hookPid = 0;
    try {
      await waitUntil(() => {
        hookPid = Number(
          readFileSync(pidFile, { encoding: 'utf8', flag: 'a+' }) || 0,
        );
        return hookPid > 0;
      }, 10_000);
      expect(hookPid).toBeGreaterThan(0);
      await body({ controller, reading, hookPid });
    } finally {
      controller.abort();
      killOwn(hookPid, /node/);
      killOwn(
        Number(
          readFileSync(`${pidFile}.stray`, { encoding: 'utf8', flag: 'a+' }) ||
            0,
        ),
        /sleep/,
      );
      await rm(scratch, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  }
  it('signals nothing when Git exited before its helper listing returned (a reused root PID)', async () => {
    const bystander = realExecFile('/bin/sleep', ['30'], () => undefined);
    const bystanderPid = bystander.pid ?? 0;
    const kill = jest.spyOn(process, 'kill');
    try {
      await whileHookRuns(
        async ({ controller, reading, hookPid }) => {
          const gitPid = Number(
            childProcess.execFileSync(
              '/bin/ps',
              ['-o', 'ppid=', '-p', `${hookPid}`],
              { encoding: 'utf8' },
            ),
          );
          let delivered = (): void => undefined;
          const listed = new Promise<void>((resolve) => {
            delivered = resolve;
          });
          // The listing returns after Git exited and names a bystander as Git's child, as a reused PID would.
          jest
            .mocked(childProcess.execFile)
            .mockImplementationOnce((_file, _args, _options, callback) =>
              realExecFile('/bin/sleep', ['3'], () => {
                callback?.(
                  null,
                  `${bystanderPid} ${gitPid} Thu Jan  1 00:00:00 1970\n`,
                  '',
                );
                delivered();
              }),
            );
          controller.abort();
          await listed;
          expect(kill).not.toHaveBeenCalledWith(
            bystanderPid,
            expect.anything(),
          );
          expect(alive(bystanderPid)).toBe(true);
          await expect(reading).rejects.toThrow();
        },
        { ms: 1_500 },
      );
    } finally {
      kill.mockRestore();
      bystander.kill();
    }
  }, 30_000);

  /** A strict read (runGitUntrimmedBuffer): `ls-files --others` runs the hook. */
  const strictRead =
    (timeoutMs: number) =>
    (repo: string, signal: AbortSignal): Promise<unknown> =>
      listUntrackedFilesStrict(repo, { timeoutMs, signal });
  const timedOut = { killed: true, signal: 'SIGTERM' };

  it('rejects a timed-out read that Git finished while its helpers were listed, never a success', async () => {
    let listing: childProcess.ChildProcess | undefined;
    let started = 0;
    let settled = 0;
    try {
      await whileHookRuns(
        async ({ reading }) => {
          // Only this read's helper listing is held, so Git ends on its own: the hook exits after 3 s and Git exits 0.
          // An earlier row's `ps -p` re-read, still pending from its grace, passes through.
          jest
            .mocked(childProcess.execFile)
            .mockImplementation((file, args, options, callback) => {
              if (file !== '/bin/ps' || Array.from(args ?? [])[0] !== '-A')
                return realExecFile(file, args, options, callback);
              listing = realExecFile('/bin/sleep', ['10'], () =>
                callback?.(null, '', ''),
              );
              return listing;
            });
          expect(await settlesWithin(reading, 8_000)).toBe(true);
          expect(listing?.exitCode).toBeNull();
          // Git outlived the 1.5 s timeout until the hook's 3 s: it was not ended at the timeout.
          expect(settled - started).toBeGreaterThanOrEqual(3_000);
          await expect(reading).rejects.toMatchObject({
            ...timedOut,
            code: null,
          });
        },
        { ms: 3_000 },
        (repo, signal) => {
          started = Date.now();
          const reading = strictRead(1_500)(repo, signal);
          const stamp = (): void => {
            settled = Date.now();
          };
          void reading.then(stamp, stamp);
          return reading;
        },
      );
    } finally {
      listing?.kill();
    }
  }, 30_000);

  /**
   * Cuts the next `ms` timer to `afterMs` (0: a microtask right after it is
   * armed, so before Git can exec), then holds the first `/bin/ps -A` listing
   * the timeout's walk starts, so Git can finish while the call has already
   * timed out.
   */
  function holdWalkAfterTimer(
    ms: number,
    afterMs: number,
  ): { held: () => boolean; release: () => void } {
    const realSetTimeout = globalThis.setTimeout;
    let fired = false;
    let listing: childProcess.ChildProcess | undefined;
    const fire = (callback: () => void): void => {
      fired = true;
      callback();
    };
    const timer = jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback: () => void, delayMs?: number) => {
        if (delayMs !== ms) return realSetTimeout(callback, delayMs);
        timer.mockRestore();
        if (afterMs > 0) return realSetTimeout(() => fire(callback), afterMs);
        queueMicrotask(() => fire(callback));
        return realSetTimeout(() => undefined, 0);
      });
    jest
      .mocked(childProcess.execFile)
      .mockImplementation((file, args, options, callback) => {
        if (
          !fired ||
          listing !== undefined ||
          file !== '/bin/ps' ||
          Array.from(args ?? [])[0] !== '-A'
        )
          return realExecFile(file, args, options, callback);
        listing = realExecFile('/bin/sleep', ['10'], () =>
          callback?.(null, '', ''),
        );
        return listing;
      });
    return {
      held: () => listing !== undefined,
      release: () => {
        timer.mockRestore();
        listing?.kill();
      },
    };
  }

  /** Whether the admin entry `checkout/.git` names points back at `checkout`, i.e. Git registers it there. */
  const registeredAt = (checkout: string): boolean => {
    try {
      // A relative pointer is relative to the checkout, a relative backlink to the admin entry, as Git reads them.
      const admin = resolve(
        checkout,
        readFileSync(join(checkout, '.git'), 'utf8')
          .slice('gitdir: '.length)
          .replace(/\n$/, ''),
      );
      const backlink = resolve(
        admin,
        readFileSync(join(admin, 'gitdir'), 'utf8').replace(/\n$/, ''),
      );
      return realpathSync(backlink) === realpathSync(join(checkout, '.git'));
    } catch {
      return false;
    }
  };

  /**
   * Whether `checkout/.git` and its admin entry's backlink are both relative,
   * as `worktree.useRelativePaths` writes them (Git 2.48 and later).
   * CAN-9488: strengthened (R2), so the relative-pointer rows can't pass on
   * absolute pointers.
   */
  const relativeLinks = (checkout: string): boolean => {
    const pointer = readFileSync(join(checkout, '.git'), 'utf8')
      .slice('gitdir: '.length)
      .replace(/\n$/, '');
    const backlink = readFileSync(
      join(resolve(checkout, pointer), 'gitdir'),
      'utf8',
    ).replace(/\n$/, '');
    if (isAbsolute(pointer) || isAbsolute(backlink))
      throw new Error(
        `${checkout}: Git wrote absolute worktree links; these rows need Git 2.48 or later (worktree.useRelativePaths).`,
      );
    return true;
  };

  /** A destination reached through a symlink one level deeper than the repository, which Git's relative links resolve physically. */
  const symlinkedDestination = async (repo: string): Promise<string> => {
    await mkdir(`${repo}-real/a`, { recursive: true });
    await symlink(`${repo}-real/a`, `${repo}-link`);
    return join(`${repo}-link`, 'to');
  };

  it('keeps a relative-pointer move into a symlinked destination that Git finished during the timeout walk', async () => {
    const repo = await checkout();
    git(repo, ['config', 'worktree.useRelativePaths', 'true']);
    const from = `${repo}-from`;
    const to = await symlinkedDestination(repo);
    git(repo, ['worktree', 'add', '-q', from, '-b', 'moving']);
    expect(relativeLinks(from)).toBe(true);
    await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
    const hook = join(repo, '.git', 'slow-fsmonitor');
    await writeFile(hook, '#!/bin/sh\n/bin/sleep 1\nexit 1\n', { mode: 0o755 });
    git(repo, ['config', 'core.fsmonitor', hook]);
    const walk = holdWalkAfterTimer(WORKTREE_GIT_TIMEOUT_MS, 200);
    const moving = moveWorktree(repo, from, to);
    moving.catch(() => undefined);
    try {
      await waitUntil(() => !existsSync(from) && existsSync(to), 15_000);
      // Git renames the checkout and writes its relative links from real paths; only then is the timeout reported.
      const realTo = realpathSync(to);
      await waitUntil(() => registeredAt(realTo), 15_000);
      expect(registeredAt(realTo)).toBe(true);
      expect(relativeLinks(realTo)).toBe(true);
      expect(walk.held()).toBe(true);
      walk.release();
      await expect(moving).resolves.toBeUndefined();
      expect(await readFile(join(to, 'uncommitted.txt'), 'utf8')).toBe(
        'keep\n',
      );
      expect(git(to, ['status', '--porcelain'])).toContain('uncommitted.txt');
    } finally {
      walk.release();
      await moving.catch(() => undefined);
      for (const path of [`${repo}-link`, `${repo}-real`, from, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  it('relinks a relative-pointer move into a symlinked destination so Git can follow it', async () => {
    const repo = await checkout();
    git(repo, ['config', 'worktree.useRelativePaths', 'true']);
    const from = `${repo}-from`;
    const to = await symlinkedDestination(repo);
    git(repo, ['worktree', 'add', '-q', from, '-b', 'relinked']);
    expect(relativeLinks(from)).toBe(true);
    await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
    // The hook renames the checkout first, so Git fails with both relative links stale and the recovery writes them.
    const hook = join(repo, '.git', 'renaming-fsmonitor');
    await writeFile(
      hook,
      `#!/bin/sh\n[ -d ${JSON.stringify(from)} ] && /bin/mv ${JSON.stringify(from)} ${JSON.stringify(to)}\nexit 1\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hook]);
    try {
      await expect(moveWorktree(repo, from, to)).resolves.toBeUndefined();
      expect(git(to, ['status', '--porcelain'])).toContain('uncommitted.txt');
    } finally {
      for (const path of [`${repo}-link`, `${repo}-real`, from, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  it('relinks by replacing a symlinked backlink file, never writing through it', async () => {
    const repo = await checkout();
    const from = `${repo}-from`;
    const to = `${repo}-to`;
    const sentinel = `${repo}-sentinel`;
    git(repo, ['worktree', 'add', '-q', from, '-b', 'guarded']);
    const admin = resolve(
      from,
      readFileSync(join(from, '.git'), 'utf8').slice('gitdir: '.length).trim(),
    );
    await writeFile(sentinel, 'sentinel\n');
    // Once Git has started, the hook renames the checkout and turns the backlink into a symlink to the sentinel.
    const hook = join(repo, '.git', 'planting-fsmonitor');
    await writeFile(
      hook,
      `#!/bin/sh\n[ -d ${JSON.stringify(from)} ] && /bin/mv ${JSON.stringify(from)} ${JSON.stringify(to)} && /bin/ln -sf ${JSON.stringify(sentinel)} ${JSON.stringify(join(admin, 'gitdir'))}\nexit 1\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hook]);
    try {
      await expect(moveWorktree(repo, from, to)).resolves.toBeUndefined();
      expect(await readFile(sentinel, 'utf8')).toBe('sentinel\n');
      expect(registeredAt(to)).toBe(true);
      // No temp from the link-file rewrite is left to show up in the checkout or the admin entry.
      expect(
        [...readdirSync(to), ...readdirSync(admin)].filter((name) =>
          name.includes('.canopy-'),
        ),
      ).toEqual([]);
    } finally {
      for (const path of [to, from, sentinel, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses a failed move whose renamed checkout names another worktree, repairing nothing', async () => {
    const repo = await checkout();
    const from = `${repo}-from`;
    const to = `${repo}-to`;
    const other = `${repo}-other`;
    git(repo, ['worktree', 'add', '-q', from, '-b', 'moving']);
    git(repo, ['worktree', 'add', '-q', other, '-b', 'other']);
    await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
    // The hook renames the checkout and points it at the other worktree's entry, then Git fails.
    const hook = join(repo, '.git', 'swapping-fsmonitor');
    await writeFile(
      hook,
      `#!/bin/sh\n[ -d ${JSON.stringify(from)} ] && /bin/mv ${JSON.stringify(from)} ${JSON.stringify(to)} && /bin/cp ${JSON.stringify(join(other, '.git'))} ${JSON.stringify(join(to, '.git'))}\nexit 1\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hook]);
    try {
      await expect(moveWorktree(repo, from, to)).rejects.toThrow();
      // Nothing was deleted or relinked: the other worktree is still registered where it is.
      expect(await readFile(join(to, 'uncommitted.txt'), 'utf8')).toBe(
        'keep\n',
      );
      expect(registeredAt(other)).toBe(true);
    } finally {
      for (const path of [to, from, other, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  it("relinks only the moved checkout: another repository's checkout at a stale registration's path is untouched", async () => {
    const repo = await checkout();
    const other = await checkout();
    const from = `${repo}-from`;
    const to = `${repo}-to`;
    const shared = `${repo}-shared`;
    git(repo, ['worktree', 'add', '-q', from, '-b', 'moving']);
    // A registration of this repository whose folder is gone, now holding the other repository's checkout.
    git(repo, ['worktree', 'add', '-q', shared, '-b', 'stale']);
    await rm(shared, { recursive: true, force: true });
    git(other, ['worktree', 'add', '-q', shared, '-b', 'theirs']);
    const theirs = readFileSync(join(shared, '.git'));
    await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
    // The hook renames the checkout first, so Git fails with both links stale and the recovery relinks them.
    const hook = join(repo, '.git', 'renaming-fsmonitor');
    await writeFile(
      hook,
      `#!/bin/sh\n[ -d ${JSON.stringify(from)} ] && /bin/mv ${JSON.stringify(from)} ${JSON.stringify(to)}\nexit 1\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hook]);
    try {
      await expect(moveWorktree(repo, from, to)).resolves.toBeUndefined();
      expect(registeredAt(to)).toBe(true);
      expect(readFileSync(join(shared, '.git'))).toEqual(theirs);
      expect(registeredAt(shared)).toBe(true);
    } finally {
      for (const path of [to, from, shared, other, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  it('never adopts a destination that existed before the move, even one naming the moved entry', async () => {
    const repo = await checkout();
    const from = `${repo}-from`;
    const to = `${repo}-to`;
    const elsewhere = `${repo}-elsewhere`;
    git(repo, ['worktree', 'add', '-q', from, '-b', 'copied']);
    await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
    // A copy already at the destination names the same admin entry; Git would move into it, as to/<name>.
    childProcess.execFileSync('/bin/cp', ['-R', from, to]);
    // The hook takes the real checkout elsewhere, so Git fails with the old path gone.
    const hook = join(repo, '.git', 'removing-fsmonitor');
    await writeFile(
      hook,
      `#!/bin/sh\n[ -d ${JSON.stringify(from)} ] && /bin/mv ${JSON.stringify(from)} ${JSON.stringify(elsewhere)}\nexit 1\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hook]);
    try {
      await expect(moveWorktree(repo, from, to)).rejects.toThrow();
      // Not adopted, not relinked: Git's entry still names the old path.
      expect(registeredAt(to)).toBe(false);
      expect(await readFile(join(elsewhere, 'uncommitted.txt'), 'utf8')).toBe(
        'keep\n',
      );
    } finally {
      for (const path of [to, from, elsewhere, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  /** Opens a FIFO for writing and closes it, so a reader blocked on it gets EOF. */
  const unblockFifo = (path: string): void => {
    try {
      closeSync(openSync(path, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
    } catch {
      /* No reader is waiting. */
    }
  };

  it.each([
    ['missing', (): void => undefined],
    [
      'a file that is not a gitdir pointer',
      (dotGit: string): void => writeFileSync(dotGit, 'not a pointer\n'),
    ],
    [
      'a FIFO',
      (dotGit: string): void => {
        childProcess.execFileSync('mkfifo', [dotGit]);
      },
    ],
  ])(
    'refuses a move whose .git is %s before Git runs: it never adopts or hangs, and moves nothing',
    async (_label, makeDotGit) => {
      const repo = await checkout();
      const from = `${repo}-not-a-checkout`;
      const to = `${repo}-to`;
      await mkdir(from);
      makeDotGit(join(from, '.git'));
      const moving = moveWorktree(repo, from, to);
      moving.catch(() => undefined);
      try {
        // A FIFO with no writer must not block the pointer read.
        expect(await settlesWithin(moving, 5_000)).toBe(true);
        await expect(moving).rejects.toThrow('.git pointer could not be read');
        expect(existsSync(from)).toBe(true);
        expect(existsSync(to)).toBe(false);
      } finally {
        unblockFifo(join(from, '.git'));
        await moving.catch(() => undefined);
        for (const path of [to, from, repo])
          await rm(path, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('settles a removal whose .git is not a readable pointer file (a FIFO) long before its deadline: it never hangs', async () => {
    const repo = await checkout();
    const checkoutPath = `${repo}-fifo`;
    await mkdir(checkoutPath);
    const dotGit = join(checkoutPath, '.git');
    childProcess.execFileSync('mkfifo', [dotGit]);
    const removing = removeWorktree(repo, checkoutPath);
    removing.catch(() => undefined);
    try {
      // The pointer read runs before Git's deadline starts, so a FIFO with no writer must not block it.
      expect(await settlesWithin(removing, 10_000)).toBe(true);
      await expect(removing).rejects.toThrow();
      expect(existsSync(checkoutPath)).toBe(true);
    } finally {
      unblockFifo(dotGit);
      await removing.catch(() => undefined);
      for (const path of [checkoutPath, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps reporting a timed-out removal whose admin entry Git could not delete', async () => {
    const repo = await checkout();
    // A newline, so the newline-split `worktree list` parse would miss the leftover registration.
    const checkoutPath = `${repo}-removed\nnewline`;
    git(repo, ['worktree', 'add', '-q', checkoutPath, '-b', 'stuck']);
    const admin = resolve(
      checkoutPath,
      readFileSync(join(checkoutPath, '.git'), 'utf8')
        .slice('gitdir: '.length)
        .trim(),
    );
    // Git deletes the checkout, then fails on the read-only admin entry, so the worktree stays registered.
    chmodSync(admin, 0o555);
    const walk = holdWalkAfterTimer(getWorktreeDeleteTimeoutMs(), 0);
    const removing = removeWorktree(repo, checkoutPath);
    removing.catch(() => undefined);
    try {
      await waitUntil(() => !existsSync(checkoutPath), 15_000);
      // Git deleted the checkout, so only the admin-entry check keeps this removal reported as failed.
      expect(existsSync(checkoutPath)).toBe(false);
      await delay(1_000);
      expect(walk.held()).toBe(true);
      walk.release();
      await expect(removing).rejects.toMatchObject({ killed: true });
      expect(existsSync(admin)).toBe(true);
      expect(
        git(repo, ['worktree', 'list', '--porcelain', '-z'])
          .split('\0')
          .some((field) => field.endsWith('-removed\nnewline')),
      ).toBe(true);
    } finally {
      walk.release();
      await removing.catch(() => undefined);
      chmodSync(admin, 0o755);
      for (const path of [checkoutPath, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('activity:file-diff', () => {
  // This block tests main's in-process remote-pin and git-ignore diff semantics
  // without a live daemon; daemon-routed equivalence runs in the daemon block below.
  const activityRouteSpies: jest.SpyInstance[] = [];
  beforeAll(() => {
    resetDaemonWorktreeActivitySessionForTests();
    activityRouteSpies.push(
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'in-process-test',
          canonicalDataRoot: fixture.dataDir,
        }),
      jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: { has: () => false },
                query: jest.fn(),
              },
            }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >),
      jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >),
    );
  });
  afterAll(() => {
    for (const spy of activityRouteSpies.splice(0)) spy.mockRestore();
    resetDaemonWorktreeActivitySessionForTests();
  });

  // A remote controller never gets a git-ignored file (CAN-8685); this
  // computer's own windows still do.
  it('refuses a git-ignored file to a remote caller only', async () => {
    const worktree = fixture.worktreePath(SINGLE_WS);
    const exclude = resolve(
      worktree,
      git(worktree, ['rev-parse', '--git-path', 'info/exclude']),
    );
    const excluded = await readFile(exclude, 'utf8').catch(() => '');
    // `.env` is ignored, `.env/` (the folder form) is not: a check of the
    // raw `.env/` would see the folder rule while the reader opens the file.
    await writeFile(exclude, `${excluded}\n/.env\n!/.env/\n`);
    await writeFile(join(worktree, '.env'), 'API_KEY=local-only\n');
    const request = {
      projectId: SINGLE_WS,
      worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
      filePath: '.env',
      source: 'uncommitted',
    };
    try {
      expect(await fileDiff(request)).toMatchObject({
        result: { newValue: 'API_KEY=local-only\n' },
      });
      expect(
        await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
      ).toMatchObject({
        error: { message: 'This file is not shown remotely' },
      });
      // An untracked ignored file isn't one Changed Files lists, so the
      // listed-path gate (CAN-8720) refuses it first; the ignore check
      // itself still withholds it.
      expect(await workingTreeIgnoreState(worktree, '.env')).toBe('withheld');
      // Other spellings the reader opens as `.env` are refused too, so the
      // check and the reader can't normalize differently (review 2).
      for (const filePath of [
        '.env/',
        './.env',
        // Spellings Git and the reader resolve differently (review 3).
        '.env/.',
        '.env/./',
        './.env/.',
        ...(process.platform === 'win32' ? ['.env\\'] : []),
      ])
        expect(
          await ipc(
            IPC_CHANNELS.activityFileDiff,
            { ...request, filePath },
            remoteEvent,
          ),
        ).toMatchObject({
          error: { message: 'This file is not shown remotely' },
        });
      // On POSIX `.env\` names another, absent file, which isn't listed.
      if (process.platform !== 'win32')
        expect(
          await ipc(
            IPC_CHANNELS.activityFileDiff,
            { ...request, filePath: '.env\\' },
            remoteEvent,
          ),
        ).toMatchObject({
          error: { message: 'This file is not shown remotely' },
        });
      // The listed-path gate's refusal reaches the remote caller as
      // input.not_accepted; the ignored-file code is pinned below, where
      // the ignore check fires (CAN-8746 tracks this one's copy).
      const handler = mockHandlers.get(IPC_CHANNELS.activityFileDiff);
      if (!handler) throw new Error('activity:file-diff was not registered');
      const thrown: unknown = await Promise.resolve()
        .then(() => handler(remoteEvent, request))
        .then(
          () => undefined,
          (refused: unknown) => refused,
        );
      const converted: unknown = JSON.parse(
        toIpcRejection(IPC_CHANNELS.activityFileDiff, thrown).message,
      );
      expect(converted).toHaveProperty('appError.code', 'input.not_accepted');
      // A committed diff of it is refused too: it isn't in the committed
      // change set (CAN-7777), though it would read only Git's history.
      expect(
        await ipc(
          IPC_CHANNELS.activityFileDiff,
          { ...request, source: 'committed' },
          remoteEvent,
        ),
      ).toMatchObject({
        error: { message: 'This file is not shown remotely' },
      });
      // A file Git doesn't ignore still reads remotely.
      expect(
        await ipc(
          IPC_CHANNELS.activityFileDiff,
          { ...request, filePath: 'untracked.txt' },
          remoteEvent,
        ),
      ).toEqual(await fileDiff({ ...request, filePath: 'untracked.txt' }));
      // So does a canonical nested path: the rule doesn't over-refuse
      // (review 3).
      await mkdir(join(worktree, 'nested', 'src'), { recursive: true });
      await writeFile(join(worktree, 'nested', 'src', 'a.ts'), 'export {};\n');
      const nested = { ...request, filePath: 'nested/src/a.ts' };
      expect(
        await ipc(IPC_CHANNELS.activityFileDiff, nested, remoteEvent),
      ).toEqual(await fileDiff(nested));
      expect(await fileDiff(nested)).toMatchObject({
        result: { newValue: 'export {};\n' },
      });
      // A listed path whose working-tree file is untracked and ignored is
      // refused by the ignore check, past the listed-path gate: a staged
      // deletion recreated in place, and a committed file removed from the
      // index with an ignore rule (CAN-8685 after CAN-8720). CAN-9488:
      // strengthened (R1), from the deleted source's 'reads remotely what
      // the ignore check must not refuse'.
      await writeFile(join(worktree, 'keep.txt'), 'API_KEY=recreated\n');
      await writeFile(exclude, `${excluded}\n/keep.txt\n/edit.txt\n`);
      git(worktree, ['rm', '--cached', '-q', 'edit.txt']);
      const recreated = { ...request, filePath: 'keep.txt' };
      const unindexed = { ...request, filePath: 'edit.txt' };
      expect({
        recreated: await ipc(
          IPC_CHANNELS.activityFileDiff,
          recreated,
          remoteEvent,
        ),
        unindexed: await ipc(
          IPC_CHANNELS.activityFileDiff,
          unindexed,
          remoteEvent,
        ),
      }).toMatchObject({
        recreated: {
          error: { message: 'Ignored files are not shown remotely' },
        },
        unindexed: {
          error: { message: 'Ignored files are not shown remotely' },
        },
      });
      // That refusal reaches the remote caller, after the IPC conversion, as
      // its own code with fixed copy.
      const ignored: unknown = await Promise.resolve()
        .then(() => handler(remoteEvent, unindexed))
        .then(
          () => undefined,
          (refused: unknown) => refused,
        );
      const ignoredConverted: unknown = JSON.parse(
        toIpcRejection(IPC_CHANNELS.activityFileDiff, ignored).message,
      );
      expect(ignoredConverted).toHaveProperty(
        'appError.code',
        'input.remote_ignored_file_refused',
      );
      expect(ignoredConverted).toHaveProperty(
        'appError.copy.title',
        "This file isn't shown on another computer.",
      );
    } finally {
      await rm(join(worktree, '.env'), { force: true });
      await rm(join(worktree, 'nested'), { recursive: true, force: true });
      await rm(join(worktree, 'keep.txt'), { force: true });
      git(worktree, ['reset', '-q', '--', 'edit.txt']);
      await writeFile(exclude, excluded);
    }
  });

  // Glob characters in a name must not match another, tracked file in the
  // ignore check (review 4).
  it('refuses an ignored file whose name holds glob characters matching a tracked file', async () => {
    const worktree = fixture.worktreePath(SINGLE_WS);
    const exclude = resolve(
      worktree,
      git(worktree, ['rev-parse', '--git-path', 'info/exclude']),
    );
    const excluded = await readFile(exclude, 'utf8').catch(() => '');
    await writeFile(exclude, `${excluded}\n/secret\\[1\\].env\n`);
    await writeFile(join(worktree, 'secret1.env'), 'tracked\n');
    git(worktree, ['add', 'secret1.env']);
    await writeFile(join(worktree, 'secret[1].env'), 'API_KEY=glob\n');
    await mkdir(join(worktree, 'app', '[id]'), { recursive: true });
    await writeFile(join(worktree, 'app', '[id]', 'page.tsx'), 'page\n');
    const request = {
      projectId: SINGLE_WS,
      worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
      filePath: 'secret[1].env',
      source: 'uncommitted',
    };
    const head = git(worktree, ['rev-parse', 'HEAD']);
    let committed = false;
    try {
      expect(
        await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
      ).toMatchObject({
        error: { message: 'This file is not shown remotely' },
      });
      expect(await workingTreeIgnoreState(worktree, 'secret[1].env')).toBe(
        'withheld',
      );
      // A name with brackets that Git doesn't ignore still diffs remotely.
      const page = { ...request, filePath: 'app/[id]/page.tsx' };
      expect(
        await ipc(IPC_CHANNELS.activityFileDiff, page, remoteEvent),
      ).toEqual(await fileDiff(page));
      expect(await fileDiff(page)).toMatchObject({
        result: { newValue: 'page\n' },
      });
      // CAN-9488: strengthened (R2). Listed, the bracketed name reaches the
      // ignore check past the listed-path gate, as the plain name does: a
      // committed file removed from the index under a rule for its literal
      // name, with the tracked secret1.env beside it.
      const literal = (...args: string[]): string =>
        git(worktree, ['--literal-pathspecs', ...args]);
      // Not secret1.env's text, or Git pairs the two as a rename and lists
      // only secret1.env.
      await writeFile(join(worktree, 'secret[1].env'), 'bracketed\n');
      literal('add', '-f', '--', 'secret[1].env');
      literal(
        'commit',
        '-q',
        '-m',
        'bracketed',
        '--only',
        '--',
        'secret[1].env',
      );
      committed = true;
      literal('rm', '--cached', '-q', '--', 'secret[1].env');
      await writeFile(join(worktree, 'secret[1].env'), 'API_KEY=glob\n');
      expect(
        await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
      ).toMatchObject({
        error: { message: 'Ignored files are not shown remotely' },
      });
      const handler = mockHandlers.get(IPC_CHANNELS.activityFileDiff);
      if (!handler) throw new Error('activity:file-diff was not registered');
      const ignored: unknown = await Promise.resolve()
        .then(() => handler(remoteEvent, request))
        .then(
          () => undefined,
          (refused: unknown) => refused,
        );
      expect(
        JSON.parse(
          toIpcRejection(IPC_CHANNELS.activityFileDiff, ignored).message,
        ),
      ).toHaveProperty('appError.code', 'input.remote_ignored_file_refused');
    } finally {
      if (committed) git(worktree, ['reset', '-q', '--soft', head]);
      git(worktree, ['rm', '--cached', '-q', 'secret1.env']);
      await rm(join(worktree, 'secret1.env'), { force: true });
      await rm(join(worktree, 'secret[1].env'), { force: true });
      await rm(join(worktree, 'app'), { recursive: true, force: true });
      await writeFile(exclude, excluded);
    }
  });
});

// Revision 2 and a recorded base are the web core's (CAN-6093): the desktop
// dispatcher advertises no schema revision and records no base, so it refuses
// both before reading anything; the daemon serves the same handler.
it('refuses worker.git.diff.get revision 2 and an omitted base as capability_unavailable', async () => {
  const runtime = createDesktopRuntime();
  const caller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['worker.git.read'],
  } as const;
  const diff = (extra: Record<string, unknown>): Promise<unknown> =>
    runtime.query(
      'worker.git.diff.get',
      {
        scope: {
          workspaceId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
        },
        repoId: WORKSPACE_ROOT_REPO_ID,
        head: 'WORKTREE',
        ...extra,
      },
      { caller: { ...caller, grants: [...caller.grants] } },
    );
  try {
    expect(await diff({ base: 'HEAD' })).toMatchObject({ truncated: false });
    await expect(diff({ base: 'HEAD', revision: 2 })).rejects.toMatchObject({
      payload: {
        kind: 'capability_unavailable',
        details: { unsupported: ['revision'], reason: 'unserved' },
      },
    });
    await expect(diff({})).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
  } finally {
    await runtime.shutdown();
  }
});

// CAN-4729: on macOS and Linux the lists come from the bundled daemon's
// revision-3 reads over its socket, rebuilt in main exactly as from main's own
// reads. Every routed case must ask the daemon, so equality is not in-process
// twice; every unadmitted case must not.
(POSIX ? describe : describe.skip)(
  'activity:changed-files through the bundled daemon (CAN-4729)',
  () => {
    let daemon: RunningCanopyDaemon | undefined;
    let client: ElectronDaemonClient | undefined;
    let routed: ReturnType<typeof registerActivityGoldenHandlers> | undefined;
    let authority = '';
    const lifetime = createElectronDaemonCallerLifetime();
    const record = jest.fn();
    const noteFallback = jest.fn();
    let inProcess: (request: unknown) => Promise<Outcome>;
    const event = { sender: new FakeSender(1) };
    /**
     * Daemon diff and merge-base reads of one member repository, whose id the
     * diff read sends beside its scope and the merge-base read inside it.
     * CAN-9488: strengthened (R3).
     */
    const memberReads = (spy: jest.SpyInstance, repoId: string): number =>
      spy.mock.calls.filter(
        ([name, params]: unknown[]) =>
          (name === 'worker.git.diff.get' ||
            name === 'worker.git.mergeBase.get') &&
          [params, Reflect.get(Object(params), 'scope')].some(
            (holder) => Reflect.get(Object(holder), 'repoId') === repoId,
          ),
      ).length;
    const connected = (): ElectronDaemonClient => {
      if (!client) throw new Error('The daemon did not start.');
      return client;
    };
    const host: DesktopDaemonGitRouteHost = {
      hostContext: (): Promise<{ authorityId: string }> =>
        Promise.resolve({ authorityId: authority }),
      connections: () => ({
        get: (): Promise<{ client: ElectronDaemonClient }> =>
          Promise.resolve({ client: connected() }),
      }),
      reachability: { isLatched: (): boolean => false, noteFallback },
      lifetime,
      record,
    };
    // Production's route (electron-daemon-git-access.ts) over the test daemon.
    const routeFor = (): DaemonGitRoute => createDesktopDaemonGitRoute(host);
    // The production inputs on an explicit platform (win32 or unknown host null).
    const platformRoute = (platform: 'win32' | null): DaemonGitRoute =>
      createReachableDaemonGitRoute({
        inputs: {
          hostContext: host.hostContext,
          connections: host.connections,
          repositoryPath: resolveRepository,
        },
        reachability: host.reachability,
        createRoute: (inputs) =>
          createDaemonGitRoute({
            lifetime,
            platform,
            workspaceType: getWorkspaceType,
            resolveWorktreeTargetIds,
            diffScopeAdmitted,
            ...inputs,
          }),
        record,
        appVersion: undefined,
      });

    beforeAll(async () => {
      const plain = mockHandlers.get(IPC_CHANNELS.activityChangedFiles);
      if (!plain) throw new Error('activity:changed-files was not registered');
      inProcess = async (request): Promise<Outcome> => {
        try {
          return { result: await plain(localEvent, request) };
        } catch (error) {
          return { error: describeError(error, fixture.scrub) };
        }
      };
      // The daemon publishes its runtime files only under a private root.
      chmodSync(fixture.dataDir, 0o700);
      daemon = await startCanopyDaemon({
        dataRoot: fixture.dataDir,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(fixture.dir, 'secure'),
        coworkManagedDirName: '.canopy',
        // Main's own PATH, so both read with the same Git.
        environment: {
          HOME: fixture.dir,
          TMPDIR: tmpdir(),
          PATH: process.env.PATH ?? '/usr/bin:/bin',
        },
      });
      const { descriptor } = daemon;
      client = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: descriptor.endpoint.path,
          auth: {
            secret: readFileSync(descriptor.tokenRef, 'utf8'),
            dataRootHash: createHash('sha256')
              .update(fixture.dataDir)
              .digest('hex'),
          },
        },
        clientName: 'activity-changed-files',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
      });
      await client.instruction('core.client.lease.acquire', {
        clientInstanceId: 'activity-changed-files',
        interfaceKind: 'desktop',
        label: 'Changed files',
        interactive: true,
        foreground: true,
        renewalIntervalMs: 15_000,
        _meta: { idempotencyKey: 'activity-changed-files-lease' },
      });
      ({ authorityId: authority } = await deriveLocalAuthorityIdentity(
        { brandId: 'canopy', dataRoot: fixture.dataDir },
        hostLocalAuthorityObservation(),
      ));
      routed = registerActivityGoldenHandlers(routeFor());
    }, 60_000);

    afterAll(async () => {
      lifetime.disposeAll();
      await routed?.shutdown();
      await client?.close();
      await daemon?.stop('test');
    });

    // Golden 3: what the daemon would not resolve to main's checkout, and
    // what the guard keeps in process, answers as in process with no call.
    it('keeps unadmitted lists in process, with no daemon call', async () => {
      const single = {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
      };
      // `name` is a record file under the data root's `workspaces/`.
      const rewrite =
        (
          name: string,
          edit: (document: Record<string, unknown>) => unknown,
        ): (() => Promise<() => Promise<void>>) =>
        async () => {
          const path = join(fixture.dataDir, 'workspaces', name);
          const before = await readFile(path, 'utf8');
          const document: unknown = JSON.parse(before);
          if (typeof document !== 'object' || document === null)
            throw new Error(`${name} is not an object`);
          await writeFile(path, JSON.stringify(edit({ ...document })));
          return () => writeFile(path, before);
        };
      const types = new Map(
        listRegisteredWorkspaceIds().flatMap(
          (id): [string, WorkspaceType][] => {
            const type = getWorkspaceType(id);
            return type === null ? [] : [[id, type]];
          },
        ),
      );
      // CAN-9488: strengthened (R1). Each borrowed scope reads a real
      // checkout with a known change, so the in-process answer isn't empty.
      const coworkHome = async (): Promise<() => Promise<void>> => {
        const home = getCoworkWorkspaceRootDir(SINGLE_WS);
        expect(existsSync(home)).toBe(false);
        await mkdir(home, { recursive: true });
        git(home, ['init', '-q', '-b', 'main']);
        git(home, [
          ...['-c', 'user.name=Golden', '-c', 'user.email=golden@example.com'],
          ...['commit', '-q', '--allow-empty', '-m', 'home'],
        ]);
        await writeFile(join(home, 'cowork.txt'), 'cowork\n');
        registerWorkspaceTypes(new Map([...types, [SINGLE_WS, 'cowork']]));
        return async () => {
          registerWorkspaceTypes(types);
          await rm(home, { recursive: true, force: true });
        };
      };
      const reviewKey = buildCodeReviewScopeKey(
        single.projectId,
        single.worktreeId,
      );
      const reviewTarget = async (): Promise<() => Promise<void>> => {
        const registry = getCodeReviewRegistryFilePath();
        const before = await readFile(registry, 'utf8').catch(() => null);
        await registerCodeReviewTarget(reviewKey, single);
        return () =>
          before === null
            ? rm(registry, { force: true })
            : writeFile(registry, before);
      };
      // The optional fourth entry: the one member that must stay in process;
      // the fifth: a path the in-process answer must list.
      const cases: ReadonlyArray<
        readonly [
          string,
          unknown,
          () => Promise<() => Promise<void>>,
          string?,
          string?,
        ]
      > = [
        [
          'a worktree listed twice',
          single,
          rewrite(`${SINGLE_WS}/worktrees.json`, (list) => ({
            ...list,
            worktrees: [list.worktrees, list.worktrees].flat(),
          })),
        ],
        [
          'a workspace indexed twice',
          single,
          rewrite('index.json', (index) => ({
            ...index,
            workspaces: [
              index.workspaces,
              (Array.isArray(index.workspaces) ? index.workspaces : []).filter(
                (entry: unknown) =>
                  typeof entry === 'object' &&
                  entry !== null &&
                  Reflect.get(entry, 'id') === SINGLE_WS,
              ),
            ].flat(),
          })),
        ],
        [
          'a manifest the daemon refuses',
          single,
          rewrite(`${SINGLE_WS}/workspace.json`, (manifest) => ({
            ...manifest,
            authorityId: 'another-authority',
          })),
        ],
        [
          // Listed like `repos/notes`; the daemon's id rule refuses the name.
          'a member directory the daemon refuses',
          { projectId: MULTI_WS, worktreeId: diffGoldenWorktreeUuid(MULTI_WS) },
          async () => {
            const member = join(
              fixture.worktreePath(MULTI_WS),
              'repos',
              'tools_v2',
            );
            await mkdir(member);
            await writeFile(join(member, 'tool.txt'), 'tool\n');
            return () => rm(member, { recursive: true, force: true });
          },
          'tools_v2',
        ],
        ['a cowork workspace', single, coworkHome, undefined, 'cowork.txt'],
        [
          'the standalone chat',
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: SINGLE_WS },
          coworkHome,
          undefined,
          'cowork.txt',
        ],
        [
          'an app-managed scope',
          { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: reviewKey },
          reviewTarget,
          undefined,
          'uncommitted-edit.txt',
        ],
      ];
      const asked = jest.spyOn(connected(), 'query');
      try {
        for (const [label, request, setup, member, listed] of cases) {
          const restore = await setup();
          try {
            asked.mockClear();
            const expected = await inProcess(request);
            if (listed !== undefined)
              expect([label, JSON.stringify(expected)]).toEqual([
                label,
                expect.stringContaining(`"${listed}"`),
              ]);
            expect([label, await changedFiles(request, event)]).toEqual([
              label,
              expected,
            ]);
            // CAN-9488: strengthened (R3). A wholly excluded scope asks the
            // daemon nothing at all, merge-base included; an excluded member
            // gets no diff or merge-base read of its own.
            expect([
              label,
              member === undefined
                ? asked.mock.calls.length
                : memberReads(asked, member),
            ]).toEqual([label, 0]);
          } finally {
            await restore();
          }
        }
        // CAN-9905: Windows routes changed files through the daemon; an unknown
        // host (platform: null) keeps the in-process read.
        asked.mockClear();
        const windows = registerActivityGoldenHandlers(platformRoute('win32'));
        try {
          expect(await changedFiles(single, event)).toEqual(
            await inProcess(single),
          );
          expect(asked).toHaveBeenCalled();
        } finally {
          await windows.shutdown();
        }
        asked.mockClear();
        const unknownHost = registerActivityGoldenHandlers(platformRoute(null));
        try {
          expect(await changedFiles(single, event)).toEqual(
            await inProcess(single),
          );
          expect(asked).not.toHaveBeenCalled();
        } finally {
          await unknownHost.shutdown();
        }
      } finally {
        asked.mockRestore();
      }
      // Each case seeds and reads real Git checkouts; on a loaded Linux
      // runner this row ran at ~15s, the file-wide default.
    }, 60_000);

    // App and daemon both report CANOPY_VERSION, else the root version
    // (CAN-4729). A daemon stamped by the earlier root-only rule is another
    // build, as an earlier release candidate's daemon is.
    const parsedRoot: unknown = JSON.parse(
      readFileSync(join(__dirname, '../../../../../package.json'), 'utf8'),
    );
    const rootVersion =
      typeof parsedRoot === 'object' && parsedRoot !== null
        ? String(Reflect.get(parsedRoot, 'version'))
        : '';
    /** Changed files from a daemon reporting `buildVersion` that refuses revision 3. */
    const fromRefusingDaemon = async (
      buildVersion: string,
    ): Promise<{
      outcome: Outcome;
      /** The handler's own rejection, before the test's error summary. */
      thrown: unknown;
      queried: number;
      /** Each diff read's parameters, as the route sent them. */
      diffReads: unknown[];
      recorded: unknown[][];
    }> => {
      // CAN-9488: strengthened (R3). Only the diff read is refused; any other
      // read (merge-base) reaches the real test daemon, so it can't stand in
      // for the diff read's refusal.
      const query = jest.fn(
        (name: unknown, ...rest: unknown[]): Promise<unknown> =>
          name === 'worker.git.diff.get'
            ? Promise.reject(
                new CanopyOperationError({
                  kind: 'invalid_argument',
                  message: 'Refused.',
                  retry: { kind: 'never' },
                }),
              )
            : Promise.resolve<unknown>(
                Reflect.apply(connected().query.bind(connected()), undefined, [
                  name,
                  ...rest,
                ]),
              ),
      );
      const attached = registerActivityGoldenHandlers(
        createDesktopDaemonGitRoute({
          ...host,
          connections: () => ({
            get: (): Promise<{ client: DaemonGitQueryClient }> =>
              Promise.resolve({
                client: {
                  signal: new AbortController().signal,
                  identity: {
                    runtimeId: 'runtime',
                    daemonEpoch: `epoch-${buildVersion}`,
                    buildVersion,
                  },
                  query,
                },
              }),
          }),
        }),
      );
      record.mockClear();
      try {
        const handler = mockHandlers.get(IPC_CHANNELS.activityChangedFiles);
        if (!handler)
          throw new Error('activity:changed-files was not registered');
        let thrown: unknown;
        const outcome = await Promise.resolve()
          .then(() =>
            handler(event, {
              projectId: SINGLE_WS,
              worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
            }),
          )
          .then(
            (result: unknown): Outcome => ({ result }),
            (error: unknown): Outcome => {
              thrown = error;
              return { error: describeError(error, fixture.scrub) };
            },
          );
        return {
          outcome,
          thrown,
          queried: query.mock.calls.length,
          diffReads: query.mock.calls.flatMap(([name, params]) =>
            name === 'worker.git.diff.get' ? [params] : [],
          ),
          recorded: Array.from(record.mock.calls, (call: unknown[]) => [
            ...call,
          ]),
        };
      } finally {
        await attached.shutdown();
      }
    };

    it("keeps this build's daemon refusing the revision typed", async () => {
      const { outcome, thrown, queried, diffReads, recorded } =
        await fromRefusingDaemon(
          getDesktopInstrumentationConfig().appVersion ?? '',
        );
      expect(outcome).toHaveProperty('error');
      // CAN-9488: strengthened (R2, R3). The revision-3 diff read reached the
      // daemon; a merge-base read alone does not count.
      expect(diffReads).toContainEqual(
        expect.objectContaining({
          base: 'HEAD',
          head: 'WORKTREE',
          revision: 3,
        }),
      );
      // CAN-9488: strengthened (R1). The daemon's typed refusal reaches the
      // caller as is, not as a generic error.
      expect(thrown).toMatchObject({
        payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
      });
      expect(queried).toBeGreaterThan(0);
      expect(recorded).toContainEqual(['refused']);
      expect(recorded).not.toContainEqual(['version_skew']);
    });

    it("lists in process when an earlier build's daemon refuses the revision", async () => {
      expect(rootVersion).not.toBe(
        getDesktopInstrumentationConfig().appVersion,
      );
      const request = {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
      };
      const expected = await inProcess(request);
      const { outcome, queried, diffReads, recorded } =
        await fromRefusingDaemon(rootVersion);
      expect(outcome).toEqual(expected);
      expect(queried).toBeGreaterThan(0);
      // CAN-9488: strengthened (R2, R3). The fallback follows the revision-3
      // diff read's own refusal, not a merge-base read's.
      expect(diffReads).toContainEqual(
        expect.objectContaining({
          base: 'HEAD',
          head: 'WORKTREE',
          revision: 3,
        }),
      );
      expect(recorded).toContainEqual(['version_skew']);
    });
  },
);

(POSIX ? describe : describe.skip)(
  'activity:file-diff, activity:turn-file-diff, and activity:read-workflow-run through the bundled daemon (CAN-9912)',
  () => {
    it('routes activity:file-diff, activity:turn-file-diff, and activity:read-workflow-run to core-daemon with parity and preserves secretSafeView (CAN-9912)', async () => {
      const ownerSecret = Buffer.alloc(32, 0x42);
      const claudeDir = join(fixture.dir, 'claude-workflow-root');
      const runId = 'wf_golden_1';
      const sessionDir = join(claudeDir, 'projects', 'p', 's');
      const transcriptDir = join(sessionDir, 'subagents', 'workflows', runId);
      await mkdir(join(sessionDir, 'workflows'), { recursive: true });
      await mkdir(transcriptDir, { recursive: true });
      await writeFile(
        join(sessionDir, 'workflows', `${runId}.json`),
        JSON.stringify({
          runId,
          status: 'completed',
          workflowName: 'Golden Check',
          phases: [{ title: 'Verify' }],
          workflowProgress: [],
        }),
        'utf8',
      );

      const previousClaudeDir = process.env['CLAUDE_CONFIG_DIR'];
      process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
      chmodSync(fixture.dataDir, 0o700);
      const { authorityId: localAuthority } =
        await deriveLocalAuthorityIdentity(
          { brandId: 'canopy', dataRoot: fixture.dataDir },
          hostLocalAuthorityObservation(),
        );

      const activityDaemon = await startCanopyDaemon({
        dataRoot: fixture.dataDir,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(fixture.dir, 'secure-activity'),
        coworkManagedDirName: '.canopy',
        environment: {
          HOME: fixture.dir,
          TMPDIR: tmpdir(),
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          CLAUDE_CONFIG_DIR: claudeDir,
        },
        ownerSecret,
      });
      const dataRootHash = createHash('sha256')
        .update(fixture.dataDir)
        .digest('hex');
      const { createCanopyDesktopPeerProof } =
        await import('@canopy/core-transport');
      const provenClient = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: activityDaemon.descriptor.endpoint.path,
          auth: {
            secret: readFileSync(activityDaemon.descriptor.tokenRef, 'utf8'),
            dataRootHash,
          },
        },
        clientName: 'activity-panel-golden',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
        desktopPeerProof: (connectionId: string): string =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
      });
      await provenClient.instruction('core.client.lease.acquire', {
        clientInstanceId: 'electron-main:worktree-activity',
        interfaceKind: 'desktop',
        label: 'Activity panel golden',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 15_000,
        _meta: { idempotencyKey: 'activity-panel-golden-lease' },
      });

      const worktree = fixture.worktreePath(SINGLE_WS);
      const startTree = git(worktree, ['rev-parse', 'HEAD~1^{tree}']);
      const endTree = git(worktree, ['rev-parse', 'HEAD^{tree}']);
      const trackedFile = git(worktree, [
        'diff',
        '--name-only',
        startTree,
        endTree,
      ])
        .split('\n')
        .find((line) => line.trim().length > 0);
      if (!trackedFile)
        throw new Error('Expected a changed file between HEAD~1 and HEAD');

      // Compute reference in-process answers BEFORE spying so we prove exact
      // daemon-vs-in-process parity AND prove zero in-process fallback ran.
      const expectedCommitted = await mainGit.getFileDiffCommitted(
        worktree,
        trackedFile,
      );
      const expectedUncommitted = await mainGit.getFileDiffUncommitted(
        worktree,
        trackedFile,
      );
      const expectedCombined = await mainGit.getFileDiffCombined(
        worktree,
        trackedFile,
      );
      const expectedTurn = await mainGit.getFileDiffBetweenTrees(
        worktree,
        trackedFile,
        startTree,
        endTree,
      );

      const inProcessCommittedSpy = jest.spyOn(mainGit, 'getFileDiffCommitted');
      const inProcessUncommittedSpy = jest.spyOn(
        mainGit,
        'getFileDiffUncommitted',
      );
      const inProcessCombinedSpy = jest.spyOn(mainGit, 'getFileDiffCombined');
      const inProcessTurnSpy = jest.spyOn(mainGit, 'getFileDiffBetweenTrees');
      const inProcessWorkflowSpy = jest.spyOn(
        workflowRunReader,
        'readWorkflowArtifactFile',
      );
      const querySpy = jest.spyOn(provenClient, 'query');
      const secretSpy = jest.spyOn(viewRedaction, 'secretSafeView');
      resetDaemonWorktreeActivitySessionForTests();
      const spies = [
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId: localAuthority,
            canonicalDataRoot: fixture.dataDir,
          }),
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({
            get: () => Promise.resolve({ client: provenClient }),
          } as unknown as ReturnType<
            typeof electronDaemonAccess.getElectronDaemonConnections
          >),
        jest
          .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
          .mockReturnValue({
            isLatched: () => false,
            setConsumerEnabled: jest.fn(),
            noteFallback: jest.fn(),
          } as unknown as ReturnType<
            typeof electronDaemonHealth.getElectronDaemonHealth
          >),
      ];

      try {
        const committedOutcome = await ipc(IPC_CHANNELS.activityFileDiff, {
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          filePath: trackedFile,
          source: 'committed',
        });
        expect(committedOutcome).toEqual({
          result: {
            ...expectedCommitted,
            filePath: trackedFile,
            source: 'committed',
          },
        });
        expect(querySpy).toHaveBeenCalledWith(
          'core.worktree.activityFileDiff.get',
          expect.objectContaining({
            workspaceId: SINGLE_WS,
            worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
            filePath: trackedFile,
            source: 'committed',
          }),
        );
        expect(secretSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            paths: [join(worktree, trackedFile)],
          }),
        );

        const uncommittedOutcome = await ipc(IPC_CHANNELS.activityFileDiff, {
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          filePath: trackedFile,
          source: 'uncommitted',
        });
        expect(uncommittedOutcome).toEqual({
          result: {
            ...expectedUncommitted,
            filePath: trackedFile,
            source: 'uncommitted',
          },
        });

        const combinedOutcome = await ipc(IPC_CHANNELS.activityFileDiff, {
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          filePath: trackedFile,
          source: 'combined',
        });
        expect(combinedOutcome).toEqual({
          result: {
            ...expectedCombined,
            filePath: trackedFile,
            source: 'combined',
          },
        });

        // Single-repo workspace with a bogus repoId strips repoId before
        // calling the daemon so daemon and secretSafeView inspect the exact
        // same checkout path.
        querySpy.mockClear();
        secretSpy.mockClear();
        const singleRepoWithRepoId = await ipc(IPC_CHANNELS.activityFileDiff, {
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          repoId: 'unregistered-child',
          filePath: trackedFile,
          source: 'uncommitted',
        });
        expect(singleRepoWithRepoId).toEqual({
          result: {
            ...expectedUncommitted,
            filePath: trackedFile,
            source: 'uncommitted',
          },
        });
        const singleRepoCallArgs = querySpy.mock.calls[0]?.[1];
        expect(singleRepoCallArgs).not.toHaveProperty('repoId');
        expect(secretSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            paths: [join(worktree, trackedFile)],
          }),
        );

        const turnOutcome = await ipc(IPC_CHANNELS.activityTurnFileDiff, {
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          filePath: trackedFile,
          startTree,
          endTree,
        });
        expect(turnOutcome).toEqual({
          result: {
            ...expectedTurn,
            filePath: trackedFile,
          },
        });
        expect(querySpy).toHaveBeenCalledWith(
          'core.worktree.activityTurnFileDiff.get',
          expect.objectContaining({
            workspaceId: SINGLE_WS,
            worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
            filePath: trackedFile,
            startTree,
            endTree,
          }),
        );

        const wfOutcome = await ipc(IPC_CHANNELS.activityReadWorkflowRun, {
          transcriptDir,
          runId,
        });
        expect(wfOutcome).toMatchObject({
          result: {
            runId,
            status: 'completed',
            workflowName: 'Golden Check',
          },
        });
        expect(querySpy).toHaveBeenCalledWith(
          'core.worktree.activityWorkflowRun.read',
          { transcriptDir, runId },
        );

        // Prove zero in-process fallback occurred on any of the routed IPC calls.
        expect(inProcessCommittedSpy).not.toHaveBeenCalled();
        expect(inProcessUncommittedSpy).not.toHaveBeenCalled();
        expect(inProcessCombinedSpy).not.toHaveBeenCalled();
        expect(inProcessTurnSpy).not.toHaveBeenCalled();
        expect(inProcessWorkflowSpy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
        inProcessCommittedSpy.mockRestore();
        inProcessUncommittedSpy.mockRestore();
        inProcessCombinedSpy.mockRestore();
        inProcessTurnSpy.mockRestore();
        inProcessWorkflowSpy.mockRestore();
        querySpy.mockRestore();
        secretSpy.mockRestore();
        resetDaemonWorktreeActivitySessionForTests();
        if (previousClaudeDir === undefined) {
          delete process.env['CLAUDE_CONFIG_DIR'];
        } else {
          process.env['CLAUDE_CONFIG_DIR'] = previousClaudeDir;
        }
        await provenClient.close();
        await activityDaemon.stop('test');
      }
    }, 60_000);

    it('routes activity:read-workflow-agent-transcript to core-daemon with parity, confines the file, and reads nothing in process (CAN-9912)', async () => {
      const ownerSecret = Buffer.alloc(32, 0x43);
      const claudeDir = join(fixture.dir, 'claude-transcript-root');
      const runId = 'wf_transcript_1';
      const transcriptDir = join(
        claudeDir,
        'projects',
        'p',
        's',
        'subagents',
        'workflows',
        runId,
      );
      await mkdir(transcriptDir, { recursive: true });
      const transcriptLines = [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-13T10:00:00.000Z',
          message: { content: [{ type: 'text', text: '  Review the diff  ' }] },
        }),
        '',
        JSON.stringify({ type: 'assistant', message: { content: 'ok "q"' } }),
        JSON.stringify({ type: 'assistant', message: { content: 'done' } }),
      ];
      await writeFile(
        join(transcriptDir, 'agent-a1.jsonl'),
        `${transcriptLines.join('\r\n')}\n`,
        'utf8',
      );
      // A transcript reached through a link is refused, never followed.
      const outside = join(fixture.dir, 'outside-transcript.jsonl');
      await writeFile(outside, `${transcriptLines[0]}\n`, 'utf8');
      await symlink(outside, join(transcriptDir, 'agent-linked.jsonl'));
      // A FIFO at the name is no transcript, and is never waited on.
      execFileSync('mkfifo', [join(transcriptDir, 'agent-pipe.jsonl')]);
      // A workflows folder that is not a run's own still reads for this
      // computer, as main's path policy allowed.
      const notRun = join(transcriptDir, '..');
      await writeFile(
        join(notRun, 'agent-a1.jsonl'),
        `${transcriptLines[0]}\n`,
        'utf8',
      );
      // Boundaries: a transcript over the 4 MiB tail whose cut falls inside
      // a line and whose prompt lies only in the 64 KiB prefix, and the
      // 20,000-line cap at and one past the limit.
      const TAIL_BYTES = 4 * 1024 * 1024;
      const LINES_MAX = 20_000;
      const promptLine = JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'text', text: 'Summarize the tail' }] },
      });
      const padLine = (i: number): string =>
        JSON.stringify({
          type: 'assistant',
          n: String(i).padStart(6, '0'),
          pad: 'x'.repeat(1_000),
        });
      const padLines = Array.from({ length: 4_300 }, (_, i) => padLine(i));
      const bigText = `${[promptLine, ...padLines].join('\n')}\n`;
      await writeFile(join(transcriptDir, 'agent-big.jsonl'), bigText, 'utf8');
      const padLineBytes = Buffer.byteLength(padLine(0)) + 1;
      const promptBytes = Buffer.byteLength(promptLine) + 1;
      const cut = Buffer.byteLength(bigText) - TAIL_BYTES;
      // The cut is past the prompt prefix and inside a pad line.
      expect(cut).toBeGreaterThan(64 * 1024);
      expect((cut - promptBytes) % padLineBytes).not.toBe(0);
      const firstWholePad = Math.floor((cut - promptBytes) / padLineBytes) + 1;
      const shortLines = Array.from({ length: LINES_MAX }, (_, i) =>
        JSON.stringify({ type: 'assistant', n: i }),
      );
      await writeFile(
        join(transcriptDir, 'agent-many.jsonl'),
        `${[promptLine, ...shortLines].join('\n')}\n`,
        'utf8',
      );
      await writeFile(
        join(transcriptDir, 'agent-exact.jsonl'),
        `${[promptLine, ...shortLines.slice(1)].join('\n')}\n`,
        'utf8',
      );

      const previousClaudeDir = process.env['CLAUDE_CONFIG_DIR'];
      process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
      // Main's own answer, read before the spy, is the parity reference.
      const expected = await workflowRunReader.readWorkflowAgentTranscript(
        join(transcriptDir, 'agent-a1.jsonl'),
      );
      expect(expected).toEqual({
        lines: [transcriptLines[0], transcriptLines[2], transcriptLines[3]],
        truncated: false,
        initialPrompt: 'Review the diff',
      });
      const expectedBig = await workflowRunReader.readWorkflowAgentTranscript(
        join(transcriptDir, 'agent-big.jsonl'),
      );
      // The partial first line after the cut is dropped; the prompt comes
      // from the separate prefix read.
      expect(expectedBig).toEqual({
        lines: padLines.slice(firstWholePad),
        truncated: true,
        initialPrompt: 'Summarize the tail',
      });
      const expectedMany = await workflowRunReader.readWorkflowAgentTranscript(
        join(transcriptDir, 'agent-many.jsonl'),
      );
      expect(expectedMany).toEqual({
        lines: shortLines,
        truncated: true,
        initialPrompt: 'Summarize the tail',
      });
      const expectedExact = await workflowRunReader.readWorkflowAgentTranscript(
        join(transcriptDir, 'agent-exact.jsonl'),
      );
      expect(expectedExact).toEqual({
        lines: [promptLine, ...shortLines.slice(1)],
        truncated: false,
        initialPrompt: 'Summarize the tail',
      });

      chmodSync(fixture.dataDir, 0o700);
      const { authorityId: localAuthority } =
        await deriveLocalAuthorityIdentity(
          { brandId: 'canopy', dataRoot: fixture.dataDir },
          hostLocalAuthorityObservation(),
        );
      const transcriptDaemon = await startCanopyDaemon({
        dataRoot: fixture.dataDir,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(fixture.dir, 'secure-transcript'),
        coworkManagedDirName: '.canopy',
        environment: {
          HOME: fixture.dir,
          TMPDIR: tmpdir(),
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          CLAUDE_CONFIG_DIR: claudeDir,
        },
        ownerSecret,
      });
      const dataRootHash = createHash('sha256')
        .update(fixture.dataDir)
        .digest('hex');
      const { createCanopyDesktopPeerProof } =
        await import('@canopy/core-transport');
      const provenClient = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: transcriptDaemon.descriptor.endpoint.path,
          auth: {
            secret: readFileSync(transcriptDaemon.descriptor.tokenRef, 'utf8'),
            dataRootHash,
          },
        },
        clientName: 'activity-transcript-golden',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
        desktopPeerProof: (connectionId: string): string =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
      });
      await provenClient.instruction('core.client.lease.acquire', {
        clientInstanceId: 'electron-main:worktree-activity',
        interfaceKind: 'desktop',
        label: 'Activity transcript golden',
        interactive: false,
        foreground: false,
        renewalIntervalMs: 15_000,
        _meta: { idempotencyKey: 'activity-transcript-golden-lease' },
      });
      expect(
        provenClient.manifest.has(
          'operations',
          'core.worktree.activityWorkflowAgentTranscript.read',
        ),
      ).toBe(true);

      const inProcessSpy = jest.spyOn(
        workflowRunReader,
        'readWorkflowAgentTranscript',
      );
      const querySpy = jest.spyOn(provenClient, 'query');
      resetDaemonWorktreeActivitySessionForTests();
      const spies = [
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId: localAuthority,
            canonicalDataRoot: fixture.dataDir,
          }),
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue({
            get: () => Promise.resolve({ client: provenClient }),
          } as unknown as ReturnType<
            typeof electronDaemonAccess.getElectronDaemonConnections
          >),
        jest
          .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
          .mockReturnValue({
            isLatched: () => false,
            setConsumerEnabled: jest.fn(),
            noteFallback: jest.fn(),
          } as unknown as ReturnType<
            typeof electronDaemonHealth.getElectronDaemonHealth
          >),
      ];
      const read = (agentId: string): Promise<Outcome> =>
        ipc(IPC_CHANNELS.activityReadWorkflowAgentTranscript, {
          transcriptDir,
          agentId,
        });

      try {
        expect(await read('a1')).toEqual({ result: expected });
        expect(querySpy).toHaveBeenCalledWith(
          'core.worktree.activityWorkflowAgentTranscript.read',
          { transcriptDir, agentId: 'a1' },
        );
        // Tail cut inside a line, prefix-only prompt, and the line cap.
        expect(await read('big')).toEqual({ result: expectedBig });
        expect(await read('many')).toEqual({ result: expectedMany });
        expect(await read('exact')).toEqual({ result: expectedExact });

        // A missing transcript is no lines, as main's reader answered.
        expect(await read('missing')).toEqual({
          result: { lines: [], truncated: false },
        });
        expect(await read('pipe')).toEqual({
          result: { lines: [], truncated: false },
        });
        expect(
          await ipc(IPC_CHANNELS.activityReadWorkflowAgentTranscript, {
            transcriptDir: notRun,
            agentId: 'a1',
          }),
        ).toEqual({
          result: {
            lines: [transcriptLines[0]],
            truncated: false,
            initialPrompt: 'Review the diff',
          },
        });

        // A linked transcript is refused by the daemon's confined open.
        const linked = await read('linked');
        expect(linked).toHaveProperty('error');
        expect(JSON.stringify(linked)).not.toContain('Review the diff');

        // An unsafe agent id never reaches the daemon.
        querySpy.mockClear();
        expect(await read('../escape')).toEqual({ result: { lines: [] } });
        expect(querySpy).not.toHaveBeenCalled();

        expect(inProcessSpy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
        inProcessSpy.mockRestore();
        querySpy.mockRestore();
        resetDaemonWorktreeActivitySessionForTests();
        if (previousClaudeDir === undefined) {
          delete process.env['CLAUDE_CONFIG_DIR'];
        } else {
          process.env['CLAUDE_CONFIG_DIR'] = previousClaudeDir;
        }
        await provenClient.close();
        await transcriptDaemon.stop('test');
      }
    }, 60_000);
  },
);

describe('workflow-run-cache local transient recovery (CAN-9912)', () => {
  it('recovers a completed local workflow run after a transient initial daemon read failure and bounds persistent failures', async () => {
    const previousWindow = Object.getOwnPropertyDescriptor(
      globalThis,
      'window',
    );
    const readWorkflowRun = jest.fn<
      Promise<{
        runId: string;
        status: string;
        workflowName: string;
        phases: never[];
        agents: never[];
      } | null>,
      [{ transcriptDir: string; runId: string }]
    >();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        api: {
          activity: {
            readWorkflowRun,
          },
        },
        setTimeout,
        clearTimeout,
      },
    });

    const { useActivityStore } =
      await import('../../renderer/src/stores/activityStore');
    const {
      WORKFLOW_RUN_POLL_INTERVAL_MS,
      acquireWorkflowRun,
      getWorkflowRunEntry,
      resetWorkflowRunCacheForTests,
    } =
      await import('../../renderer/src/components/subagents/workflow-run-cache');

    jest.useFakeTimers();
    resetWorkflowRunCacheForTests();
    useActivityStore.setState({ bgProcesses: {} });

    const completedSnapshot = {
      runId: 'wf_transient_recover',
      status: 'completed',
      workflowName: 'Recovered Local Run',
      phases: [],
      agents: [],
    };
    const target = {
      runId: 'wf_transient_recover',
      transcriptDir: '/tmp/wf-transient-recover',
    };
    const permanentTarget = {
      runId: 'wf_permanent_fail',
      transcriptDir: '/tmp/wf-permanent-fail',
    };

    let transientAttempts = 0;
    let permanentAttempts = 0;
    readWorkflowRun.mockImplementation(({ runId }) => {
      if (runId === target.runId) {
        transientAttempts += 1;
        if (transientAttempts === 1) {
          return Promise.reject(
            new Error('core.worktree.activityWorkflowRun.daemonUnavailable'),
          );
        }
        return Promise.resolve(completedSnapshot);
      }
      permanentAttempts += 1;
      return Promise.reject(new Error('persistent workflow limit error'));
    });

    let releaseRecovered: (() => void) | undefined;
    let releasePermanent: (() => void) | undefined;
    try {
      releaseRecovered = acquireWorkflowRun(target);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();

      // Initial failure with no live process marks the run interrupted.
      expect(transientAttempts).toBe(1);
      expect(getWorkflowRunEntry(target)).toEqual({
        loaded: true,
        state: null,
        failed: true,
        status: 'interrupted',
      });

      // After the bounded retry delay, a successful read recovers the completed run.
      await jest.advanceTimersByTimeAsync(WORKFLOW_RUN_POLL_INTERVAL_MS);
      expect(transientAttempts).toBe(2);
      expect(getWorkflowRunEntry(target)).toEqual({
        loaded: true,
        state: completedSnapshot,
        failed: false,
        status: 'completed',
      });

      // No further polls once recovered as completed.
      await jest.advanceTimersByTimeAsync(WORKFLOW_RUN_POLL_INTERVAL_MS * 10);
      expect(transientAttempts).toBe(2);

      // Persistent failures retry a bounded number of times (3 retries = 4 total)
      // and then stop rather than polling forever.
      releasePermanent = acquireWorkflowRun(permanentTarget);
      await jest.advanceTimersByTimeAsync(WORKFLOW_RUN_POLL_INTERVAL_MS * 30);
      expect(permanentAttempts).toBe(4);
      expect(getWorkflowRunEntry(permanentTarget)).toEqual({
        loaded: true,
        state: null,
        failed: true,
        status: 'interrupted',
      });
    } finally {
      releaseRecovered?.();
      releasePermanent?.();
      resetWorkflowRunCacheForTests();
      jest.useRealTimers();
      if (previousWindow) {
        Object.defineProperty(globalThis, 'window', previousWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });
});
