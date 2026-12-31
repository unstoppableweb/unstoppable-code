import type { useActivityStore as ActivityStoreHook } from '../../renderer/src/stores/activityStore';
import type { useProjectsStore as ProjectsStoreHook } from '../../renderer/src/stores/projectsStore';
import type { ipcTranscriptReadClient as IpcTranscriptReads } from '../../renderer/src/client/ipc-transcript-read-client';
import type * as BackgroundOutputSeam from '../../renderer/src/stores/chat/paired-computer/background-output-seam';
import type { createPairedComputerChatBackendCore as CreatePairedBackendCore } from '../../renderer/src/stores/chat/paired-computer/paired-computer-chat-backend';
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
import { isAbsolute, join, relative, resolve } from 'node:path';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { qualifyId } from '@canopy/protocol/authority-qualified-id';
import type { BackgroundProcess } from '@canopy/desktop-shared/types/activity-panel';
import type * as LiveTasksModule from '../../renderer/src/stores/liveBackgroundTaskStore';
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
import * as copySourcesRoute from '../canopy-runtime/daemon-chat-copy-sources-route';
import * as desktopRuntimeAccess from '../canopy-runtime/desktop-runtime-access';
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
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { toAppError } from '@canopy/protocol/app-errors';
import { connectCanopyClient } from '@canopy/core-client/node';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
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
import { registerDaemonPathPreviewWaitSuite } from '../canopy-runtime/__tests__/daemon-path-preview-wait-suite';
import { registerFileTreeWatchDaemonOwnerSuite } from '../canopy-runtime/__tests__/file-tree-watch-daemon-owner-suite';
import { registerCheckoutReadsSuite } from '../lib/__tests__/checkout-reads-suite';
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

jest.setTimeout(15_000);

type Reader = (
  request: ActivityChangedFilesRequest,
) => Promise<ActivityChangedFilesResponse>;
type ActivityStore = typeof ActivityStoreHook;
type ProjectsStore = typeof ProjectsStoreHook;
const isChangedFiles = (
  answer: unknown,
): answer is ActivityChangedFilesResponse =>
  typeof answer === 'object' &&
  answer !== null &&
  'uncommitted' in answer &&
  'committed' in answer;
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

let mockBeforeRealpath: ((path: unknown) => void) | undefined;
let mockBeforeOpen: (() => Promise<void>) | undefined;
let mockAfterFirstRead: (() => void) | undefined;
let mockAfterStat: (() => void) | undefined;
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
const WORKTREE = diffGoldenWorktreeUuid(SINGLE_WS);
const key = `${SINGLE_WS}/${WORKTREE}`;
beforeAll(() => {
  fixture = createDiffGoldenFixture('can6090-reconciliation-');
  process.env.CANOPY_DATA_DIR = fixture.dataDir;
  registration = registerActivityGoldenHandlers();
});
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

function installHost(read: Reader, activity: object = {}): void {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      api: {
        activity: { getChangedFiles: read, ...activity },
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

const localEvent = { sender: { id: 1 } };
const remoteEvent = { sender: { id: 9_001 }, remoteDeviceId: 'device-01' };
const oneWindowEvent = { sender: { id: 9_002 }, remoteDeviceId: 'device-01' };

async function call(
  channel: string,
  request: unknown,
  event: unknown = localEvent,
): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} was not registered`);
  return handler(event, request);
}
const answerWith = (spy: jest.SpyInstance, value: unknown): jest.SpyInstance =>
  spy.mockReturnValue(value);
const refusal = (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => 'answered',
    (error: unknown) => error,
  );

function routeActivityTo(client: unknown, authorityId: string): () => void {
  resetDaemonWorktreeActivitySessionForTests();
  const spies = [
    jest
      .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
      .mockResolvedValue({ authorityId, canonicalDataRoot: fixture.dataDir }),
    answerWith(
      jest.spyOn(electronDaemonAccess, 'getElectronDaemonConnections'),
      { get: () => Promise.resolve({ client }) },
    ),
    answerWith(jest.spyOn(electronDaemonHealth, 'getElectronDaemonHealth'), {
      isLatched: () => false,
      setConsumerEnabled: jest.fn(),
      noteFallback: jest.fn(),
    }),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
    resetDaemonWorktreeActivitySessionForTests();
  };
}
const routeToUnservingDaemon = (): (() => void) =>
  routeActivityTo(
    {
      signal: new AbortController().signal,
      manifest: { has: () => false },
      query: jest.fn(),
    },
    'authority-unserved',
  );

function pairedWindowOf(of: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): {
  open: boolean;
  closeDuringRead: boolean;
} {
  const chat = { open: true, closeDuringRead: false };
  const scope = { workspaceId: of.projectId, worktreeId: of.worktreeId };
  jest
    .spyOn(bridgeWindow, 'remoteBridgeIsOneWindow')
    .mockImplementation((sender) => sender.id === oneWindowEvent.sender.id);
  const query: jest.Mock = jest.fn((operation: string, params: unknown) => {
    expect([operation, params]).toEqual([
      'core.chat.snapshot.get',
      { scope, chatId: of.chatId },
    ]);
    const items = chat.open ? [{ chatId: of.chatId }] : [];
    if (chat.closeDuringRead) chat.open = false;
    return Promise.resolve({ ...scope, tabs: { items }, archives: [] });
  });
  jest.spyOn(desktopRuntimeAccess, 'getDesktopCanopyRuntime').mockReturnValue({
    ...createDesktopRuntime({ shutdownTimeoutMs: 1_000 }),
    query,
  });
  return chat;
}

describe('the changed-files list as a checkout changes', () => {
  const none: ActivityChangedFilesResponse = { uncommitted: [], committed: [] };
  const refresh = (
    kind: 'automatic' | 'explicit',
  ): ReturnType<typeof requestChangedFilesRefresh> =>
    requestChangedFilesRefresh(SINGLE_WS, WORKTREE, { kind });
  const edit = (name: string): void =>
    writeFileSync(join(fixture.worktreePath(SINGLE_WS), name), 'edited\n');
  const lists = (
    files: ActivityChangedFilesResponse | undefined,
    name: string,
  ): boolean => files?.uncommitted.some((file) => file.path === name) ?? false;

  async function whileAnOlderReadIsHeld(
    body: (held: {
      store: ActivityStore;
      listed: () => ActivityChangedFilesResponse | undefined;
      finish: () => ReturnType<typeof requestChangedFilesRefresh>;
    }) => Promise<void>,
    failSecond = false,
  ): Promise<void> {
    const sampled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    const store = await installReader(async (request) => {
      reads += 1;
      const index = reads;
      if (failSecond && index === 2) throw new Error('Checkout unavailable');
      const files = await call(IPC_CHANNELS.activityChangedFiles, request);
      if (!isChangedFiles(files)) throw new Error('No changed files');
      if (index === 1) {
        sampled.resolve();
        await release.promise;
      }
      return files;
    });
    const older = refresh('automatic');
    const finish = async (): ReturnType<typeof requestChangedFilesRefresh> => {
      release.resolve();
      const files = await older;
      await delay(0);
      return files;
    };
    try {
      await sampled.promise;
      await body({
        store,
        listed: () => store.getState().changedFiles[key],
        finish,
      });
    } finally {
      await finish();
    }
  }

  it('shows an edit at once on refresh, and an older read never hides it again', () =>
    whileAnOlderReadIsHeld(async ({ listed, finish }) => {
      edit('fresh.txt');
      expect(lists(await refresh('explicit'), 'fresh.txt')).toBe(true);
      expect(lists(listed(), 'fresh.txt')).toBe(true);
      await finish();
      expect(lists(listed(), 'fresh.txt')).toBe(true);
    }));

  it('reads again for an automatic refresh asked for while a read runs', () =>
    whileAnOlderReadIsHeld(async ({ finish }) => {
      edit('outside.txt');
      const next = refresh('automatic');
      await finish();
      expect(lists(await next, 'outside.txt')).toBe(true);
    }));

  it.each([
    [
      'was removed and made again',
      (store: ActivityStore): void => {
        store.getState().cleanupWorktree(SINGLE_WS, WORKTREE);
        store.setState({ changedFiles: { [key]: none } });
      },
    ],
    [
      'was replaced in the workspace list',
      (_store: ActivityStore, projects: ProjectsStore): void =>
        projects.setState((state) => ({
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
        })),
    ],
  ])('never fills a worktree that %s from an older read', (_label, replace) =>
    whileAnOlderReadIsHeld(async ({ store, listed, finish }) => {
      replace(store, (await loadStores()).useProjectsStore);
      await finish();
      expect(listed()).toEqual(none);
    }),
  );

  it('reports a failed refresh, keeps the older read out, and lists the files on a retry', () =>
    whileAnOlderReadIsHeld(async ({ listed, finish }) => {
      await expect(refresh('explicit')).rejects.toThrow('Checkout unavailable');
      await finish();
      expect(listed()).toEqual(none);
      expect((await refresh('explicit'))?.uncommitted.length).toBeGreaterThan(
        0,
      );
    }, true));
});

describe("a chat's workflow run, read by a paired computer", () => {
  const CHAT = { projectId: 'proj-wf', worktreeId: 'wt-wf', chatId: 'chat-wf' };
  const asRemoteDevice: unknown = expect.objectContaining({
    principalId: 'remote-device:device-01',
  });
  let root: string;
  let chats: Map<string, unknown[]>;
  let callers: unknown[];
  const CREATED = '2026-12-11T00:00:00.000Z';
  let copySources: jest.SpiedFunction<
    typeof copySourcesRoute.readChatCopySourcesOnDaemon
  >;
  let previousClaudeRoot: string | undefined;

  const statesOf = (dir: string): string =>
    join(dir, '..', '..', '..', 'workflows');
  const state = (runId: string, workflowName: string): string =>
    JSON.stringify({ runId, status: 'completed', workflowName });
  const journal = `${JSON.stringify({ type: 'started', agentId: 'agent-1', label: 'Check' })}\n`;
  const agentLines = [
    JSON.stringify({ type: 'user', message: { content: 'Check the build' } }),
    JSON.stringify({ type: 'assistant', message: { content: 'Done' } }),
  ];
  function seedRun(runId: string, workflowName?: string): string {
    const session = join(root, 'projects', 'demo', `session-${runId}`);
    const dir = join(session, 'subagents', 'workflows', runId);
    mkdirSync(dir, { recursive: true });
    mkdirSync(statesOf(dir), { recursive: true });
    writeFileSync(join(dir, 'agent-a1.jsonl'), `${agentLines.join('\n')}\n`);
    if (workflowName !== undefined)
      writeFileSync(
        join(statesOf(dir), `${runId}.json`),
        state(runId, workflowName),
      );
    return dir;
  }
  const receipt = (
    runId: string,
    dir: string,
    toolName = 'Workflow',
  ): object[] => [
    { type: 'tool_use', toolUseId: `tu-${runId}`, toolName, input: '{}' },
    {
      type: 'tool_result',
      toolUseId: `tu-${runId}`,
      toolName: '',
      isError: false,
      output: `Workflow launched in background.\nRun ID: ${runId}\nTranscript dir: ${dir}\nSummary: Audit`,
    },
  ];
  const row = (id: string, blocks: unknown[], extra = {}): object => ({
    id,
    role: 'assistant',
    timestamp: 1,
    blocks,
    ...extra,
  });
  const chatWith = (chatId: string, ...blocks: object[]): unknown =>
    chats.set(chatId, [row(`m-${chatId}`, blocks)]);
  const readRun = (
    runId: string,
    {
      chatId = CHAT.chatId,
      event = remoteEvent,
    }: { chatId?: string; event?: unknown } = {},
  ): Promise<unknown> =>
    call(
      IPC_CHANNELS.activityReadChatWorkflowRun,
      { ...CHAT, chatId, runId },
      event,
    );
  const readAgent = (
    runId: string,
    agentId = 'a1',
    {
      chatId = CHAT.chatId,
      event = remoteEvent,
    }: { chatId?: string; event?: unknown } = {},
  ): Promise<unknown> =>
    call(
      IPC_CHANNELS.activityReadChatWorkflowAgentTranscript,
      { ...CHAT, chatId, runId, agentId },
      event,
    );
  const readAgentByPath = (
    transcriptDir: string,
    agentId: string,
    event: unknown,
  ): Promise<unknown> =>
    call(
      IPC_CHANNELS.activityReadWorkflowAgentTranscript,
      { transcriptDir, agentId },
      event,
    );

  beforeEach(() => {
    previousClaudeRoot = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = fixture.dir;
    root = mkdtempSync(join(fixture.dir, 'claude-'));
    copySources = jest
      .spyOn(copySourcesRoute, 'readChatCopySourcesOnDaemon')
      .mockResolvedValue({ createdAt: CREATED, chatIds: [] });
    chats = new Map();
    callers = [];
    jest
      .spyOn(registration.runtime, 'queryChatTranscriptPageForLegacyIpc')
      .mockImplementation((params, options) => {
        callers.push(options.caller);
        return Promise.resolve({
          canonicalResult: {},
          legacyResult: {
            messages: chats.get(params.scope.chatId) ?? [],
            transcriptRevision: 1,
          },
        } as never);
      });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (previousClaudeRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeRoot;
  });

  it("answers only the run its own chat's launch receipt names, reading the chat as that device", async () => {
    const own = seedRun('wf_own', 'Deploy check');
    writeFileSync(
      join(statesOf(own), 'wf_beside.json'),
      state('wf_beside', 'Not this chat'),
    );
    expect(await readRun(own)).toBeNull();
    expect(await readRun('task-1')).toBeNull();
    expect(callers).toEqual([]);

    chatWith(
      'chat-other',
      ...receipt('wf_other', seedRun('wf_other', 'Other')),
    );
    chatWith(
      CHAT.chatId,
      ...receipt('wf_own', own),
      ...receipt('wf_bash', seedRun('wf_bash', 'From Bash'), 'Bash'),
    );
    seedRun('wf_no-receipt', 'No receipt');
    expect(await readRun('wf_own')).toMatchObject({
      runId: 'wf_own',
      workflowName: 'Deploy check',
    });
    expect(callers).toEqual([asRemoteDevice]);
    for (const runId of ['wf_other', 'wf_bash', 'wf_no-receipt', 'wf_beside'])
      expect([runId, await readRun(runId)]).toEqual([runId, null]);
    expect(await readRun('wf_other', { chatId: 'chat-other' })).toMatchObject({
      workflowName: 'Other',
    });

    expect(await readAgent('wf_own')).toMatchObject({ lines: agentLines });
    for (const [runId, agentId] of [
      ['wf_other', 'a1'],
      ['wf_own', '../a1'],
      ['wf_own', 'a/1'],
      ['wf_own', 'missing'],
    ])
      expect(await readAgent(runId, agentId)).toEqual({ lines: [] });
  });

  it('never follows a link out of the run, also one swapped in during the read', async () => {
    const leaked = seedRun('wf_leaked', 'Leaked run');
    writeFileSync(join(leaked, 'journal.jsonl'), journal);
    const leakedMeta = join(leaked, 'agent-agent-1.meta.json');
    writeFileSync(leakedMeta, JSON.stringify({ agentType: 'Leaked agent' }));
    const leakedState = join(statesOf(leaked), 'wf_leaked.json');
    const links: Record<string, (dir: string, ownState: string) => void> = {
      'wf_state-link': (_dir, ownState) => symlinkSync(leakedState, ownState),
      'wf_state-dir-link': (dir) => {
        const elsewhere = join(root, 'elsewhere');
        mkdirSync(elsewhere);
        writeFileSync(
          join(elsewhere, 'wf_state-dir-link.json'),
          state('wf_state-dir-link', 'Leaked run'),
        );
        rmSync(statesOf(dir), { recursive: true });
        symlinkSync(elsewhere, statesOf(dir));
      },
      'wf_sibling-link': (dir, ownState) => {
        const sibling = join(statesOf(dir), 'wf_sibling.json');
        writeFileSync(sibling, state('wf_sibling', 'Leaked run'));
        symlinkSync(sibling, ownState);
      },
      'wf_journal-link': (dir) =>
        symlinkSync(join(leaked, 'journal.jsonl'), join(dir, 'journal.jsonl')),
      'wf_hard-link': (dir) =>
        linkSync(join(leaked, 'journal.jsonl'), join(dir, 'journal.jsonl')),
      ...(POSIX
        ? {
            wf_fifo: (dir: string): void => {
              execFileSync('mkfifo', [join(dir, 'journal.jsonl')]);
            },
          }
        : {}),
    };
    for (const [runId, link] of Object.entries(links)) {
      const dir = seedRun(runId);
      link(dir, join(statesOf(dir), `${runId}.json`));
      chatWith(CHAT.chatId, ...receipt(runId, dir));
      expect([runId, await readRun(runId)]).toEqual([runId, null]);
    }

    const meta = seedRun('wf_meta-link');
    writeFileSync(join(meta, 'journal.jsonl'), journal);
    symlinkSync(leakedMeta, join(meta, 'agent-agent-1.meta.json'));
    symlinkSync(join(leaked, 'agent-a1.jsonl'), join(meta, 'agent-out.jsonl'));
    chatWith(CHAT.chatId, ...receipt('wf_meta-link', meta));
    const live = await readRun('wf_meta-link');
    expect(live).toMatchObject({ runId: 'wf_meta-link' });
    expect(JSON.stringify(live)).not.toContain('Leaked agent');
    expect(await readAgent('wf_meta-link', 'out')).toEqual({ lines: [] });

    const swapped = seedRun('wf_swapped', 'Own run');
    const own = join(statesOf(swapped), 'wf_swapped.json');
    const sibling = join(statesOf(swapped), 'wf_sibling.json');
    writeFileSync(sibling, state('wf_sibling', 'Leaked run'));
    chatWith(CHAT.chatId, ...receipt('wf_swapped', swapped));
    mockBeforeRealpath = (path): void => {
      if (path !== own) return;
      mockBeforeRealpath = undefined;
      rmSync(own);
      symlinkSync(sibling, own);
    };
    const outcome = await readRun('wf_swapped');
    expect(mockBeforeRealpath).toBeUndefined();
    expect(JSON.stringify(outcome)).not.toContain('Leaked run');
  });

  it('finds a receipt in a long chat, a page at a time, and gives up at its caps', async () => {
    const [use, result] = receipt('wf_paged', seedRun('wf_paged', 'Paged run'));
    const paged = row('m-paged', [], {
      blocksRef: { version: 1, manifest: {}, blockCount: 2 },
    });
    const query = registration.runtime.query.bind(registration.runtime);
    let pages: unknown[][] = [];
    let failAt = -1;
    const pageCallers: unknown[] = [];
    jest.spyOn(registration.runtime, 'query').mockImplementation(((
      operation: string,
      params: { cursor?: string },
      options: { caller: unknown },
    ) => {
      if (operation !== 'core.chat.transcript.blocks.page')
        return query(operation as never, params as never, options as never);
      pageCallers.push(options.caller);
      const index = Number(params.cursor ?? '0');
      if (index === failAt) return Promise.reject(new Error('Unavailable'));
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

    chats.set(CHAT.chatId, [paged]);
    pages = [[use], [result]];
    expect(await readRun('wf_paged')).toMatchObject({
      workflowName: 'Paged run',
    });
    expect(pageCallers).toEqual([asRemoteDevice, asRemoteDevice]);

    const beside = receipt('wf_beside', seedRun('wf_beside', 'Beside run'));
    chats.set(CHAT.chatId, [paged, row('m-receipt', beside)]);
    const endless = [[use, result], ...Array.from({ length: 20 }, () => [])];
    for (const [blocks, broken, read] of [
      [[[use, result], []], 1, 2],
      [endless, -1, 8],
    ] as const) {
      pages = blocks.map((page) => [...page]);
      failAt = broken;
      pageCallers.length = 0;
      expect(await readRun('wf_paged')).toBeNull();
      expect(pageCallers).toHaveLength(read);
      expect(await readRun('wf_beside')).toMatchObject({
        workflowName: 'Beside run',
      });
    }

    let transcriptPages = 0;
    jest
      .spyOn(registration.runtime, 'queryChatTranscriptPageForLegacyIpc')
      .mockImplementation(() => {
        transcriptPages += 1;
        return Promise.resolve({
          canonicalResult: {},
          legacyResult: {
            messages: [row(`m-${transcriptPages}`, [])],
            transcriptRevision: 1,
            before: String(transcriptPages),
          },
        } as never);
      });
    expect(await readRun('wf_missing')).toBeNull();
    expect(transcriptPages).toBe(20);
  });

  it('serves a one-window paired window only while the chat is open, checked again after the read', async () => {
    chatWith(
      CHAT.chatId,
      ...receipt('wf_open', seedRun('wf_open', 'Open run')),
    );
    const chat = pairedWindowOf(CHAT);
    const event = oneWindowEvent;
    const read = async (): Promise<unknown[]> => [
      await readRun('wf_open', { event }),
      await readAgent('wf_open', 'a1', { event }),
    ];
    const nothing = [null, { lines: [] }];
    expect(await read()).toMatchObject([
      { workflowName: 'Open run' },
      { lines: agentLines },
    ]);
    chat.open = false;
    callers = [];
    expect(await read()).toEqual(nothing);
    expect(callers).toEqual([]);
    expect(await readRun('wf_open')).toMatchObject({ runId: 'wf_open' });
    chat.closeDuringRead = true;
    chat.open = true;
    expect(await readRun('wf_open', { event })).toBeNull();
    chat.open = true;
    expect(await readAgent('wf_open', 'a1', { event })).toEqual({ lines: [] });
  });

  it("shows another computer only a copy's own runs when earlier chats of it may be missing, and none when they can't be read", async () => {
    chatWith(
      CHAT.chatId,
      ...receipt('wf_copied', seedRun('wf_copied', 'Copied run')),
    );
    const read = async (event: unknown = remoteEvent): Promise<unknown[]> => [
      await readRun('wf_copied', { event }),
      await readAgent('wf_copied', 'a1', { event }),
    ];
    const shown = [{ workflowName: 'Copied run' }, { lines: agentLines }];
    const nothing = [null, { lines: [] }];
    const earlier = { createdAt: CREATED, chatIds: ['chat-first'] };
    const incomplete = { ...earlier, incomplete: true as const };
    for (const [record, runs] of [
      [earlier, shown],
      [incomplete, nothing],
      [{ ...incomplete, ownSessionId: 'session-another' }, nothing],
      [{ ...incomplete, ownSessionId: 'session-wf_copied' }, shown],
      [null, nothing],
    ] as const) {
      copySources.mockResolvedValue(record);
      expect(await read()).toMatchObject([...runs]);
    }
    copySources.mockRejectedValue(new Error('Unreadable'));
    expect(await read()).toEqual(nothing);
    expect(await read(localEvent)).toMatchObject(shown);
  });

  it("holds another computer's read by path to a run's own folder, and this computer's to none", async () => {
    const dir = seedRun('wf_path');
    const notRun = join(dir, '..');
    writeFileSync(join(notRun, 'agent-a1.jsonl'), `${agentLines[0]}\n`);
    const alias = join(root, 'alias', 'subagents', 'workflows', 'wf_alias');
    mkdirSync(join(alias, '..'), { recursive: true });
    symlinkSync(dir, alias);
    for (const folder of [notRun, alias])
      expect(await readAgentByPath(folder, 'a1', remoteEvent)).toEqual({
        lines: [],
      });
    expect(await readAgentByPath(dir, 'a1', remoteEvent)).toMatchObject({
      lines: agentLines,
    });
    const restore = routeToUnservingDaemon();
    try {
      expect(await readAgentByPath(notRun, 'a1', localEvent)).toMatchObject({
        lines: [agentLines[0]],
      });
      if (!POSIX) return;
      execFileSync('mkfifo', [join(dir, 'agent-pipe.jsonl')]);
      expect(await readAgentByPath(dir, 'pipe', localEvent)).toEqual({
        lines: [],
        truncated: false,
      });
      chatWith(CHAT.chatId, ...receipt('wf_path', dir));
      expect(await readAgent('wf_path', 'pipe')).toEqual({ lines: [] });
    } finally {
      restore();
    }
  });
});

it("takes a transcript's tool-use ids, such as __proto__ or constructor, as plain ids", async () => {
  const chatId = 'device-01:chat-1';
  const { useActivityStore: store } = await loadStores();
  const { bgProcesses, toolUses } = store.getState();
  const input = { command: 'sleep 600', run_in_background: true };
  const started = {
    type: 'system',
    subtype: 'task_started',
    task_id: 'task-p',
    tool_use_id: '__proto__',
  };
  const expectOnePlainRecord = (): void => {
    const records = store.getState().toolUses[key] ?? {};
    expect(Object.getPrototypeOf(records)).toBe(Object.prototype);
    expect(Object.entries(records)).toMatchObject([
      ['__proto__', { toolName: 'Bash', taskId: 'task-p' }],
    ]);
  };
  try {
    store.setState({ bgProcesses: {}, toolUses: {} });
    const activity = store.getState();
    const at = [SINGLE_WS, WORKTREE, chatId] as const;
    activity.handleToolUseBlock(...at, '__proto__', 'Bash', input);
    activity.handleSdkSystemEvent(...at, started);
    activity.handleToolResultBlock(...at, 'constructor', 'done', false);
    expectOnePlainRecord();
    expect(store.getState().bgProcesses[key]).toMatchObject([
      { toolUseId: '__proto__', taskId: 'task-p', status: 'running' },
    ]);

    store.setState({ bgProcesses: {}, toolUses: {} });
    const use = {
      type: 'tool_use',
      toolUseId: '__proto__',
      toolName: 'Bash',
      input: JSON.stringify(input),
    };
    for (const blocks of [[use, started], [use]])
      store
        .getState()
        .reconstructFromMessages(SINGLE_WS, WORKTREE, [
          { id: chatId, messages: [{ timestamp: 1_700_000_000_000, blocks }] },
        ]);
    expectOnePlainRecord();
  } finally {
    store.setState({ bgProcesses, toolUses });
  }
});

const readFull = (outputFile: string, event?: unknown): Promise<unknown> =>
  call(IPC_CHANNELS.activityReadFullOutput, { outputFile }, event);
const codeOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => 'read',
    (error: unknown) => readErrorClassification(error)?.code,
  );
const REFUSED = 'input.not_accepted';
const nothingRead = { lines: [], truncated: false };

interface OutputPush {
  outputFile: string;
  lines: string[];
}
const isOutputPush = (event: unknown): event is OutputPush =>
  typeof event === 'object' &&
  event !== null &&
  'outputFile' in event &&
  'lines' in event;
async function whilePolling(
  outputFile: string,
  body: (seen: {
    pushes: () => OutputPush[];
    until: (done: () => boolean) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const ids = {
    projectId: SINGLE_WS,
    worktreeId: WORKTREE,
    chatId: 'chat-poll',
    taskId: 'task-poll',
  };
  const sent = jest.spyOn(windowSend, 'sendToAllWindows');
  try {
    await call(IPC_CHANNELS.activityStartOutputPolling, { ...ids, outputFile });
    await body({
      pushes: () =>
        sent.mock.calls.flatMap(([channel, event]) =>
          channel === IPC_CHANNELS.activityBgProcessOutput &&
          isOutputPush(event)
            ? [event]
            : [],
        ),
      until: async (done) => {
        for (let turn = 0; turn < 200 && !done(); turn += 1) await delay(50);
      },
    });
  } finally {
    await call(IPC_CHANNELS.activityStopOutputPolling, ids);
    sent.mockRestore();
  }
}

(POSIX ? describe : describe.skip)(
  "a background task's output, read by its path",
  () => {
    const original = process.env.CLAUDE_CODE_TMPDIR;
    const made: string[] = [];
    const folderIn = (parent: string, mode = 0o700): string => {
      const folder = mkdtempSync(join(parent, '.bg-output-'));
      chmodSync(folder, mode);
      made.push(folder);
      return folder;
    };
    const file = (path: string, content = 'line one\nline two\n'): string => {
      mkdirSync(join(path, '..'), { recursive: true, mode: 0o755 });
      writeFileSync(path, content);
      return path;
    };
    const claudeTasks = (temp: string): string =>
      join(temp, `claude-${process.getuid?.() ?? 0}`, 'project', 'tasks');
    const outsideTemp = (): string => {
      const temps = [tmpdir(), '/tmp'].map((root) => realpathSync(root));
      const outside = [homedir(), process.cwd()].find((root) =>
        temps.every((temp) => {
          const rel = relative(temp, realpathSync(root));
          return rel.startsWith('..') || isAbsolute(rel);
        }),
      );
      if (!outside) throw new Error('No folder outside the temp folders');
      return outside;
    };
    afterEach(() => {
      mockBeforeOpen = undefined;
      mockAfterOpen = undefined;
      mockReadlink = undefined;
      if (original === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
      else process.env.CLAUDE_CODE_TMPDIR = original;
      for (const folder of made.splice(0)) {
        chmodSync(folder, 0o700);
        rmSync(folder, { recursive: true, force: true });
      }
    });

    it("reads only inside the CLI's own subfolder of the temp folder Claude is set to use", async () => {
      const base = folderIn(outsideTemp(), 0o755);
      const real = join(base, 'real');
      const tasks = claudeTasks(real);
      const output = file(join(tasks, 'task-1.output'));
      const named = join(base, 'named');
      symlinkSync(real, named);
      process.env.CLAUDE_CODE_TMPDIR = named;
      expect(await readFull(output)).toMatchObject({
        lines: ['line one', 'line two'],
      });
      expect(await codeOf(readFull(output, remoteEvent))).toBe(REFUSED);

      const link = (target: string, name: string): string => {
        symlinkSync(target, join(tasks, name));
        return join(tasks, name);
      };
      file(join(real, 'deep', 'task-1.output'), 'outside\n');
      mkdirSync(join(real, 'deep', 'inner'));
      const stepped = `${link(join(real, 'deep', 'inner'), 'inner')}/../task-1.output`;
      for (const refused of [
        link(file(join(base, 'secret.txt')), 'linked.output'),
        join(link(base, 'escape'), 'later.output'),
        link(join(base, 'later.txt'), 'dangling.output'),
        file(join(real, 'beside.output')),
        link('inner/../task-1.output', 'chained.output'),
        stepped,
      ])
        expect([refused, await codeOf(readFull(refused))]).toEqual([
          refused,
          REFUSED,
        ]);
      expect(await codeOf(whilePolling(stepped, () => Promise.resolve()))).toBe(
        REFUSED,
      );

      chmodSync(real, 0o775);
      expect(await readFull(output)).toEqual(nothingRead);
      chmodSync(real, 0o755);
      expect(await codeOf(readFull(output))).toBe('read');
      for (const unusable of [undefined, relative(process.cwd(), real)]) {
        if (unusable === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
        else process.env.CLAUDE_CODE_TMPDIR = unusable;
        expect(await codeOf(readFull(output))).toBe(REFUSED);
      }
    });

    it('reads that folder inside /tmp only where others cannot rename it away', async () => {
      const sticky = folderIn('/tmp', 0o1777);
      const named = file(join(claudeTasks(sticky), 'task-1.output'), 'named\n');
      process.env.CLAUDE_CODE_TMPDIR = sticky;
      expect(await readFull(named)).toEqual({
        lines: ['named'],
        truncated: false,
      });
      const open = folderIn('/tmp');
      const mine = join(open, 'mine');
      const output = file(join(claudeTasks(mine), 'task-1.output'));
      chmodSync(open, 0o777);
      process.env.CLAUDE_CODE_TMPDIR = mine;
      expect(await readFull(output)).toEqual(nothingRead);
    });

    it('refuses a temp folder that others can write in, or whose parent they can rename in', async () => {
      const loose = folderIn(process.cwd(), 0o777);
      const above = folderIn(process.cwd(), 0o777);
      const inner = join(above, 'tmp');
      mkdirSync(inner, { mode: 0o700 });
      const os = jest.requireActual<{ tmpdir: () => string }>('node:os');
      for (const folder of [loose, inner]) {
        const output = file(join(folder, 'task-1.output'), 'secret\n');
        const temp = jest.spyOn(os, 'tmpdir').mockReturnValue(folder);
        try {
          await expect(
            readActivityOutputTail(output, { os: hostOperatingSystem() }),
          ).rejects.toThrow('outputFile must be under a temp directory');
        } finally {
          temp.mockRestore();
        }
      }
    });

    it('refuses a file that turns into a link, or leaves the temp folder, while it is opened', async () => {
      const folder = folderIn(tmpdir());
      const output = file(join(folder, 'task-1.output'));
      const resolved = realpathSync(output);
      const refused = 'outputFile must be under a temp directory';
      mockBeforeOpen = (): Promise<void> => {
        rmSync(output);
        symlinkSync(file(join(folder, 'elsewhere.output')), output);
        return Promise.resolve();
      };
      await expect(
        readActivityOutputTail(output, { os: hostOperatingSystem() }),
      ).rejects.toThrow(refused);
      const onLinux = (openedAs: string): Promise<unknown> => {
        rmSync(output);
        file(output);
        mockReadlink = (): Promise<string> => {
          rmSync(output);
          writeFileSync(`${output}.gone`, '');
          return Promise.resolve(openedAs);
        };
        return readActivityOutputTail(output, { os: 'linux' });
      };
      await expect(onLinux(`${resolved} (deleted)`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      file(output);
      await expect(
        onLinux(join(realpathSync(tmpdir()), 'elsewhere.output')),
      ).rejects.toThrow(refused);
    });

    it('is read whole by this computer through the background service, and refused to another computer', async () => {
      const output = file(join(folderIn(tmpdir()), 'task-1.output'));
      const queries = createCoreWorktreeActivityModule({
        listActivityEntities: () => Promise.resolve([]),
        readWorkflowRun: () => Promise.resolve(null),
        readFullOutput: async ({ outputFile }) =>
          readActivityOutputTail(
            (await resolveActivityOutputPath(outputFile, null)).path,
            { os: hostOperatingSystem() },
          ),
      }).handlers.queries;
      const operation = 'core.worktree.activityFullOutput.read';
      const query = jest.fn((name: string, params: unknown): unknown => {
        const handler = queries[name];
        return handler === undefined
          ? undefined
          : Reflect.apply(handler, undefined, [
              params,
              { signal: new AbortController().signal },
            ]);
      });
      const restore = routeActivityTo(
        {
          signal: new AbortController().signal,
          manifest: { has: (_: string, name: string) => name === operation },
          query,
        },
        'authority-output',
      );
      try {
        expect(await codeOf(readFull(output, remoteEvent))).toBe(REFUSED);
        expect(await readFull(output)).toEqual({
          lines: ['line one', 'line two'],
          truncated: false,
        });
      } finally {
        restore();
      }
      expect(query.mock.calls).toEqual([[operation, { outputFile: output }]]);
      const ids = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
      for (const [event, taskId, outputFile] of [
        [remoteEvent, 'task-1', output],
        [localEvent, '../x', output],
        [localEvent, 'task-1', '/etc/hosts'],
      ] as const) {
        const request = { ...ids, taskId, outputFile };
        const error = await refusal(() =>
          call(IPC_CHANNELS.activityStartOutputPolling, request, event),
        );
        expect(toAppError(error)).toMatchObject({ code: REFUSED });
      }
      expect(
        toAppError(await refusal(() => readFull('/etc/hosts'))),
      ).toMatchObject({ code: REFUSED });
    });

    it('streams as it grows, with no empty line after each poll, also from a relative path', async () => {
      const folder = folderIn(tmpdir());
      const output = file(join(folder, 'task.output'), 'one\ntwo\n');
      const was = process.cwd();
      process.chdir(folder);
      try {
        await whilePolling('task.output', async ({ pushes, until }) => {
          const lines = (): string[] => pushes().flatMap((push) => push.lines);
          await until(() => lines().includes('two'));
          writeFileSync(output, 'one\ntwo\n\nthree\r\nfou');
          await until(() => lines().includes('three'));
          writeFileSync(output, 'one\ntwo\n\nthree\r\nfour\nfive\n');
          await until(() => lines().includes('five'));
          expect(pushes()).toEqual(
            [
              ['one', 'two'],
              ['', 'three'],
              ['four', 'five'],
            ].map((lines): unknown =>
              expect.objectContaining({ outputFile: 'task.output', lines }),
            ),
          );
        });
      } finally {
        process.chdir(was);
      }
    });

    it('streams nothing through a folder swapped for a link just before the open', async () => {
      const base = folderIn(tmpdir());
      const folder = join(base, 'tasks');
      const elsewhere = join(base, 'elsewhere');
      const output = file(join(folder, 'task.output'), 'one\n');
      file(join(elsewhere, 'task.output'), 'one\nevil\n');
      await whilePolling(output, async ({ pushes, until }) => {
        const lines = (): string[] => pushes().flatMap((push) => push.lines);
        await until(() => lines().includes('one'));
        writeFileSync(output, 'one\nmine\n');
        let opened = false;
        mockBeforeOpen = (): Promise<void> => {
          renameSync(folder, `${folder}-before`);
          symlinkSync(elsewhere, folder);
          mockAfterOpen = (): void => {
            opened = true;
          };
          return Promise.resolve();
        };
        await until(() => opened);
        expect(opened).toBe(true);
        rmSync(folder);
        renameSync(`${folder}-before`, folder);
        await until(() => lines().length > 1);
        expect(lines()).toEqual(['one', 'mine']);
      });
    });

    it("is read as a chat's recorded file only when it is that regular file in a private place", async () => {
      const { readTaskOutputFile } = await import('../lib/task-output-reader');
      const read = async (
        path: string,
        roots?: string[],
      ): Promise<string[] | undefined> =>
        (await readTaskOutputFile(path, undefined, true, roots))?.lines;
      const folder = folderIn(tmpdir());
      const output = file(join(folder, 'task-1.output'), 'line one\n');
      expect(await read(output)).toEqual(['line one']);
      const link = join(folder, 'link.output');
      symlinkSync(output, link);
      const dir = join(folder, 'dir.output');
      mkdirSync(dir);
      const fifo = join(folder, 'fifo.output');
      execFileSync('mkfifo', [fifo]);
      const base = folderIn(homedir());
      const outside = file(join(base, 'outside.output'), 'secret\n');
      for (const path of [link, dir, fifo, outside])
        expect([path, await read(path)]).toEqual([path, undefined]);
      mockBeforeOpen = (): Promise<void> => {
        renameSync(output, join(folder, 'kept.output'));
        writeFileSync(output, 'swapped in\n');
        return Promise.resolve();
      };
      expect(await read(output)).toBeUndefined();

      const claude = join(base, 'claude-root');
      const shared = file(join(claude, 'project', 'task-p.output'), 'own\n');
      chmodSync(join(claude, 'project'), 0o775);
      const linkedRoot = join(folder, 'root');
      symlinkSync(claude, linkedRoot);
      const inRoots = async (
        baseMode: number,
        rootMode: number,
        roots: string[],
      ): Promise<unknown> => {
        chmodSync(base, baseMode);
        chmodSync(claude, rootMode);
        return read(shared, roots);
      };
      expect(await inRoots(0o755, 0o700, [base, claude])).toEqual(['own']);
      expect(await inRoots(0o1777, 0o700, [claude])).toEqual(['own']);
      expect(await inRoots(0o777, 0o700, [claude])).toBeUndefined();
      expect(await inRoots(0o755, 0o755, [claude])).toBeUndefined();
      chmodSync(claude, 0o700);
      chmodSync(join(claude, 'project'), 0o700);
      expect(await read(shared, [claude])).toEqual(['own']);
      expect(
        await read(join(linkedRoot, 'project', 'task-p.output'), [linkedRoot]),
      ).toBeUndefined();
    });
  },
);

(POSIX ? describe : describe.skip)(
  "a background task's output, read by its chat and task ids",
  () => {
    const CHAT = { projectId: 'shop', worktreeId: 'release', chatId: 'chat-1' };
    const sessionKey = buildSessionKey('shop', 'release', 'chat-1');
    const notFound = { status: 'not_found' };
    let folder: string;
    let daemonHealth: jest.SpyInstance;
    beforeEach(() => {
      folder = mkdtempSync(join(tmpdir(), 'bg-task-'));
      daemonHealth = answerWith(
        jest.spyOn(electronDaemonHealth, 'getElectronDaemonHealth'),
        {
          isLatched: () => true,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        },
      );
      const session: Partial<AgentSession> = {
        isDisposed: (): boolean => false,
        destroy: (): Promise<void> => Promise.resolve(),
      };
      Reflect.apply(registerSession, undefined, [
        sessionKey,
        session,
        new AbortController(),
        'claude',
      ]);
    });
    afterEach(async () => {
      daemonHealth.mockRestore();
      jest.restoreAllMocks();
      mockAfterFirstRead = undefined;
      mockAfterStat = undefined;
      await destroyAllSessions();
      rmSync(folder, { recursive: true, force: true });
    });
    const pathOf = (taskId: string): string => join(folder, `${taskId}.output`);
    const event = (
      subtype: string,
      taskId: string,
      fields: Record<string, unknown> = {},
    ): void =>
      recordSessionEvent(sessionKey, {
        type: 'system',
        subtype,
        task_id: taskId,
        ...fields,
      });
    const start = (taskId: string): void =>
      event('task_started', taskId, {
        tool_use_id: `toolu_${taskId}`,
        task_type: 'local_bash',
        is_backgrounded: true,
        description: 'npm test',
      });
    const launch = (taskId: string, content?: string): string => {
      const output = pathOf(taskId);
      if (content !== undefined) writeFileSync(output, content);
      start(taskId);
      recordSessionEvent(sessionKey, {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: `toolu_${taskId}`,
              content: `Command running in background with ID: ${taskId}. Output is being written to: ${output}. You will be notified when it completes. To check interim output, use Read on that file path.`,
            },
          ],
        },
      });
      return output;
    };
    const finished = (taskId: string, content: string): string => {
      launch(taskId);
      const output = pathOf(`${taskId}-final`);
      writeFileSync(output, content);
      event('task_updated', taskId, {
        patch: { status: 'completed', output_file: output },
      });
      return output;
    };
    interface Page {
      lines?: string[];
      nextOffset?: number;
      generation?: string;
      done?: boolean;
    }
    const isPage = (answer: unknown): answer is Page =>
      typeof answer === 'object' && answer !== null;
    const read = async (
      taskId: string,
      from: object = {},
      by: unknown = localEvent,
    ): Promise<Page> => {
      const answer = await call(
        IPC_CHANNELS.activityReadTaskOutput,
        { ...CHAT, taskId, ...from },
        by,
      );
      if (!isPage(answer)) throw new Error('The read gave no answer');
      return answer;
    };

    it("is served from the file the chat's own records name, and only to that chat", async () => {
      launch('task-1', 'line one\nline two\n');
      for (const by of [localEvent, remoteEvent])
        expect(await read('task-1', {}, by)).toMatchObject({
          status: 'ok',
          lines: ['line one', 'line two'],
        });
      expect(await read('task-1', { chatId: 'chat-2' })).toEqual(notFound);
      finished('task-2', 'updated\n');
      expect(await read('task-2')).toMatchObject({ lines: ['updated'] });

      const chat = pairedWindowOf(CHAT);
      const there = (): Promise<Page> => read('task-1', {}, oneWindowEvent);
      expect(await there()).toMatchObject({ status: 'ok' });
      chat.open = false;
      expect(await there()).toEqual(notFound);
      expect(await read('task-1', {}, remoteEvent)).toMatchObject({
        status: 'ok',
      });
      chat.open = true;
      chat.closeDuringRead = true;
      expect(await there()).toEqual(notFound);
    });

    it('stays readable while its task runs, however many others start and finish', async () => {
      launch('task-run', 'still running\n');
      for (let i = 0; i < 64; i += 1) {
        start(`done-${i}`);
        event('task_notification', `done-${i}`, {
          status: 'completed',
          output_file: pathOf(`done-${i}`),
        });
      }
      expect(await read('task-run')).toMatchObject({
        lines: ['still running'],
      });
      for (let i = 1; i < 64; i += 1) {
        start(`live-${i}`);
        event('task_updated', `live-${i}`, {
          patch: { output_file: pathOf(`live-${i}`) },
        });
      }
      start('done-last');
      event('task_notification', 'done-last', {
        status: 'completed',
        output_file: pathOf('done-last'),
      });
      expect(await read('task-run')).toMatchObject({
        lines: ['still running'],
      });
    });

    it('goes on from an offset, and starts over when another file has taken its place', async () => {
      const output = launch('task-gen', 'one\ntwo\n');
      const { nextOffset, generation } = await read('task-gen');
      expect(generation).toMatch(/^[0-9a-f]{16}$/);
      const after = { fromOffset: nextOffset, generation };
      writeFileSync(output, 'one\ntwo\nthree\n');
      expect(await read('task-gen', after)).toMatchObject({
        lines: ['three'],
        reset: false,
        generation,
      });
      writeFileSync(`${output}.next`, 'second one\nsecond two\nsecond three\n');
      renameSync(`${output}.next`, output);
      const replaced = await read('task-gen', after);
      expect(replaced).toMatchObject({
        lines: ['second one', 'second two', 'second three'],
        reset: true,
      });
      expect(replaced.generation).toMatch(/^[0-9a-f]{16}$/);
      expect(replaced.generation).not.toBe(generation);
      await expect(
        read('task-gen', { ...after, generation: 'not-a-generation' }),
      ).rejects.toThrow();
    });

    it('is done only once its last line, and anything written since it was opened, was read', async () => {
      const full = Array.from({ length: 500 }, (_, i) => `line ${i}`);
      finished('task-full', `head\n${full.join('\n')}\nlast`);
      const first = await read('task-full', { fromOffset: 'head\n'.length });
      expect(first).toMatchObject({ lines: full, done: false });
      expect(
        await read('task-full', { fromOffset: first.nextOffset }),
      ).toMatchObject({ lines: ['last'], done: true });

      const growing = finished('task-growing', 'one\n');
      mockAfterStat = (): void =>
        writeFileSync(growing, 'two\n', { flag: 'a' });
      const early = await read('task-growing');
      expect(early).toMatchObject({ lines: ['one'], done: false });
      expect(
        await read('task-growing', { fromOffset: early.nextOffset }),
      ).toMatchObject({ lines: ['two'], done: true });
    });

    it('reaches a paired window only in whole lines, so no secret arrives in pieces its screening would miss', async () => {
      pairedWindowOf(CHAT);
      const there = (taskId: string, fromOffset?: number): Promise<Page> =>
        read(taskId, { fromOffset }, oneWindowEvent);
      const secret = 'token canary-split-secret-value';
      const long = 'x'.repeat(70 * 1024);
      launch('task-lines', `${secret}\nnext line\n${long}\n`);
      const inside = secret.indexOf('split');
      const next = secret.length + 1;
      const intoLong = next + 'next line\n'.length;
      expect((await there('task-lines')).lines).toEqual([
        secret,
        'next line',
        long,
      ]);
      expect((await there('task-lines', next)).lines).toEqual(['next line']);
      for (const [offset, here] of [
        [inside, ['split-secret-value', 'next line']],
        [intoLong, ['x'.repeat(64 * 1024)]],
      ] as const) {
        expect(await there('task-lines', offset)).toEqual(notFound);
        expect(
          (await read('task-lines', { fromOffset: offset })).lines,
        ).toEqual(here);
      }

      const rewritten = launch('task-new', 'xxxxxxxx-split-value\nnext\n');
      mockAfterFirstRead = (): void =>
        writeFileSync(rewritten, 'xxxxxxxx\nsplit-value\nnext\n', {
          flag: 'r+',
        });
      expect(await there('task-new', 9)).toEqual(notFound);
      expect(readFileSync(rewritten, 'utf8')).toContain('\nsplit-value\n');

      const output = finished('task-cut', 'line one\ntoken split-sec');
      expect(await there('task-cut')).toMatchObject({
        lines: ['line one'],
        done: true,
      });
      expect(await there('task-cut', 'line one\n'.length)).toMatchObject({
        lines: [],
        done: true,
      });
      expect(await read('task-cut')).toMatchObject({
        lines: ['line one', 'token split-sec'],
        done: true,
      });
      mockAfterStat = (): void =>
        writeFileSync(output, 'ret-value\n', { flag: 'a' });
      expect(await there('task-cut')).toMatchObject({
        lines: ['line one'],
        done: false,
      });
    });

    it("names its workflow's run once the launch receipt does, whichever comes first, and only a run id", () => {
      const receipt = (taskId: string, runId: string): void =>
        recordSessionEvent(sessionKey, {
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
      start('task-a');
      receipt('task-a', 'wf_after');
      receipt('task-b', 'wf_before');
      start('task-b');
      start('task-c');
      receipt('task-c', 'wf_../../etc');
      expect(
        getLiveBackgroundTasksForChat('shop', 'release', 'chat-1')?.map(
          (task) => [task.taskId, task.runId],
        ),
      ).toEqual([
        ['task-a', 'wf_after'],
        ['task-b', 'wf_before'],
        ['task-c', undefined],
      ]);
    });
  },
);

registerRcReadsSuite();

const MAC = 'Mb8kQz3Vh2xN0pRt5LwY7a';
const onMac = (id: string): string =>
  qualifyId({ kind: 'paired-computer', deviceId: MAC }, id);

describe("a paired chat's Activity rows, settled from that computer's live tasks", () => {
  type Read = LiveTasksModule.LiveBgTasksRead;
  type ChatRead = Read['chats'][string];
  const project = onMac('proj-1');
  const worktree = onMac('wt-1');
  const chat1 = onMac('chat-1');
  const pairedKey = `${project}/${worktree}`;
  let store: ActivityStore;
  let liveTasks: typeof LiveTasksModule;
  let reply: () => Promise<Read>;
  let previous: ReturnType<ActivityStore['getState']>;
  beforeAll(async () => {
    ({ useActivityStore: store } = await loadStores());
    liveTasks =
      await import('../../renderer/src/stores/liveBackgroundTaskStore');
  });
  beforeEach(() => {
    previous = store.getState();
    liveTasks.setPairedLiveTaskSource(() => reply());
  });
  afterEach(() => {
    liveTasks.setPairedLiveTaskSource(null);
    const { bgProcesses, toolUses } = previous;
    store.setState({ bgProcesses, toolUses });
  });
  const live = (...taskIds: string[]): ChatRead => ({
    sessionActive: true,
    liveTasks: taskIds.map((taskId) => ({
      taskId,
      taskType: 'local_agent',
      status: 'running',
    })),
  });
  const row = (
    chat: string,
    taskId: string,
    status: BackgroundProcess['status'] = 'running',
  ): BackgroundProcess => ({
    id: `bg-${chat}-${taskId}`,
    chatId: onMac(chat),
    toolUseId: `tool-${taskId}`,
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
  const rows = (): BackgroundProcess[] =>
    store.getState().bgProcesses[pairedKey] ?? [];
  const seed = (...next: BackgroundProcess[]): void =>
    store.setState({
      bgProcesses: { ...store.getState().bgProcesses, [pairedKey]: next },
    });
  const settle = (): Promise<void> =>
    store.getState().resolveBackgroundProcesses(project, worktree, [chat1]);
  const settleFrom = (
    chats: Record<string, ChatRead>,
    more: Partial<Read> = {},
  ): Promise<void> => {
    reply = (): Promise<Read> =>
      Promise.resolve({
        chats: Object.fromEntries(
          Object.entries(chats).map(([chat, state]) => [onMac(chat), state]),
        ),
        ...more,
      });
    return settle();
  };
  const statuses = (): Record<string, string> =>
    Object.fromEntries(
      rows().map((entry) => [
        `${entry.chatId.split(':').pop()}/${entry.taskId}`,
        entry.status,
      ]),
    );
  const event = (subtype: string, taskId: string, fields = {}): void =>
    store.getState().handleSdkSystemEvent(project, worktree, chat1, {
      type: 'system',
      subtype,
      task_id: taskId,
      ...fields,
    });

  it('adopts what runs there and stops what ended, but only as far as the read could see', async () => {
    seed(
      row('chat-1', 'task-1'),
      row('chat-1', 'task-2'),
      row('chat-1', 'task-6', 'completed'),
      row('chat-2', 'task-1'),
      row('chat-3', 'task-4'),
    );
    await settleFrom(
      { 'chat-1': { ...live('task-5'), truncated: true } },
      { truncatedChats: true },
    );
    const before = {
      'chat-1/task-1': 'running',
      'chat-1/task-2': 'running',
      'chat-1/task-6': 'completed',
      'chat-2/task-1': 'running',
      'chat-3/task-4': 'running',
      'chat-1/task-5': 'running',
    };
    expect(statuses()).toEqual(before);
    expect(rows().find((entry) => entry.taskId === 'task-5')).toMatchObject({
      chatId: chat1,
      canStop: false,
    });
    reply = (): Promise<Read> => Promise.reject(new Error('went away'));
    await settle();
    expect(statuses()).toEqual(before);
    await settleFrom({ 'chat-1': live('task-1', 'task-5'), 'chat-3': live() });
    expect(statuses()).toEqual({
      ...before,
      'chat-1/task-2': 'stopped',
      'chat-2/task-1': 'stopped',
      'chat-3/task-4': 'stopped',
    });
  });

  it("settles this computer's own rows from its live tasks too", async () => {
    const chatId = 'chat-local';
    const own = (taskId: string): BackgroundProcess => ({
      ...row('chat-1', taskId),
      chatId,
    });
    store.setState({
      bgProcesses: { [key]: [own('task-1'), own('task-2')] },
    });
    installHost(() => Promise.reject(new Error('Not asked')), {
      listLiveBgTasks: (): Promise<Read> =>
        Promise.resolve({ chats: { [chatId]: live('task-1', 'task-3') } }),
    });
    await store
      .getState()
      .resolveBackgroundProcesses(SINGLE_WS, WORKTREE, [chatId]);
    expect(
      store
        .getState()
        .bgProcesses[key]?.map((entry) => [entry.taskId, entry.status]),
    ).toEqual([
      ['task-1', 'running'],
      ['task-2', 'stopped'],
      ['task-3', 'running'],
    ]);
  });

  it('runs again only a row a read stopped, never one its transcript ended', async () => {
    seed(row('chat-1', 'task-r'), row('chat-1', 'task-x'));
    await settleFrom({ 'chat-1': live('task-z') });
    await settleFrom({ 'chat-1': live() });
    expect(statuses()).toEqual({
      'chat-1/task-r': 'stopped',
      'chat-1/task-x': 'stopped',
      'chat-1/task-z': 'stopped',
    });
    event('task_notification', 'task-x', { status: 'completed' });
    const activity = store.getState();
    const at = [project, worktree, chat1, 'tool-z'] as const;
    activity.handleToolUseBlock(...at, 'Bash', {
      command: 'sleep 600',
      run_in_background: true,
    });
    activity.handleToolResultBlock(
      ...at,
      'Command running in background with ID: task-z. Output is being written to: /tmp/task-z.output',
      false,
    );
    await settleFrom({ 'chat-1': live('task-r', 'task-x', 'task-z') });
    expect(statuses()).toEqual({
      'chat-1/task-r': 'running',
      'chat-1/task-x': 'completed',
      'chat-1/task-z': 'running',
    });
  });

  it.each([
    [
      'another computer',
      'Lx4_Tn9-Wd2Kc7Hs1Qe6Zb',
      { 'chat-1/task-1': 'stopped' },
    ],
    ['that computer', MAC, {}],
  ])(
    'drops a read overtaken by forgetting %s',
    async (_what, deviceId, left) => {
      const { clearPairedComputers } =
        await import('../../renderer/src/lib/paired-teardown');
      const asked = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<Read>();
      reply = (): Promise<Read> => {
        asked.resolve();
        return answer.promise;
      };
      seed(row('chat-1', 'task-1'));
      const pending = settle();
      await asked.promise;
      clearPairedComputers({ deviceIds: new Set([deviceId]) });
      answer.resolve({ chats: { [chat1]: live() } });
      await pending;
      expect(statuses()).toEqual(left);
    },
  );

  it.each<[string, () => void, string | undefined]>([
    [
      'keeps a row its transcript started',
      (): void => event('task_started', 'task-c', { tool_use_id: 'tool-c' }),
      'stopped',
    ],
    [
      'keeps a row its provider completed',
      (): void =>
        event('task_notification', 'task-c', {
          status: 'completed',
          summary: 'done',
        }),
      'completed',
    ],
    [
      'drops a row that only the end of its session stopped',
      (): void =>
        event('task_notification', 'task-c', {
          status: 'stopped',
          summary: 'Session ended',
          canopy_synthetic: true,
        }),
      undefined,
    ],
  ])('past 500 rows known only from reads, %s', async (_what, back, left) => {
    seed();
    await settleFrom({ 'chat-1': live('task-c') });
    back();
    const later = Date.now() + 10_000_000;
    seed(
      ...rows(),
      ...Array.from({ length: 500 }, (_, index) => ({
        ...row('chat-1', `task-f${index}`, 'stopped'),
        createdByRead: true as const,
        stoppedByRead: true as const,
        updatedAt: later + index,
      })),
    );
    await settleFrom({ 'chat-1': live() });
    expect(rows().find((entry) => entry.taskId === 'task-c')?.status).toBe(
      left,
    );
    expect(
      rows().filter(
        (entry) => entry.createdByRead && entry.taskId !== 'task-c',
      ),
    ).toHaveLength(500);
    if (left !== 'stopped') return;
    store
      .getState()
      .reconstructFromMessages(project, worktree, [
        { id: chat1, messages: [] },
      ]);
    expect(statuses()).toMatchObject({ 'chat-1/task-c': 'stopped' });
  });

  it("names a row's workflow run from the live task or a later push, and only a run id", async () => {
    const { pairedLiveChatState } =
      await import('../../renderer/src/stores/chat/paired-computer/activity-reads');
    const read = pairedLiveChatState({
      sessionActive: true,
      liveTasks: [
        { taskId: 'task-w', toolUseId: 'tool-w', runId: 'wf_new' },
        { taskId: 'task-1', runId: 'wf_old' },
        { taskId: 'task-x', runId: '../wf_x' },
        { taskId: 'task-y', runId: 7 },
      ],
    });
    if (!read) throw new Error('The read was dropped.');
    seed(row('chat-1', 'task-1'));
    await settleFrom({ 'chat-1': read });
    const runIds = (): Record<string, string | undefined> =>
      Object.fromEntries(
        rows().map((entry): [string, string | undefined] => [
          String(entry.taskId),
          entry.runId,
        ]),
      );
    const named = {
      'task-1': 'wf_old',
      'task-w': 'wf_new',
      'task-x': undefined,
      'task-y': undefined,
    };
    expect(runIds()).toEqual(named);
    liveTasks.deliverLiveBackgroundTaskPush({
      projectId: project,
      worktreeId: worktree,
      chatId: chat1,
      sessionActive: true,
      liveTasks: [{ taskId: 'task-x', status: 'running', runId: 'wf_late' }],
    });
    expect(runIds()).toMatchObject({ 'task-x': 'wf_late' });
    expect(statuses()).toMatchObject({ 'chat-1/task-x': 'running' });
  });
});

describe('a paired computer, read from this window', () => {
  const chat = {
    projectId: onMac('proj-1'),
    worktreeId: onMac('wt-1'),
    chatId: onMac('chat-1'),
  };
  const there = { projectId: 'proj-1', worktreeId: 'wt-1', chatId: 'chat-1' };
  const PAGE = 'chat:read-delegation-page';
  const CONTENT = 'chat:read-delegation-content';
  const OUTPUT = 'activity:read-task-output';
  const { signal } = new AbortController();

  async function pairedMac(
    capabilities: string[],
    reply: (channel: string, args: unknown[]) => unknown,
    connecting = false,
  ): Promise<{
    core: ReturnType<typeof CreatePairedBackendCore>;
    delegates: typeof IpcTranscriptReads;
    outputs: typeof BackgroundOutputSeam;
    sent: (...channels: string[]) => unknown[][];
    connect: (capabilities: string[]) => void;
  }> {
    const connected = (served: string[]): object => ({
      status: 'connected',
      version: {},
      capabilities: served,
    });
    let changed: (state: unknown) => void = () => undefined;
    const invoke = jest.fn(
      (_device: string, channel: string, args: unknown[]) =>
        new Promise<unknown>((resolve) => resolve(reply(channel, args))),
    );
    const api: unknown = {
      hold: () =>
        Promise.resolve({
          holdId: 'hold-1',
          state: connecting
            ? { status: 'connecting' }
            : connected(capabilities),
        }),
      release: () => Promise.resolve(),
      invoke,
      update: () => Promise.resolve(),
      localProjectFacts: () => Promise.resolve({}),
      onUpdate: () => () => undefined,
      onStateChanged: (_device: string, listener: typeof changed) => {
        changed = listener;
        return () => undefined;
      },
    };
    const { createPairedComputerChatBackendCore } =
      await import('../../renderer/src/stores/chat/paired-computer/paired-computer-chat-backend');
    const pages =
      await import('../../renderer/src/stores/chat/paired-computer/delegation-page-seam');
    const outputs =
      await import('../../renderer/src/stores/chat/paired-computer/background-output-seam');
    const getApi: jest.Mock = jest.fn(() => api);
    const core = createPairedComputerChatBackendCore({ getApi });
    pages.setPairedDelegationPageReads(core.delegationPageReads);
    outputs.setPairedBackgroundOutputSource((target, taskId) =>
      core.readTaskOutput(target, taskId),
    );
    return {
      core,
      outputs,
      delegates: (
        await import('../../renderer/src/client/ipc-transcript-read-client')
      ).ipcTranscriptReadClient,
      sent: (...channels) =>
        invoke.mock.calls.filter(([, channel]) => channels.includes(channel)),
      connect: (served) => changed(connected(served)),
    };
  }
  afterEach(async () => {
    (
      await import('../../renderer/src/stores/chat/paired-computer/delegation-page-seam')
    ).setPairedDelegationPageReads(null);
    (
      await import('../../renderer/src/stores/chat/paired-computer/background-output-seam')
    ).setPairedBackgroundOutputSource(null);
  });

  const delegate = {
    scope: {
      workspaceId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    },
    target: {
      kind: 'delegation' as const,
      chatId: chat.chatId,
      delegationId: 'deleg-1',
      runGeneration: 1,
    },
  };
  const unavailable = { ok: false, kind: 'unavailable' };

  it("shows a delegate's pages by that computer's own ids, or says they are unavailable without asking", async () => {
    const page = (channel: string): unknown =>
      channel === PAGE
        ? {
            ok: true,
            value: { messages: [], totalMessages: 0, transcriptRevision: 7 },
          }
        : undefined;
    const mac = await pairedMac(['delegationPages'], page);
    expect(await mac.delegates.delegationPage(delegate, signal)).toEqual({
      ok: true,
      value: { rows: [], transcriptRevision: 7 },
    });
    const target: unknown = expect.objectContaining({
      chatId: 'chat-1',
      delegationId: 'deleg-1',
    });
    expect(mac.sent(PAGE, CONTENT)).toEqual([
      [MAC, PAGE, [expect.objectContaining({ ...there, target })]],
    ]);
    const otherChat = {
      ...delegate,
      target: { ...delegate.target, chatId: onMac('chat-2') },
    };
    expect(await mac.delegates.delegationPage(otherChat, signal)).toEqual(
      unavailable,
    );
    expect(mac.sent(PAGE, CONTENT)).toHaveLength(1);

    const older = await pairedMac(['composer'], page);
    expect(await older.delegates.delegationPage(delegate, signal)).toEqual(
      unavailable,
    );
    expect(older.sent(PAGE, CONTENT)).toEqual([]);

    const late = await pairedMac(
      [],
      (channel) => {
        if (channel !== PAGE) return undefined;
        late.connect(['composer']);
        throw new Error('Error invoking remote method: refused');
      },
      true,
    );
    expect(await late.delegates.delegationPage(delegate, signal)).toEqual(
      unavailable,
    );
    expect(late.sent(PAGE)).toHaveLength(1);
  });

  it('refuses a reply larger than that computer can send, and takes one at the limit', async () => {
    let reply: unknown;
    const { core, delegates } = await pairedMac(
      ['delegationPages', 'workflowAgentTranscripts', 'toolOutput', 'images'],
      () => reply,
    );
    const field = {
      ...delegate,
      messageId: 'message-1',
      blockOrdinal: 0,
      field: 'output' as const,
      offset: 0,
      limit: 65_536,
    };
    const readField = (text: string): Promise<unknown> => {
      const value = { text, nextOffset: 65_536, byteLength: 70_000 };
      reply = { ok: true, value };
      return delegates.content(field, signal);
    };
    expect(
      await readField(`${'x'.repeat(65_536 - 13)}Kept on this computer.`),
    ).toMatchObject({ ok: true });
    expect(await readField('x'.repeat(65_536 + 23))).toEqual({
      ok: false,
      kind: 'failed',
    });

    const readTranscript = (answer: object): Promise<unknown> => {
      reply = answer;
      return core.readChatWorkflowAgentTranscript(chat, 'wf_abc123', 'a1');
    };
    const lines = ['x'.repeat(4 * 1024 * 1024), 'y'.repeat(4 * 1024 * 1024)];
    const tooLarge = { lines: [], tooLarge: true };
    expect(await readTranscript({ lines })).toEqual({ lines });
    expect(await readTranscript({ lines: [...lines, 'z'] })).toEqual({
      lines: [],
    });
    expect(await readTranscript(tooLarge)).toEqual(tooLarge);

    const sha256 = 'a'.repeat(64);
    const readToolOutput = (text: string): Promise<unknown> => {
      reply = { text, byteLength: 100_000, nextOffset: 4096 };
      return core.readToolOutput(chat, {
        messageId: 'message-1',
        toolUseId: 'tool-1',
        requestId: 'request-1',
        reference: {
          version: 1,
          artifactId: `sha256-v1-${sha256}`,
          byteLength: 100_000,
          sha256,
          encoding: 'utf-8',
          mediaType: 'text/plain',
        },
        offset: 0,
        limit: 4096,
      });
    };
    expect(await readToolOutput('x'.repeat(4096))).toMatchObject({
      byteLength: 100_000,
    });
    await expect(readToolOutput('x'.repeat(4097))).rejects.toThrow();

    const readImage = (dataUrl: string): Promise<unknown> => {
      reply = { dataUrl };
      return core.readImageBlock(chat, 'message-1', 0);
    };
    const largest = `data:image/png;base64,${'A'.repeat(4 * Math.ceil((5 * 1024 * 1024) / 3))}`;
    expect(await readImage(largest)).toBe(largest);
    expect(await readImage(`${largest}${'A'.repeat(64)}`)).toBeNull();
  });

  const output = {
    status: 'ok',
    lines: ['deploy token [secret:API_TOKEN]'],
    nextOffset: 31,
    reset: false,
    truncated: false,
    done: true,
  };
  const nothing = { lines: [], truncated: false, unavailable: true };

  it("shows a task's output by its ids alone, trying its second id, and nothing where there is none", async () => {
    let known = 'receipt-1';
    const mac = await pairedMac(['backgroundOutput'], (_channel, args) =>
      Reflect.get(Object(args[0]), 'taskId') === known
        ? { ...output, outputFile: '/Users/sam/.claude/tasks/task-1' }
        : { status: 'not_found' },
    );
    const { outputs, core } = mac;
    const ids = ['task-1', 'receipt-1'];
    expect(await outputs.readPairedBackgroundOutput(chat, ids)).toEqual({
      lines: output.lines,
      truncated: false,
    });
    expect(mac.sent(OUTPUT)).toEqual(
      ids.map((taskId) => [MAC, OUTPUT, [{ ...there, taskId }]]),
    );
    expect(await core.readTaskOutput(chat, 'receipt-1')).toEqual(output);
    known = '';
    expect(await outputs.readPairedBackgroundOutput(chat, ids)).toEqual(
      nothing,
    );
    const generations = [
      {},
      { taskId: 'task-1' },
      { taskId: 'task-1', outputTaskId: 'receipt-1' },
    ].map((row) => outputs.pairedOutputGeneration(row));
    expect(new Set(generations).size).toBe(3);

    const older = await pairedMac(['activityReads'], () => output);
    await expect(
      older.outputs.readPairedBackgroundOutput(chat, ['task-1']),
    ).rejects.toThrow();
    expect(older.sent(OUTPUT)).toEqual([]);
  });

  it('shows no output from a reply that is malformed or too large', async () => {
    let reply: unknown;
    const { outputs } = await pairedMac(['backgroundOutput'], () => reply);
    for (const fields of [
      { lines: Array.from({ length: 2_001 }, () => 'x') },
      { lines: ['x'.repeat(700_000), 'y'.repeat(400_000)] },
      { lines: ['é'.repeat(600_000)] },
      { lines: [7] },
      { nextOffset: -1 },
      { done: undefined },
    ]) {
      reply = { ...output, ...fields };
      expect(
        await outputs.readPairedBackgroundOutput(chat, ['task-1']),
      ).toEqual(nothing);
    }
  });

  it('asks to update a computer on an older version, never a Windows one that cannot show output yet', async () => {
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { useRemoteControlStore } =
      await import('../../renderer/src/stores/remoteControlStore');
    const { PairedActivityUpdateNotice, PairedOutputUnavailableNotice } =
      await import('../../renderer/src/components/activity/PairedActivityUpdateNotice');
    const { hosts } = useRemoteControlStore.getInitialState().state;
    const shown = (
      notice: typeof PairedOutputUnavailableNotice,
      platform: string,
    ): string => {
      const host = { deviceId: MAC, name: 'Studio PC', platform };
      Reflect.apply(hosts.splice, hosts, [0, hosts.length, host]);
      return renderToStaticMarkup(
        createElement(notice, { projectId: chat.projectId }),
      );
    };
    try {
      const windows = shown(PairedOutputUnavailableNotice, 'win32');
      expect(windows).toContain('Studio PC');
      expect(windows).toContain('show background output here yet');
      expect(windows).not.toContain('Update');
      for (const older of [
        shown(PairedOutputUnavailableNotice, 'darwin'),
        shown(PairedActivityUpdateNotice, 'win32'),
      ])
        expect(older).toContain('to see this here');
    } finally {
      hosts.splice(0, hosts.length);
    }
  });

  it("keeps a delegate's card: read there only when streamed, and still a card once settled with no route", async () => {
    const { pairedDelegateCardSource } =
      await import('../../renderer/src/components/chat/paired-delegate-read-source');
    const { scope } = delegate;
    for (const [paired, store, source] of [
      [true, 'chat-stream-v2', { scope }],
      [true, 'chat-log-v1', null],
      [true, undefined, null],
      [false, 'chat-stream-v2', null],
    ] as const)
      expect(pairedDelegateCardSource({ scope }, paired, store)).toEqual(
        source,
      );

    const { sanitizePairedMessage } =
      await import('../../renderer/src/stores/chat/paired-computer/translate');
    const model = 'claude-sonnet-4-6';
    const card = {
      type: 'delegated_agent_call',
      agentBlockId: 'agent-block-1',
      delegationId: 'deleg-1',
      runGeneration: 1,
      sequence: 2,
      parentHarnessId: 'claude',
      parentTurnId: 'turn-1',
      parentToolCallId: 'tool-1',
      createdAt: 1_786_104_000_000,
      selectedModelId: model,
      runtimeModelId: model,
      targetHarnessId: 'claude',
      description: 'Review the diff',
      prompt: 'Review the diff',
      executionMode: 'foreground',
      transcriptStore: 'chat-stream-v2',
      status: 'completed',
      finalText: 'Done',
      outputTruncated: false,
    };
    expect(
      Reflect.apply(sanitizePairedMessage, undefined, [
        MAC,
        {
          id: 'message-1',
          role: 'assistant',
          timestamp: 1_786_104_000_000,
          blocks: [card],
        },
      ]),
    ).toMatchObject({
      blocks: [
        {
          type: 'delegated_agent_call',
          status: 'completed',
          routeSnapshot: {
            selectedModelId: model,
            runtimeModelId: model,
            harnessId: 'claude',
          },
        },
      ],
    });
  });
});

it('shows a finished workflow run after its first read failed, and stops asking for one that keeps failing', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const completed = {
    runId: 'wf_recover',
    status: 'completed',
    workflowName: 'Recovered run',
    phases: [],
    agents: [],
  };
  const reads: string[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      api: {
        activity: {
          readWorkflowRun: ({ runId }: { runId: string }): Promise<unknown> => {
            reads.push(runId);
            return runId === completed.runId && reads.length > 1
              ? Promise.resolve(completed)
              : Promise.reject(new Error('Unavailable'));
          },
        },
      },
      setTimeout,
      clearTimeout,
    },
  });
  const { useActivityStore } = await loadStores();
  const {
    WORKFLOW_RUN_POLL_INTERVAL_MS: poll,
    acquireWorkflowRun,
    getWorkflowRunEntry,
    resetWorkflowRunCacheForTests,
  } = await import('../../renderer/src/components/subagents/workflow-run-cache');
  jest.useFakeTimers();
  resetWorkflowRunCacheForTests();
  useActivityStore.setState({ bgProcesses: {} });
  const failed = {
    loaded: true,
    state: null,
    failed: true,
    status: 'interrupted',
  };
  const releases: (() => void)[] = [];
  const watch = (runId: string): (() => unknown) => {
    const target = { runId, transcriptDir: `/tmp/${runId}` };
    releases.push(acquireWorkflowRun(target));
    return () => getWorkflowRunEntry(target);
  };
  try {
    const recovering = watch(completed.runId);
    await jest.advanceTimersByTimeAsync(0);
    expect(recovering()).toEqual(failed);
    await jest.advanceTimersByTimeAsync(poll * 11);
    expect(recovering()).toEqual({
      loaded: true,
      state: completed,
      failed: false,
      status: 'completed',
    });
    expect(reads).toHaveLength(2);
    const failing = watch('wf_failing');
    await jest.advanceTimersByTimeAsync(poll * 30);
    expect(failing()).toEqual(failed);
    expect(reads.filter((runId) => runId === 'wf_failing')).toHaveLength(4);
  } finally {
    for (const release of releases) release();
    resetWorkflowRunCacheForTests();
    jest.useRealTimers();
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

(POSIX ? describe : describe.skip)(
  'a Git command that overruns or fails partway',
  () => {
    const { execFile: realExecFile } =
      jest.requireActual<typeof childProcess>('node:child_process');
    const execFile = jest.mocked(childProcess.execFile);
    const sh = (value: string): string => JSON.stringify(value);
    let dir: string;
    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), 'git-cut-short-')));
    });
    afterEach(() => {
      execFile.mockReset().mockImplementation(realExecFile);
      rmSync(dir, { recursive: true, force: true });
    });
    const waitUntil = async (
      done: () => boolean,
      ms = 15_000,
    ): Promise<void> => {
      for (let waited = 0; waited < ms && !done(); waited += 50)
        await delay(50);
    };
    const settlesWithin = (
      run: Promise<unknown>,
      ms: number,
    ): Promise<boolean> =>
      Promise.race([refusal(() => run).then(() => true), delay(ms, false)]);
    function checkout(name = 'repo'): string {
      const repo = join(dir, name);
      mkdirSync(repo);
      git(repo, ['init', '-q']);
      git(repo, ['config', 'worktree.useRelativePaths', 'false']);
      writeFileSync(join(repo, 'a.txt'), 'a\n');
      git(repo, ['add', '.']);
      git(repo, [
        ...['-c', 'user.name=t', '-c', 'user.email=t@t'],
        ...['commit', '-qm', 'a'],
      ]);
      return repo;
    }
    const whenGitScans = (repo: string, script: string): void => {
      const hook = join(repo, '.git', 'fsmonitor-hook');
      writeFileSync(hook, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      git(repo, ['config', 'core.fsmonitor', hook]);
    };
    const linkIn = (path: string): string =>
      readFileSync(path, 'utf8')
        .replace(/^gitdir: /, '')
        .replace(/\n$/, '');
    const adminOf = (worktree: string): string =>
      resolve(realpathSync(worktree), linkIn(join(worktree, '.git')));
    const registeredAt = (worktree: string): boolean => {
      try {
        const admin = adminOf(worktree);
        const backlink = resolve(admin, linkIn(join(admin, 'gitdir')));
        return realpathSync(backlink) === realpathSync(join(worktree, '.git'));
      } catch {
        return false;
      }
    };

    async function whileGitScans(
      seconds: number,
      read: (repo: string, signal: AbortSignal) => Promise<unknown>,
      body: (run: {
        controller: AbortController;
        reading: Promise<unknown>;
        gitPid: number;
      }) => Promise<void>,
    ): Promise<void> {
      const repo = checkout();
      const pidFile = join(dir, 'hook.pid');
      writeFileSync(pidFile, '');
      whenGitScans(
        repo,
        `echo $$ > ${sh(pidFile)}\nexec /bin/sleep ${String(seconds)}`,
      );
      const controller = new AbortController();
      const reading = read(repo, controller.signal);
      reading.catch(() => undefined);
      const hookPid = (): string => readFileSync(pidFile, 'utf8').trim();
      try {
        await waitUntil(() => hookPid() !== '', 10_000);
        const ps = ['-o', 'ppid=', '-p', hookPid()];
        const gitPid = Number(
          execFileSync('/bin/ps', ps, { encoding: 'utf8' }),
        );
        expect(gitPid).toBeGreaterThan(0);
        await body({ controller, reading, gitPid });
      } finally {
        controller.abort();
        await refusal(() => reading);
      }
    }

    it('signals no other process when Git exited before its helpers were listed', async () => {
      const bystander = realExecFile('/bin/sleep', ['30'], () => undefined);
      const kill = jest.spyOn(process, 'kill');
      const read = (repo: string, signal: AbortSignal): Promise<unknown> =>
        gitChangeSetReads(repo, signal).read({
          kind: 'diff-name-status',
          range: { kind: 'worktree', base: 'HEAD' },
        });
      try {
        await whileGitScans(1.5, read, async (run) => {
          const listed = Promise.withResolvers<void>();
          execFile.mockImplementationOnce((_file, _args, _options, callback) =>
            realExecFile('/bin/sleep', ['3'], () => {
              const row = `${bystander.pid} ${run.gitPid} Thu Jan  1 00:00:00 1970\n`;
              callback?.(null, row, '');
              listed.resolve();
            }),
          );
          run.controller.abort();
          await listed.promise;
          expect(kill).not.toHaveBeenCalledWith(
            bystander.pid,
            expect.anything(),
          );
          expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
          await expect(run.reading).rejects.toThrow();
        });
      } finally {
        kill.mockRestore();
        bystander.kill();
      }
    }, 30_000);

    it('never reports a timed-out read as a success, even when Git finished while its helpers were listed', async () => {
      let listing: childProcess.ChildProcess | undefined;
      const read = (repo: string, signal: AbortSignal): Promise<unknown> =>
        listUntrackedFilesStrict(repo, { timeoutMs: 1_500, signal });
      const started = Date.now();
      try {
        await whileGitScans(3, read, async ({ reading }) => {
          execFile.mockImplementation((file, args, options, callback) => {
            if (file !== '/bin/ps' || args?.[0] !== '-A')
              return realExecFile(file, args, options, callback);
            listing = realExecFile('/bin/sleep', ['10'], () =>
              callback?.(null, '', ''),
            );
            return listing;
          });
          expect(await settlesWithin(reading, 8_000)).toBe(true);
          expect(Date.now() - started).toBeGreaterThanOrEqual(3_000);
          expect(listing?.exitCode).toBeNull();
          await expect(reading).rejects.toMatchObject({
            killed: true,
            signal: 'SIGTERM',
            code: null,
          });
        });
      } finally {
        listing?.kill();
      }
    }, 30_000);

    function holdWalkAfterTimer(
      ms: number,
      afterMs: number,
    ): { held: () => boolean; release: () => void } {
      const realSetTimeout = globalThis.setTimeout;
      let fired = false;
      let listing: childProcess.ChildProcess | undefined;
      const timer = jest
        .spyOn(globalThis, 'setTimeout')
        .mockImplementation((callback: () => void, delayMs?: number) => {
          if (delayMs !== ms) return realSetTimeout(callback, delayMs);
          timer.mockRestore();
          const fire = (): void => {
            fired = true;
            callback();
          };
          if (afterMs > 0) return realSetTimeout(fire, afterMs);
          queueMicrotask(fire);
          return realSetTimeout(() => undefined, 0);
        });
      execFile.mockImplementation((file, args, options, callback) => {
        if (!fired || listing || file !== '/bin/ps' || args?.[0] !== '-A')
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

    interface Move {
      repo: string;
      from: string;
      to: string;
    }
    function worktreeToMove(relativeLinks = false): Move {
      const repo = checkout();
      const at = { repo, from: join(dir, 'from'), to: join(dir, 'to') };
      if (relativeLinks) {
        git(repo, ['config', 'worktree.useRelativePaths', 'true']);
        mkdirSync(join(dir, 'real', 'a'), { recursive: true });
        symlinkSync(join(dir, 'real', 'a'), join(dir, 'link'));
        at.to = join(dir, 'link', 'to');
      }
      git(repo, ['worktree', 'add', '-q', at.from, '-b', 'moving']);
      expect(isAbsolute(linkIn(join(at.from, '.git')))).toBe(!relativeLinks);
      writeFileSync(join(at.from, 'uncommitted.txt'), 'keep\n');
      return at;
    }
    const moveCutShort = (
      { repo, from, to }: Move,
      { into = to, then = '' } = {},
    ): Promise<unknown> => {
      whenGitScans(
        repo,
        `[ -d ${sh(from)} ] && /bin/mv ${sh(from)} ${sh(into)}${then && ` && ${then}`}\nexit 1`,
      );
      return refusal(() => moveWorktree(repo, from, to));
    };
    const kept = (worktree: string): string =>
      readFileSync(join(worktree, 'uncommitted.txt'), 'utf8');

    it('keeps a move Git finished during the timeout, and one it left half linked, with uncommitted work', async () => {
      const at = worktreeToMove(true);
      whenGitScans(at.repo, '/bin/sleep 1\nexit 1');
      const walk = holdWalkAfterTimer(WORKTREE_GIT_TIMEOUT_MS, 200);
      const moving = refusal(() => moveWorktree(at.repo, at.from, at.to));
      try {
        await waitUntil(() => !existsSync(at.from) && registeredAt(at.to));
        expect(registeredAt(at.to)).toBe(true);
        expect(walk.held()).toBe(true);
      } finally {
        walk.release();
      }
      expect(await moving).toBe('answered');
      expect(kept(at.to)).toBe('keep\n');

      const back = { ...at, from: at.to, to: join(dir, 'link', 'again') };
      expect(await moveCutShort(back)).toBe('answered');
      expect(git(back.to, ['status', '--porcelain'])).toContain(
        'uncommitted.txt',
      );
    }, 30_000);

    it('links only the worktree it moved: no file behind a link, and no other repository, is written', async () => {
      const at = worktreeToMove();
      const admin = adminOf(at.from);
      const shared = join(dir, 'shared');
      git(at.repo, ['worktree', 'add', '-q', shared, '-b', 'stale']);
      rmSync(shared, { recursive: true });
      git(checkout('other'), ['worktree', 'add', '-q', shared, '-b', 'theirs']);
      const theirs = readFileSync(join(shared, '.git'));
      const sentinel = join(dir, 'sentinel');
      writeFileSync(sentinel, 'sentinel\n');
      const then = `/bin/ln -sf ${sh(sentinel)} ${sh(join(admin, 'gitdir'))}`;
      expect(await moveCutShort(at, { then })).toBe('answered');
      expect(registeredAt(at.to)).toBe(true);
      expect(readFileSync(sentinel, 'utf8')).toBe('sentinel\n');
      expect(readFileSync(join(shared, '.git'))).toEqual(theirs);
      expect(registeredAt(shared)).toBe(true);
      expect(
        [...readdirSync(at.to), ...readdirSync(admin)].filter((name) =>
          name.includes('.canopy-'),
        ),
      ).toEqual([]);
    }, 30_000);

    it('refuses a failed move whose folder now names another worktree, changing nothing', async () => {
      const at = worktreeToMove();
      const other = join(dir, 'other');
      git(at.repo, ['worktree', 'add', '-q', other, '-b', 'other']);
      const then = `/bin/cp ${sh(join(other, '.git'))} ${sh(join(at.to, '.git'))}`;
      expect(await moveCutShort(at, { then })).toBeInstanceOf(Error);
      expect(kept(at.to)).toBe('keep\n');
      expect(registeredAt(other)).toBe(true);
    }, 30_000);

    it('never takes a folder that was there before the move for the moved one', async () => {
      const at = worktreeToMove();
      execFileSync('/bin/cp', ['-R', at.from, at.to]);
      const into = join(dir, 'elsewhere');
      expect(await moveCutShort(at, { into })).toBeInstanceOf(Error);
      expect(registeredAt(at.to)).toBe(false);
      expect(kept(into)).toBe('keep\n');
    }, 30_000);

    const unblockFifo = (path: string): void => {
      try {
        closeSync(
          openSync(path, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK),
        );
      } catch (error) {
        expect(error).toHaveProperty(
          'code',
          expect.stringMatching(/^(ENXIO|ENOENT)$/),
        );
      }
    };
    const makeFifo = (path: string): void => {
      execFileSync('mkfifo', [path]);
    };

    it.each<[string, (path: string) => void]>([
      ['is missing', (): void => undefined],
      ['is no pointer', (path): void => writeFileSync(path, 'not a pointer\n')],
      ['is a FIFO', makeFifo],
    ])(
      'refuses at once to move a folder whose .git %s',
      async (_label, makeDotGit) => {
        const repo = checkout();
        const from = join(dir, 'not-a-checkout');
        mkdirSync(from);
        makeDotGit(join(from, '.git'));
        const moving = moveWorktree(repo, from, join(dir, 'to'));
        moving.catch(() => undefined);
        try {
          expect(await settlesWithin(moving, 5_000)).toBe(true);
          await expect(moving).rejects.toThrow(
            '.git pointer could not be read',
          );
          expect(existsSync(from)).toBe(true);
          expect(existsSync(join(dir, 'to'))).toBe(false);
        } finally {
          unblockFifo(join(from, '.git'));
        }
      },
      30_000,
    );

    it('settles a removal whose .git is not a readable pointer file (a FIFO) long before its deadline', async () => {
      const repo = checkout();
      const folder = join(dir, 'fifo');
      mkdirSync(folder);
      makeFifo(join(folder, '.git'));
      const removing = removeWorktree(repo, folder);
      removing.catch(() => undefined);
      try {
        expect(await settlesWithin(removing, 10_000)).toBe(true);
        await expect(removing).rejects.toThrow();
        expect(existsSync(folder)).toBe(true);
      } finally {
        unblockFifo(join(folder, '.git'));
        await refusal(() => removing);
      }
    }, 30_000);

    it('reports a timed-out removal while Git still lists the worktree', async () => {
      const repo = checkout();
      const folder = join(dir, 'removed\nnewline');
      git(repo, ['worktree', 'add', '-q', folder, '-b', 'stuck']);
      const admin = adminOf(folder);
      chmodSync(admin, 0o555);
      const walk = holdWalkAfterTimer(getWorktreeDeleteTimeoutMs(), 0);
      const removing = refusal(() => removeWorktree(repo, folder));
      try {
        await waitUntil(() => !existsSync(folder) && walk.held());
        await delay(1_000);
        walk.release();
        expect(await removing).toMatchObject({ killed: true });
        expect(existsSync(folder)).toBe(false);
        expect(
          git(repo, ['worktree', 'list', '--porcelain', '-z']).split('\0'),
        ).toContainEqual(expect.stringMatching(/removed\nnewline$/));
      } finally {
        walk.release();
        chmodSync(admin, 0o755);
      }
    }, 30_000);
  },
);

const single = { projectId: SINGLE_WS, worktreeId: WORKTREE };

describe("a file's changes, asked for by another computer", () => {
  let restoreRoute: () => void;
  beforeAll(() => {
    restoreRoute = routeToUnservingDaemon();
  });
  afterAll(() => restoreRoute());

  it('never show a file Git ignores, however its path is written, while this computer sees it', async () => {
    const worktree = fixture.worktreePath(SINGLE_WS);
    const inWorktree = (name: string): string => join(worktree, name);
    const literal = (...args: string[]): string =>
      git(worktree, ['--literal-pathspecs', ...args]);
    const exclude = resolve(
      worktree,
      git(worktree, ['rev-parse', '--git-path', 'info/exclude']),
    );
    const excluded = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
    const head = git(worktree, ['rev-parse', 'HEAD']);
    const index = resolve(
      worktree,
      git(worktree, ['rev-parse', '--git-path', 'index']),
    );
    const staged = readFileSync(index);
    const diff = (
      filePath: string,
      event?: unknown,
      source = 'uncommitted',
    ): Promise<unknown> =>
      call(
        IPC_CHANNELS.activityFileDiff,
        { ...single, filePath, source },
        event,
      );
    const refusedRemotely = async (
      filePath: string,
      source?: string,
    ): Promise<unknown> => {
      const error = await refusal(() => diff(filePath, remoteEvent, source));
      const { message } = toIpcRejection(IPC_CHANNELS.activityFileDiff, error);
      const converted: unknown = JSON.parse(message);
      return Reflect.get(Object(converted), 'appError');
    };
    const seenByBoth = async (filePath: string): Promise<unknown> => {
      const here = await diff(filePath);
      expect(await diff(filePath, remoteEvent)).toEqual(here);
      return here;
    };
    const bracketed = 'secret[1].env';
    try {
      writeFileSync(
        exclude,
        `${excluded}\n/.env\n!/.env/\n/secret\\[1\\].env\n`,
      );
      writeFileSync(inWorktree('.env'), 'API_KEY=local-only\n');
      writeFileSync(inWorktree('secret1.env'), 'tracked\n');
      git(worktree, ['add', 'secret1.env']);
      writeFileSync(inWorktree(bracketed), 'API_KEY=glob\n');
      expect(await diff('.env')).toMatchObject({
        newValue: 'API_KEY=local-only\n',
      });
      for (const hidden of [
        ...['.env', '.env/', './.env', '.env/.', '.env/./', './.env/.'],
        ...['.env\\', bracketed],
      ])
        expect([hidden, await refusedRemotely(hidden)]).toMatchObject([
          hidden,
          { code: 'input.not_accepted' },
        ]);
      expect(await refusedRemotely('.env', 'committed')).toMatchObject({
        code: 'input.not_accepted',
      });
      for (const name of ['.env', bracketed])
        expect(await workingTreeIgnoreState(worktree, name)).toBe('withheld');

      await seenByBoth('untracked.txt');
      for (const shown of ['nested/src/a.ts', 'app/[id]/page.tsx']) {
        mkdirSync(join(worktree, shown, '..'), { recursive: true });
        writeFileSync(inWorktree(shown), 'shown\n');
        expect(await seenByBoth(shown)).toMatchObject({ newValue: 'shown\n' });
      }

      writeFileSync(inWorktree('keep.txt'), 'API_KEY=recreated\n');
      literal('add', '-f', '--', bracketed);
      literal('commit', '-q', '-m', 'b', '--only', '--', bracketed);
      literal('rm', '--cached', '-q', '--', bracketed, 'edit.txt');
      writeFileSync(
        exclude,
        `${excluded}\n/keep.txt\n/edit.txt\n/secret\\[1\\].env\n`,
      );
      for (const untracked of ['keep.txt', 'edit.txt', bracketed])
        expect([untracked, await refusedRemotely(untracked)]).toMatchObject([
          untracked,
          {
            code: 'input.remote_ignored_file_refused',
            copy: { title: "This file isn't shown on another computer." },
          },
        ]);
    } finally {
      writeFileSync(exclude, excluded);
      git(worktree, ['reset', '-q', '--soft', head]);
      writeFileSync(index, staged);
      for (const name of [
        ...['.env', 'secret1.env', bracketed, 'keep.txt', 'nested', 'app'],
      ])
        rmSync(inWorktree(name), { recursive: true, force: true });
    }
  });
});

it('refuses a diff revision it does not serve, and a diff with no base, as unavailable', async () => {
  const runtime = createDesktopRuntime();
  const diff = (extra: Record<string, unknown>): Promise<unknown> =>
    runtime.query(
      'worker.git.diff.get',
      {
        scope: { workspaceId: SINGLE_WS, worktreeId: WORKTREE },
        repoId: WORKSPACE_ROOT_REPO_ID,
        head: 'WORKTREE',
        ...extra,
      },
      {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-web-contents:1',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['worker.git.read'],
        },
      },
    );
  const kind = 'capability_unavailable';
  try {
    expect(await diff({ base: 'HEAD' })).toMatchObject({ truncated: false });
    await expect(diff({ base: 'HEAD', revision: 2 })).rejects.toMatchObject({
      payload: { kind, details: { unsupported: ['revision'] } },
    });
    await expect(diff({})).rejects.toMatchObject({ payload: { kind } });
  } finally {
    await runtime.shutdown();
  }
});

(POSIX ? describe : describe.skip)(
  'through the real background service',
  () => {
    const ownerSecret = Buffer.alloc(32, 0x42);
    const previousClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const lifetime = createElectronDaemonCallerLifetime();
    const event = { sender: new FakeSender(1) };
    let claudeDir: string;
    let daemon: RunningCanopyDaemon | undefined;
    let client: ElectronDaemonClient;
    let authorityId: string;
    let plain: (typeof mockHandlers extends Map<string, infer H> ? H : never) &
      object;

    beforeAll(async () => {
      const registered = mockHandlers.get(IPC_CHANNELS.activityChangedFiles);
      if (!registered) throw new Error('Changed files was not registered');
      plain = registered;
      claudeDir = join(fixture.dir, 'claude-daemon');
      process.env.CLAUDE_CONFIG_DIR = claudeDir;
      chmodSync(fixture.dataDir, 0o700);
      ({ authorityId } = await deriveLocalAuthorityIdentity(
        { brandId: 'canopy', dataRoot: fixture.dataDir },
        hostLocalAuthorityObservation(),
      ));
      daemon = await startCanopyDaemon({
        dataRoot: fixture.dataDir,
        runtimeMode: 'dev',
        buildVersion: 'test',
        brandId: 'canopy',
        secureDataRoot: join(fixture.dir, 'secure'),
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
      const { endpoint, tokenRef } = daemon.descriptor;
      const secret = readFileSync(tokenRef, 'utf8');
      client = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: endpoint.path,
          auth: { secret, dataRootHash },
        },
        clientName: 'activity-golden',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
        desktopPeerProof: (connectionId: string): string =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
      });
      await client.instruction('core.client.lease.acquire', {
        clientInstanceId: 'electron-main:worktree-activity',
        interfaceKind: 'desktop',
        label: 'Activity',
        interactive: true,
        foreground: true,
        renewalIntervalMs: 15_000,
        _meta: { idempotencyKey: 'activity-golden-lease' },
      });
    }, 60_000);
    afterAll(async () => {
      lifetime.disposeAll();
      await client.close();
      await daemon?.stop('test');
      if (previousClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousClaudeDir;
    });

    const hostOf = (
      served: DaemonGitQueryClient,
    ): DesktopDaemonGitRouteHost => ({
      hostContext: () => Promise.resolve({ authorityId }),
      connections: () => ({ get: () => Promise.resolve({ client: served }) }),
      reachability: { isLatched: () => false, noteFallback: jest.fn() },
      lifetime,
      record: jest.fn(),
    });
    async function changedFilesBy(
      route: DaemonGitRoute,
      body: (listed: (request: unknown) => Promise<unknown>) => Promise<void>,
    ): Promise<void> {
      const routed = registerActivityGoldenHandlers(route);
      try {
        await body((request) =>
          call(IPC_CHANNELS.activityChangedFiles, request, event),
        );
      } finally {
        await routed.shutdown();
      }
    }
    const inProcess = async (request: unknown): Promise<unknown> =>
      plain({}, request);

    it('lists changed files itself for any checkout the service must not read', async () => {
      const rewrite =
        (
          name: string,
          edit: (document: Record<string, unknown>) => unknown,
        ): (() => () => void) =>
        () => {
          const path = join(fixture.dataDir, 'workspaces', name);
          const before = readFileSync(path, 'utf8');
          const document: unknown = JSON.parse(before);
          writeFileSync(
            path,
            JSON.stringify(edit(Object.assign({}, document))),
          );
          return () => writeFileSync(path, before);
        };
      const types = new Map(
        listRegisteredWorkspaceIds().flatMap(
          (id): [string, WorkspaceType][] => {
            const type = getWorkspaceType(id);
            return type === null ? [] : [[id, type]];
          },
        ),
      );
      const coworkHome = (): (() => void) => {
        const home = getCoworkWorkspaceRootDir(SINGLE_WS);
        expect(existsSync(home)).toBe(false);
        mkdirSync(home, { recursive: true });
        git(home, ['init', '-q', '-b', 'main']);
        git(home, [
          ...['-c', 'user.name=Golden', '-c', 'user.email=golden@example.com'],
          ...['commit', '-q', '--allow-empty', '-m', 'home'],
        ]);
        writeFileSync(join(home, 'cowork.txt'), 'cowork\n');
        registerWorkspaceTypes(new Map([...types, [SINGLE_WS, 'cowork']]));
        return () => {
          registerWorkspaceTypes(types);
          rmSync(home, { recursive: true, force: true });
        };
      };
      const reviewKey = buildCodeReviewScopeKey(SINGLE_WS, WORKTREE);
      const codeReview = async (): Promise<() => void> => {
        const registry = getCodeReviewRegistryFilePath();
        const before = existsSync(registry) ? readFileSync(registry) : null;
        await registerCodeReviewTarget(reviewKey, single);
        return () =>
          before === null
            ? rmSync(registry, { force: true })
            : writeFileSync(registry, before);
      };
      const member = join(fixture.worktreePath(MULTI_WS), 'repos', 'tools_v2');
      const unservedMember = (): (() => void) => {
        mkdirSync(member);
        writeFileSync(join(member, 'tool.txt'), 'tool\n');
        return () => rmSync(member, { recursive: true, force: true });
      };
      const twice = (value: unknown): unknown[] => [value, value].flat();
      const cases: [
        string,
        unknown,
        () => (() => void) | Promise<() => void>,
        string?,
      ][] = [
        [
          'a worktree listed twice',
          single,
          rewrite(`${SINGLE_WS}/worktrees.json`, (list) => ({
            ...list,
            worktrees: twice(list.worktrees),
          })),
        ],
        [
          'a workspace indexed twice',
          single,
          rewrite('index.json', (index) => ({
            ...index,
            workspaces: twice(index.workspaces),
          })),
        ],
        [
          'a manifest of another authority',
          single,
          rewrite(`${SINGLE_WS}/workspace.json`, (manifest) => ({
            ...manifest,
            authorityId: 'another-authority',
          })),
        ],
        ['a cowork workspace', single, coworkHome, 'cowork.txt'],
        [
          'the standalone chat',
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: SINGLE_WS },
          coworkHome,
          'cowork.txt',
        ],
        [
          'a code review',
          { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: reviewKey },
          codeReview,
          'uncommitted-edit.txt',
        ],
        [
          'a member repository it does not know',
          { projectId: MULTI_WS, worktreeId: diffGoldenWorktreeUuid(MULTI_WS) },
          unservedMember,
        ],
      ];
      const asked = jest.spyOn(client, 'query');
      try {
        await changedFilesBy(
          createDesktopDaemonGitRoute(hostOf(client)),
          async (listed) => {
            for (const [label, request, setup, file] of cases) {
              const restore = await setup();
              try {
                asked.mockClear();
                const expected = await inProcess(request);
                if (file !== undefined)
                  expect(JSON.stringify(expected)).toContain(`"${file}"`);
                expect([label, await listed(request)]).toEqual([
                  label,
                  expected,
                ]);
                const about = asked.mock.calls.filter(
                  (query) =>
                    setup !== unservedMember ||
                    JSON.stringify(query).includes('tools_v2'),
                );
                expect([label, about]).toEqual([label, []]);
              } finally {
                restore();
              }
            }
          },
        );
        for (const platform of ['win32', null] as const) {
          const host = hostOf(client);
          const route = createReachableDaemonGitRoute({
            inputs: { ...host, repositoryPath: resolveRepository },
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
            record: jest.fn(),
            appVersion: undefined,
          });
          asked.mockClear();
          await changedFilesBy(route, async (listed) => {
            expect(await listed(single)).toEqual(await inProcess(single));
          });
          expect(asked.mock.calls.length > 0).toBe(platform !== null);
        }
      } finally {
        asked.mockRestore();
      }
    }, 60_000);

    it("lists changed files itself when an earlier build's service refuses the read, and reports this build's refusal", async () => {
      const root: unknown = JSON.parse(
        readFileSync(join(__dirname, '../../../../../package.json'), 'utf8'),
      );
      const earlier = String(Reflect.get(Object(root), 'version'));
      const current = getDesktopInstrumentationConfig().appVersion ?? '';
      expect(earlier).not.toBe(current);
      for (const buildVersion of [current, earlier]) {
        const reads: unknown[] = [];
        const real: DaemonGitQueryClient = client;
        const refusing: DaemonGitQueryClient = {
          signal: new AbortController().signal,
          identity: {
            runtimeId: 'runtime',
            daemonEpoch: `epoch-${buildVersion}`,
            buildVersion,
          },
          query: (name, params, options) => {
            if (name !== 'worker.git.diff.get')
              return real.query(name, params, options);
            reads.push(params);
            return Promise.reject(
              new CanopyOperationError({
                kind: 'invalid_argument',
                message: 'Refused.',
                retry: { kind: 'never' },
              }),
            );
          },
        };
        await changedFilesBy(
          createDesktopDaemonGitRoute(hostOf(refusing)),
          async (listed) => {
            if (buildVersion === earlier)
              expect(await listed(single)).toEqual(await inProcess(single));
            else
              await expect(listed(single)).rejects.toMatchObject({
                payload: { kind: 'invalid_argument', retry: { kind: 'never' } },
              });
          },
        );
        expect(reads).toContainEqual(
          expect.objectContaining({
            base: 'HEAD',
            head: 'WORKTREE',
            revision: 3,
          }),
        );
      }
    });

    describe("reads this computer's files and workflow runs", () => {
      let query: jest.SpiedFunction<ElectronDaemonClient['query']>;
      let inThisProcess: jest.SpyInstance[];
      let restoreRoute: () => void;
      const runDir = (runId: string): string =>
        join(claudeDir, 'projects', 'p', 's', 'subagents', 'workflows', runId);
      beforeEach(() => {
        query = jest.spyOn(client, 'query');
        restoreRoute = routeActivityTo(client, authorityId);
      });
      afterEach(() => {
        restoreRoute();
        for (const spy of inThisProcess) {
          expect(spy).not.toHaveBeenCalled();
          spy.mockRestore();
        }
        query.mockRestore();
      });

      it("answers a file's changes, a turn's changes and a workflow run as this process would, still hiding secrets", async () => {
        const worktree = fixture.worktreePath(SINGLE_WS);
        const [startTree, endTree] = ['HEAD~1^{tree}', 'HEAD^{tree}'].map(
          (tree) => git(worktree, ['rev-parse', tree]),
        );
        const filePath = git(worktree, [
          ...['diff', '--name-only', startTree, endTree],
        ]).split('\n')[0];
        const expected = {
          committed: await mainGit.getFileDiffCommitted(worktree, filePath),
          uncommitted: await mainGit.getFileDiffUncommitted(worktree, filePath),
          combined: await mainGit.getFileDiffCombined(worktree, filePath),
        };
        const turn = await mainGit.getFileDiffBetweenTrees(
          ...([worktree, filePath, startTree, endTree] as const),
        );
        const secretSafe = jest.spyOn(viewRedaction, 'secretSafeView');
        inThisProcess = [
          jest.spyOn(mainGit, 'getFileDiffCommitted'),
          jest.spyOn(mainGit, 'getFileDiffUncommitted'),
          jest.spyOn(mainGit, 'getFileDiffCombined'),
          jest.spyOn(mainGit, 'getFileDiffBetweenTrees'),
          jest.spyOn(workflowRunReader, 'readWorkflowArtifactFile'),
        ];
        try {
          for (const [source, diff] of Object.entries(expected)) {
            const request = { ...single, filePath, source };
            secretSafe.mockClear();
            expect(
              await call(IPC_CHANNELS.activityFileDiff, {
                ...request,
                repoId: 'unregistered-child',
              }),
            ).toEqual({ ...diff, filePath, source });
            expect(secretSafe).toHaveBeenCalledWith(
              expect.objectContaining({ paths: [join(worktree, filePath)] }),
            );
            expect(query.mock.calls.at(-1)?.[1]).not.toHaveProperty('repoId');
          }
          expect(
            await call(IPC_CHANNELS.activityTurnFileDiff, {
              ...single,
              ...{ filePath, startTree, endTree },
            }),
          ).toEqual({ ...turn, filePath });
        } finally {
          secretSafe.mockRestore();
        }
        const run = {
          runId: 'wf_golden',
          status: 'completed',
          workflowName: 'Golden Check',
        };
        const transcriptDir = runDir(run.runId);
        const states = join(transcriptDir, '..', '..', '..', 'workflows');
        mkdirSync(transcriptDir, { recursive: true });
        mkdirSync(states, { recursive: true });
        writeFileSync(join(states, `${run.runId}.json`), JSON.stringify(run));
        expect(
          await call(IPC_CHANNELS.activityReadWorkflowRun, {
            transcriptDir,
            runId: run.runId,
          }),
        ).toMatchObject(run);
        expect(new Set(query.mock.calls.map(([name]) => name))).toEqual(
          new Set([
            'core.worktree.activityFileDiff.get',
            'core.worktree.activityTurnFileDiff.get',
            'core.worktree.activityWorkflowRun.read',
          ]),
        );
      });

      it("answers a workflow agent's transcript whole or cut to its last 4 MiB or 20,000 lines, and only from the run", async () => {
        const transcriptDir = runDir('wf_transcript');
        mkdirSync(transcriptDir, { recursive: true });
        const say = (content: unknown, type = 'assistant'): string =>
          JSON.stringify({ type, message: { content } });
        const prompt = say(
          [{ type: 'text', text: '  Review the diff  ' }],
          'user',
        );
        const seed = (agentId: string, text: string): void =>
          writeFileSync(join(transcriptDir, `agent-${agentId}.jsonl`), text);
        const padding = Array.from({ length: 4_300 }, (_, i) =>
          say(`${String(i).padStart(6, '0')}${'x'.repeat(1_000)}`),
        );
        const many = Array.from({ length: 20_000 }, (_, i) => say(String(i)));
        seed('short', `${[prompt, '', say('ok "q"')].join('\r\n')}\n`);
        seed('big', `${[prompt, ...padding].join('\n')}\n`);
        seed('many', `${[prompt, ...many].join('\n')}\n`);
        seed('exact', `${[prompt, ...many.slice(1)].join('\n')}\n`);
        const cut =
          Buffer.byteLength(`${[prompt, ...padding].join('\n')}\n`) -
          4 * 1024 * 1024 -
          Buffer.byteLength(`${prompt}\n`);
        const padded = Buffer.byteLength(`${padding[0]}\n`);
        expect(cut % padded).not.toBe(0);
        const initialPrompt = 'Review the diff';
        const expected = {
          short: { lines: [prompt, say('ok "q"')], truncated: false },
          big: {
            lines: padding.slice(Math.ceil(cut / padded)),
            truncated: true,
          },
          many: { lines: many, truncated: true },
          exact: { lines: [prompt, ...many.slice(1)], truncated: false },
        };
        const read = (
          agentId: string,
          folder = transcriptDir,
        ): Promise<unknown> =>
          call(IPC_CHANNELS.activityReadWorkflowAgentTranscript, {
            transcriptDir: folder,
            agentId,
          });
        for (const [agentId, answer] of Object.entries(expected)) {
          const path = join(transcriptDir, `agent-${agentId}.jsonl`);
          expect(
            await workflowRunReader.readWorkflowAgentTranscript(path),
          ).toEqual({ ...answer, initialPrompt });
        }
        inThisProcess = [
          jest.spyOn(workflowRunReader, 'readWorkflowAgentTranscript'),
        ];
        for (const [agentId, answer] of Object.entries(expected))
          expect(await read(agentId)).toEqual({ ...answer, initialPrompt });

        const outside = join(fixture.dir, 'outside.jsonl');
        writeFileSync(outside, `${prompt}\n`);
        symlinkSync(outside, join(transcriptDir, 'agent-linked.jsonl'));
        execFileSync('mkfifo', [join(transcriptDir, 'agent-pipe.jsonl')]);
        for (const agentId of ['missing', 'pipe'])
          expect(await read(agentId)).toEqual({ lines: [], truncated: false });
        const linked = await refusal(() => read('linked'));
        expect(linked).toBeInstanceOf(Error);
        expect(
          JSON.stringify(describeError(linked, fixture.scrub)),
        ).not.toContain(initialPrompt);
        writeFileSync(
          join(transcriptDir, '..', 'agent-a1.jsonl'),
          `${prompt}\n`,
        );
        expect(await read('a1', join(transcriptDir, '..'))).toEqual({
          lines: [prompt],
          truncated: false,
          initialPrompt,
        });
        query.mockClear();
        expect(await read('../escape')).toEqual({ lines: [] });
        expect(query).not.toHaveBeenCalled();
      });
    });
  },
);

registerDaemonPathPreviewWaitSuite();
if (POSIX) {
  registerFileTreeWatchDaemonOwnerSuite((channel) => mockHandlers.get(channel));
  registerCheckoutReadsSuite();
}
