import { z } from 'zod';
import { installRoutedW5GoldenStore } from '../lib/__tests__/fixtures/w5-routed-golden-store';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  CanopyCallerDescriptor,
  CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { BrowserWindow } from 'electron';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as WorktreeDiscovery from '../ipc/worktree-discovery';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';

const mockSent: { channel: string; payload: unknown }[] = [];
jest.mock('../lib/window-send', () => ({
  sendToWindow: (_window: unknown, channel: string, payload: unknown): number =>
    mockSent.push({ channel, payload }),
}));
const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    name: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): typeof mockHandlers => mockHandlers.set(name, handler),
}));
jest.mock('../lib/workspace-worktree-runtime', () => ({
  startWorkspaceWorktreePostCreateSetup: jest.fn(),
  startWorkspaceRepoSetupAndDiscovery: jest.fn(),
  resolveWorkspaceWorktreeBranchName: jest.fn(() => Promise.resolve('task')),
}));
jest.mock('../lib/workspace-reference-repo', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../lib/workspace-reference-repo',
  ),
  requestRefresh: jest.fn(),
  startReferenceRepoStatusEvents: jest.fn(),
}));
jest.mock('../ipc/worktree-discovery', () => ({
  ...jest.requireActual<typeof WorktreeDiscovery>('../ipc/worktree-discovery'),
  triggerDiscovery: jest.fn(),
}));
jest.setTimeout(30_000);

import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/state-files';
import { CanopyOperationError } from '@canopy/core-runtime';
import * as daemonChatMigrate from '../canopy-runtime/daemon-chat-adhoc-migrate-route';
import { setChatScopeSplitRouteForTests } from '../canopy-runtime/daemon-chat-scope-split-route';
import * as daemonChatSessions from '../canopy-runtime/daemon-chat-sessions-route';
import * as daemonConnection from '../canopy-runtime/electron-daemon-connection';
import * as daemonGitEnvironment from '../canopy-runtime/daemon-git-environment';
import { markUnreachable } from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { registerDesktopDaemonWorktreeRepairRoute } from '../canopy-runtime/electron-daemon-worktree-repair-access';
import {
  registerDaemonWorktreeRepoMembershipRoute,
  createDaemonWorktreeRepoMembershipRoute,
  type DaemonWorktreeRepoMembershipClient,
} from '../lib/daemon-worktree-repo-membership-route';
import { createDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { registerWorkspaceHandlers } from '../ipc/workspaces';
import * as bridgeWindow from '../remote-control/host/bridge-window';
import * as ledgerLifecycle from '../ledger/lifecycle';
import * as combineChats from '../lib/adhoc-combine-chats';
import * as combineCore from '../lib/adhoc-combine-core';
import { settleSetAsides } from '../lib/combine-set-aside-recovery';
import * as gitModule from '../lib/git';
import * as hookRunner from '../lib/hook-runner';
import * as mainProcessLogging from '../lib/main-process-logging';
import { resolveMemberCheckoutPath } from '../lib/member-checkout-path';
import {
  getWorkspaceWorktreeRepoDir,
  getWorkspaceWorktreesRootDir,
} from '../lib/paths';
import { readAllSidebarItemsSnapshot } from '../lib/sidebar-items';
import * as sessionChatScope from '../services/session-chat-scope-reads';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import * as workspacePersistence from '../lib/workspace-persistence';
import {
  readWorkspaceConfig,
  readWorkspaceWorktrees,
} from '../lib/workspace-persistence';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../lib/workspace-registry';
import { validateWorktreeHealth } from '../lib/worktree-health';
import * as hostPlatform from '@canopy/core-platform/host-platform';
import * as serviceRemoval from '@canopy/core-runtime/node/git/safe-worktree-removal';
import * as appRemoval from '../lib/worktree-process-cleanup';
import { WorktreeProcessCleanupError } from '../lib/worktree-process-cleanup';
import * as decisionPort from '../lib/worktree-record-decision-port';
import * as gitSetup from '../lib/worktree-git-setup';
import * as sourceControl from '../lib/workspace-source-control';
import { triggerDiscovery } from '../ipc/worktree-discovery';
import { settleDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';
import {
  createRoutedCliWorkspace,
  type RoutedWorkspaceCreateRequest,
} from '@canopy/desktop-shared/node/w5-routed-writes/workspace-create';
import { createRoutedCliWorktree } from '@canopy/desktop-shared/node/w5-routed-writes/worktree-create';

const UUID = 'c0ffee00-1234-4abc-8def-0123456789ab';
const OTHER = 'c0ffee00-1234-4abc-8def-0123456789ac';
const ROOT_FILES = {
  'canopy.json': { version: 1, repos: [] },
  '.gitignore': 'repos/\n',
};
const CREATED_AT = '2026-12-01T00:00:00.000Z';
const READY = { setupPhase: 'git-ready', creation: { state: 'complete' } };
const NOT_FOUND = { name: 'WorktreeCheckoutRecordError', reason: 'not-found' };
const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'repair-golden',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [
    'worker.filesystem.read',
    'core.workspace.read',
    'core.chat.read',
    'core.chat.write',
    'core.worktree.read',
  ],
};
const WINDOW = { sender: { id: 42 } };

interface Row {
  uuid: string;
  createdAt: string;
  setupPhase?: string;
  creation?: {
    state?: string;
    checkouts: { repositoryPath: string; checkoutPath: string }[];
  };
}
interface Member {
  id: string;
  name: string;
  repoPath: string;
}
interface Project {
  ws: string;
  source: string;
  checkout: string;
}

let root: string;
let data: string;
let runtime: ReturnType<typeof createDesktopRuntime>;
let saved: NodeJS.ProcessEnv;
let closeW5Store: (() => Promise<void>) | undefined;
let w5Store: W5CommitLogFileStore;
let count = 0;
const workspaceIds: string[] = [];
const restores: (() => void)[] = [];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
const branchOf = (path: string): string =>
  git(path, 'branch', '--show-current');
const commonDir = (path: string): string =>
  realpathSync(
    git(path, 'rev-parse', '--path-format=absolute', '--git-common-dir'),
  );
const write = (path: string, content: unknown): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return path;
};
const read = (path: string): string | null =>
  existsSync(path) ? readFileSync(path, 'utf8') : null;
const at = (ws: string, ...parts: string[]): string =>
  join(data, 'workspaces', ws, ...parts);
const unsaved = (folder: string, work: string): string =>
  write(join(folder, 'unsaved.txt'), work);
const ipc = (
  channel: string,
  request: object,
  event: object = { sender: { id: 1 } },
): Promise<unknown> => {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return handler(event, request);
};
const answerOf = (request: Promise<unknown>): Promise<string> =>
  request.then(
    () => 'done',
    (error: unknown) =>
      error instanceof Error ? error.message : String(error),
  );
const pairedWhile = (isPaired: () => boolean): (() => void) => {
  const guard = jest
    .spyOn(bridgeWindow, 'remoteBridgeCommitGuard')
    .mockReturnValue(isPaired);
  restores.push(() => guard.mockRestore());
  return () => guard.mockRestore();
};
const REVOKED = 'The paired session no longer authorizes this change.';
const spied = (spy: { mockRestore: () => void }): void => {
  restores.push(() => spy.mockRestore());
};
const restore = (): void => {
  while (restores.length) restores.pop()?.();
};

function repo(files: Record<string, unknown> = { README: 'repo' }): string {
  const path = join(root, `repo-${String(count++)}`);
  mkdirSync(path);
  git(path, 'init', '-qb', 'main');
  git(path, 'config', 'user.name', 'Golden');
  git(path, 'config', 'user.email', 'golden@example.com');
  for (const [name, content] of Object.entries(files))
    write(join(path, name), content);
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'initial');
  return path;
}
function registerIndex(): void {
  write(join(data, 'workspaces/index.json'), {
    version: 1,
    workspaces: workspaceIds.map((id, order) => ({
      id,
      name: id,
      type: 'multi-repo',
      color: '#000',
      collapsed: false,
      order,
    })),
  });
  registerWorkspaceTypes(
    new Map(workspaceIds.map((id) => [id, 'multi-repo' as const])),
  );
}
const membersOf = (members: Record<string, string>): Member[] =>
  Object.entries(members).map(([id, repoPath]) => ({ id, name: id, repoPath }));
const settingsOf = (ws: string): { repos: Member[] } =>
  z
    .looseObject({ repos: z.array(z.custom<Member>()) })
    .parse(JSON.parse(readFileSync(at(ws, 'workspace.json'), 'utf8')));
const configure = (ws: string, changes: object): string =>
  write(at(ws, 'workspace.json'), { ...settingsOf(ws), ...changes });
const rowsOf = (ws: string): Row[] =>
  z
    .object({ worktrees: z.array(z.custom<Row>()) })
    .parse(JSON.parse(readFileSync(at(ws, 'worktrees.json'), 'utf8')))
    .worktrees;
const writeRows = (ws: string, ...worktrees: object[]): string =>
  write(at(ws, 'worktrees.json'), { version: 2, worktrees });
const row = (
  uuid: string,
  displayName: string,
  branchName: string,
): object => ({
  uuid,
  displayName,
  branchName,
  createdAt: CREATED_AT,
  setupPhase: 'git-ready',
});

function project(members: Record<string, string>, settings = {}): string {
  const ws = `project-${String(count++)}`;
  workspaceIds.push(ws);
  registerIndex();
  write(at(ws, 'workspace.json'), {
    version: 1,
    type: 'multi-repo',
    repos: membersOf(members),
    ...settings,
  });
  writeRows(ws);
  return ws;
}
function seed(
  members: Record<string, string>,
  {
    included,
    record = 'recovery-required',
    folder = 'a',
    repository = Object.values(members)[0],
    name = 'task',
  }: {
    included?: string[];
    record?: 'complete' | 'recovery-required' | null;
    folder?: string;
    repository?: string;
    name?: string;
  } = {},
): Project {
  const source = repo(ROOT_FILES);
  const ws = project(members, { sourceRepoPath: source });
  const checkout = at(ws, 'worktrees', name);
  const phase = record === 'complete' ? 'git-ready' : 'git-pending';
  writeRows(ws, {
    ...row(UUID, name, 'task'),
    setupPhase: phase,
    ...(included && { includedRepoIds: included }),
    ...(record && {
      creation: {
        operationId: 'op-1',
        state: record,
        phase: record === 'complete' ? phase : 'source-root-repair',
        checkouts: [
          { repositoryPath: source, checkoutPath: checkout },
          {
            repositoryPath: repository,
            checkoutPath: join(checkout, 'repos', folder),
          },
        ],
      },
    }),
  });
  git(source, 'worktree', 'add', '-qb', 'task', checkout);
  return { ws, source, checkout };
}
const repair = (ws: string, request = {}): Promise<unknown> =>
  ipc(IPC_CHANNELS.workspaceRepairWorktree, {
    workspaceId: ws,
    worktreeId: UUID,
    branchName: 'task',
    ...request,
  });
const removeRepo = (ws: string, repoId: string): Promise<unknown> =>
  ipc(IPC_CHANNELS.workspaceRemoveRepoFromWorktree, {
    workspaceId: ws,
    worktreeId: UUID,
    repoId,
  });
const memberFolders = ({ checkout }: Project): string[] =>
  readdirSync(join(checkout, 'repos'));
async function resolved(ws: string, repoId: string): Promise<string[]> {
  resetWorkspaceRegistry();
  registerIndex();
  await readAllSidebarItemsSnapshot({ persistRemovalCleanup: false });
  return [
    resolveWorktreeCwd(ws, UUID, repoId),
    await resolveMemberCheckoutPath(
      ws,
      UUID,
      repoId,
      async () => (await readWorkspaceConfig(ws)).repos,
    ),
  ];
}

const daemonSpies: jest.SpyInstance[] = [];
function daemonHasNoChats(): void {
  daemonSpies.push(
    jest
      .spyOn(daemonChatSessions, 'readDaemonChatActiveSessions')
      .mockResolvedValue({ activeChatIds: [], sessions: [] }),
    jest
      .spyOn(daemonChatMigrate, 'checkDaemonChatMoveSupport')
      .mockResolvedValue(undefined),
    jest
      .spyOn(daemonChatMigrate, 'adhocMigrateTabsOnDaemon')
      .mockResolvedValue({ migratedTabIds: [] }),
    jest
      .spyOn(daemonChatMigrate, 'undoAdhocMigrateTabsOnDaemon')
      .mockResolvedValue([]),
  );
  setChatScopeSplitRouteForTests({
    flush: () => Promise.resolve(),
    split: () =>
      Promise.resolve({
        outcome: 'applied',
        destinations: [],
        removedSourceChatIds: [],
        removedSourceArchiveIds: [],
      }),
    undo: () => Promise.reject(new Error('Nothing to undo here.')),
  });
}

const listed = async (ws: string): Promise<string[]> =>
  (await readWorkspaceWorktrees(ws)).map(({ uuid }) => uuid);
const addCheckout = (
  ws: string,
  name: string,
  id: string,
  repoPath: string,
  branch: string,
  work = `${name} work`,
): string => {
  const checkout = at(ws, 'worktrees', name, 'repos', id);
  git(repoPath, 'worktree', 'add', '-qb', branch, checkout);
  return unsaved(checkout, work);
};
const ledgerAnswers = (recording: 'not_needed' | 'not_durable'): void => {
  spied(
    jest
      .spyOn(ledgerLifecycle, 'recordLedgerMoveIntent')
      .mockResolvedValue(recording),
  );
  for (const name of [
    'discardLedgerMoveIntent',
    'notifyLedgerContainerMoved',
  ] as const)
    spied(
      jest.spyOn(ledgerLifecycle, name).mockImplementation(() => undefined),
    );
};
const onNamePicked = (
  step: (ws: string, name: string) => Promise<void>,
): void => {
  const allocate = combineCore.allocateAdhocDestinationWorktreeName;
  spied(
    jest
      .spyOn(combineCore, 'allocateAdhocDestinationWorktreeName')
      .mockImplementationOnce(async (...args) => {
        const name = await allocate(...args);
        await step(args[0], name);
        return name;
      }),
  );
};
const onFolderMade = (step: (folder: string) => Promise<void>): void => {
  const scaffold = combineCore.scaffoldDestinationRoot;
  spied(
    jest
      .spyOn(combineCore, 'scaffoldDestinationRoot')
      .mockImplementationOnce(async (...args) => {
        await scaffold(...args);
        await step(args[0]);
      }),
  );
};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'repair-shared-golden-')));
  data = join(root, 'data');
  saved = { ...process.env };
  process.env.CANOPY_DATA_DIR = data;
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
  delete process.env.GIT_INDEX_FILE;
  const window = new BrowserWindow();
  runtime = createDesktopRuntime();
  registerWorkspaceHandlers(() => window, {
    dispatcher: runtime,
    resolveCaller: (event) =>
      event.sender?.id === WINDOW.sender.id
        ? { ...caller, clientInstanceId: 'electron-web-contents:42' }
        : caller,
  });
  registerIndex();
  closeW5Store = await installRoutedW5GoldenStore({
    onStore: (store) => {
      w5Store = store;
    },
  });
});
beforeEach(() => {
  workspaceIds.length = 0;
  resetWorkspaceRegistry();
  mockSent.length = 0;
  daemonHasNoChats();
});
afterEach(async () => {
  restore();
  while (daemonSpies.length) daemonSpies.pop()?.mockRestore();
  setChatScopeSplitRouteForTests();
  await settleDetachedWork();
});
afterAll(async () => {
  await closeW5Store?.();
  await settleDetachedWork();
  await runtime?.shutdown();
  for (const key of Object.keys(process.env))
    if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

describe('project members that share one repository', () => {
  it.each([
    ['only a member that did not own it', ['b']],
    ['every member', undefined],
  ])(
    'are repaired once, at the recorded folder, for a worktree with %s',
    async (_with, included) => {
      const shared = repo();
      const task = seed({ b: shared, a: shared }, { included });
      await repair(task.ws);
      const folder = join(task.checkout, 'repos', 'a');
      expect(memberFolders(task)).toEqual(['a']);
      expect(branchOf(folder)).toBe('task');
      expect(rowsOf(task.ws)[0]).toMatchObject(READY);
      expect(await validateWorktreeHealth(task.ws, UUID)).toBeNull();
      for (const id of included ?? ['a', 'b'])
        expect(await resolved(task.ws, id)).toEqual([folder, folder]);
    },
  );

  it.each([
    ['an earlier repair left its checkout there', true],
    ['nothing was recorded', false],
  ])('use the member’s own folder when %s', async (_when, earlier) => {
    const shared = repo();
    const task = seed(
      { a: shared, b: shared },
      { included: ['b'], record: earlier ? 'recovery-required' : null },
    );
    const own = join(task.checkout, 'repos', 'b');
    if (earlier) {
      git(shared, 'worktree', 'add', '-qb', 'task', own);
      expect(await validateWorktreeHealth(task.ws, UUID)).toBeNull();
      expect(await resolved(task.ws, 'b')).toEqual([own, own]);
    }
    await repair(task.ws);
    expect(memberFolders(task)).toEqual(['b']);
    expect(branchOf(own)).toBe('task');
    expect(await validateWorktreeHealth(task.ws, UUID)).toBeNull();
    expect(await resolved(task.ws, 'b')).toEqual([own, own]);
  });

  it('are not repaired over a plain folder at a member’s own path', async () => {
    const shared = repo();
    const { ws, checkout } = seed(
      { a: shared, b: shared },
      { included: ['b'] },
    );
    const folder = join(checkout, 'repos', 'a');
    git(shared, 'worktree', 'add', '-qb', 'task', folder);
    const notes = unsaved(join(checkout, 'repos', 'b'), 'not a checkout');
    await expect(repair(ws)).rejects.toThrow(
      /"b" has an existing directory that is not a registered worktree/,
    );
    expect(rowsOf(ws)[0]).not.toMatchObject(READY);
    expect(await validateWorktreeHealth(ws, UUID)).not.toBeNull();
    expect(read(notes)).toBe('not a checkout');
  });

  it.each<[string, boolean, (task: Project, shared: string) => string | null]>([
    [
      'its owner left the project',
      true,
      ({ ws }, b): null => {
        configure(ws, { repos: membersOf({ b }) });
        return null;
      },
    ],
    [
      'its owner is hidden in the project',
      true,
      ({ ws, source }): null => {
        write(join(source, 'canopy.json'), {
          version: 1,
          repos: ['a', 'b'].map((id) => ({
            id,
            name: id,
            url: 'https://example.com/shared.git',
          })),
        });
        configure(ws, { suppressedRepoIds: ['a'] });
        return null;
      },
    ],
    [
      'the settings cannot be read',
      false,
      ({ ws }): string => at(ws, 'workspace.json'),
    ],
    [
      'the worktree list cannot be read',
      false,
      ({ ws }, b): string => {
        configure(ws, { repos: membersOf({ b }) });
        return at(ws, 'worktrees.json');
      },
    ],
  ])(
    'keep the folder another member uses, with its unsaved work, when %s',
    async (_when, refused, arrange) => {
      const shared = repo();
      const task = seed(
        { a: shared, b: shared },
        { included: ['b'], name: UUID },
      );
      await repair(task.ws);
      const folder = join(task.checkout, 'repos', 'a');
      const work = unsaved(folder, 'work');
      const unreadable = arrange(task, shared);
      if (unreadable) write(unreadable, '{');
      else expect(await resolved(task.ws, 'b')).toEqual([folder, folder]);
      expect(await answerOf(removeRepo(task.ws, 'a'))).toMatch(
        refused ? /still the checkout for b/ : /^done$/,
      );
      expect(memberFolders(task)).toEqual(['a']);
      expect(read(work)).toBe('work');
    },
  );

  it.each([true, false])(
    'let go of a folder no other member uses (its own member still configured: %s)',
    async (configured) => {
      const shared = repo();
      const task = seed(
        { a: shared, b: shared },
        { included: ['a'], record: null },
      );
      await repair(task.ws);
      configure(task.ws, {
        repos: membersOf(configured ? { a: shared, b: repo() } : { b: shared }),
      });
      await removeRepo(task.ws, 'a');
      expect(memberFolders(task)).toEqual([]);
    },
  );
});

describe('the repository recorded for a checkout', () => {
  interface Moved extends Project {
    a: string;
    b: string;
    member: string;
  }
  const recorded = (ws: string, checkoutPath: string): string | undefined =>
    rowsOf(ws)[0]?.creation?.checkouts.find(
      (entry) => entry.checkoutPath === checkoutPath,
    )?.repositoryPath;
  const addRepo = (ws: string): Promise<unknown> =>
    ipc(IPC_CHANNELS.workspaceAddRepoToWorktree, {
      workspaceId: ws,
      worktreeId: UUID,
      repoId: 'm',
    });
  const moved = (
    record: 'complete' | 'recovery-required' | null = 'complete',
  ): Moved => {
    const [a, b] = [repo(), repo()];
    const task = seed({ m: a }, { record, folder: 'm' });
    configure(task.ws, { repos: membersOf({ m: b }) });
    return { ...task, a, b, member: join(task.checkout, 'repos', 'm') };
  };
  const refuseRecords = (): void => {
    const apply = decisionPort.applyWorktreeRowDecision;
    spied(
      jest
        .spyOn(decisionPort, 'applyWorktreeRowDecision')
        .mockImplementation((target, decision) =>
          decision.kind === 'recovery.record-checkout-repository'
            ? Promise.resolve({ status: 'not-found', worktree: null })
            : apply(target, decision),
        ),
    );
  };
  const replaceRow = (ws: string): string =>
    writeRows(ws, { ...rowsOf(ws)[0], createdAt: '2026-12-02T00:00:00.000Z' });

  it.each([
    ['a repair', repair, 'complete'],
    [
      'a repair that finishes the worktree’s creation',
      repair,
      'recovery-required',
    ],
    ['adding the repository', addRepo, 'complete'],
  ] as const)(
    'follows a change in Settings through %s; when it cannot be written that fails and can be retried',
    async (_through, make, state) => {
      for (const refused of [false, true]) {
        const { ws, a, b, member, checkout, source } = moved(state);
        if (refused) {
          refuseRecords();
          await expect(make(ws)).rejects.toMatchObject(NOT_FOUND);
          expect(recorded(ws, member)).toBe(a);
          if (state === 'recovery-required')
            expect(rowsOf(ws)[0]).not.toMatchObject(READY);
          if (make === addRepo) {
            expect(existsSync(member)).toBe(false);
            expect(git(b, 'worktree', 'list')).not.toContain(member);
          }
          restore();
        }
        await make(ws);
        expect(recorded(ws, member)).toBe(b);
        expect(commonDir(member)).toBe(commonDir(b));
        expect(recorded(ws, checkout)).toBe(source);
        expect(rowsOf(ws)[0]).toMatchObject(READY);
      }
    },
  );

  it('stays as it is when it already names the repository, when there is none, and when the old checkout is still there', async () => {
    const a = repo();
    const same = seed(
      { m: a },
      { record: 'complete', folder: 'm', repository: `${a}/` },
    );
    await repair(same.ws);
    expect(recorded(same.ws, join(same.checkout, 'repos', 'm'))).toBe(`${a}/`);

    const none = moved(null);
    await repair(none.ws);
    expect(rowsOf(none.ws)[0]?.creation).toBeUndefined();

    const old = moved();
    git(old.a, 'worktree', 'add', '-qb', 'task', old.member);
    await expect(repair(old.ws)).rejects.toThrow(
      /"m" has an existing directory that is not a registered worktree/,
    );
    expect(recorded(old.ws, old.member)).toBe(old.a);
  });

  it('is never written to a worktree that was replaced during the repair', async () => {
    const task = moved();
    const apply = decisionPort.applyWorktreeRowDecision;
    spied(
      jest
        .spyOn(decisionPort, 'applyWorktreeRowDecision')
        .mockImplementationOnce((target, decision) => {
          replaceRow(task.ws);
          return apply(target, decision);
        }),
    );
    await expect(repair(task.ws)).rejects.toMatchObject(NOT_FOUND);
    expect(recorded(task.ws, task.member)).toBe(task.a);

    const retained = moved('recovery-required');
    const repairRoot = sourceControl.repairWorkspaceRootWorktree;
    spied(
      jest
        .spyOn(sourceControl, 'repairWorkspaceRootWorktree')
        .mockImplementationOnce((...args) => {
          replaceRow(retained.ws);
          return repairRoot(...args);
        }),
    );
    await expect(repair(retained.ws)).rejects.toThrow(
      'Worktree creation changed while repairing its checkout; recovery is required.',
    );
    expect(existsSync(retained.member)).toBe(false);
    expect(rowsOf(retained.ws)[0]).not.toMatchObject(READY);
  });

  it('never costs a folder that adding the repository found in place', async () => {
    const { ws, member } = moved();
    const work = unsaved(member, 'user work');
    refuseRecords();
    await expect(addRepo(ws)).rejects.toThrow(
      /already exists and is not empty/,
    );
    expect(read(work)).toBe('user work');
  });

  it('is needed to combine worktrees: without it the combine leaves nothing, and a second one succeeds', async () => {
    const [a, joined] = [repo(), repo()];
    const task = seed({ m: a }, { record: 'complete', folder: 'm' });
    const members = join(task.checkout, 'repos');
    git(a, 'worktree', 'add', '-qb', 'task', join(members, 'm'));
    const joinWorkspaceId = project({ j: joined }, { sourceRepoPath: repo() });
    const combine = (): Promise<unknown> =>
      ipc(IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace, {
        sourceWorkspaceId: task.ws,
        sourceWorktreeId: UUID,
        joinWorkspaceId,
        mode: 'update-source-workspace',
      });
    const configured = (): string[] =>
      settingsOf(task.ws).repos.map(({ repoPath }) => repoPath);
    refuseRecords();
    await expect(combine()).rejects.toMatchObject(NOT_FOUND);
    expect(memberFolders(task)).toEqual(['m']);
    expect(configured()).toEqual([a]);
    restore();
    await combine();
    const asked = jest.mocked(daemonChatSessions.readDaemonChatActiveSessions);
    expect(asked.mock.calls).toEqual(
      Array(2).fill([{ projectId: task.ws, worktreeId: UUID }]),
    );
    expect(configured()).toEqual([a, joined]);
    const [added = '', ...others] = memberFolders(task).filter(
      (name) => name !== 'm',
    );
    expect(others).toEqual([]);
    expect(commonDir(join(members, added))).toBe(commonDir(joined));
  });
});

describe('worktrees that took one folder name', () => {
  interface Combine {
    source: string;
    joins: string;
    temp: string | null;
    j: string;
    work: string;
  }
  const seedCombine = (reuse: boolean, withRoot = false): Combine => {
    const [a, j] = [repo(), repo()];
    const source = withRoot ? seed({ a }).ws : project({ a });
    const joins = project({ j });
    const work = addCheckout(source, 'task', 'a', a, 'topic/login');
    writeRows(source, row(UUID, 'task', 'topic/login'));
    const temp = reuse ? project({ a, j }, { temporary: true }) : null;
    return { source, joins, temp, j, work };
  };
  const combine = ({ source, joins }: Combine): Promise<string> =>
    answerOf(
      ipc(IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace, {
        sourceWorkspaceId: source,
        sourceWorktreeId: UUID,
        joinWorkspaceId: joins,
        mode: 'temporary',
      }),
    );
  const cliCreate = (
    workspaceId: string,
    branchName: string,
    store = w5Store,
  ): ReturnType<typeof createRoutedCliWorktree> =>
    createRoutedCliWorktree(
      { workspaceId, branchName, seedPanelLayoutMode: false },
      {
        store,
        idempotencyKey: randomUUID(),
        signal: new AbortController().signal,
      },
    );

  it.each(['a combine', 'a join', 'a combine into a project it made'])(
    '%s that fails keeps the worktree the CLI made there meanwhile, and the work it was moving',
    async (kind) => {
      const made = kind === 'a combine into a project it made';
      const setup = seedCombine(!made, kind === 'a join');
      ledgerAnswers(made ? 'not_durable' : 'not_needed');
      let cli = { ws: '', uuid: '', picked: '', displayName: '', work: '' };
      onNamePicked(async (ws, picked) => {
        const { uuid, displayName } = await cliCreate(
          ws,
          made ? 'cli-task' : 'task',
        );
        const folder = getWorkspaceWorktreeRepoDir(ws, uuid, 'a');
        const work = unsaved(folder, 'cli work');
        cli = { ws, uuid, picked, displayName, work };
      });
      let answer: string;
      if (kind === 'a join') {
        const joinedWork = addCheckout(
          setup.joins,
          'joined',
          'j',
          setup.j,
          'topic/joined',
        );
        writeRows(setup.joins, row(OTHER, 'joined', 'topic/joined'));
        answer = await answerOf(
          ipc(IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree, {
            sourceWorkspaceId: setup.source,
            sourceWorktreeId: UUID,
            joinWorkspaceId: setup.joins,
            joinWorktreeId: OTHER,
            mode: 'temporary',
          }),
        );
        expect(read(joinedWork)).toBe('joined work');
      } else answer = await combine(setup);
      expect(cli.displayName).toBe(made ? 'cli-task' : cli.picked);
      if (!made) expect(cli.ws).toBe(setup.temp);
      expect(answer).toContain(
        made
          ? combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE
          : 'Nothing was moved or removed.',
      );
      expect(read(cli.work)).toBe('cli work');
      expect(await listed(cli.ws)).toContain(cli.uuid);
      expect(read(setup.work)).toBe('task work');
      expect(await listed(setup.source)).toEqual([UUID]);
      const { file } = await readAllSidebarItemsSnapshot({
        persistRemovalCleanup: false,
      });
      expect(file.items.map(({ id }) => id)).toContain(cli.ws);
      if (made)
        expect(
          existsSync(join(getWorkspaceWorktreesRootDir(cli.ws), cli.picked)),
        ).toBe(false);
    },
  );

  it('a combine is not listed under a name the CLI listed while it made the folder', async () => {
    const setup = seedCombine(true);
    ledgerAnswers('not_needed');
    let folderMade = (): void => undefined;
    const untilFolderMade = new Promise<void>((resolve) => {
      folderMade = resolve;
    });
    restores.push(() => folderMade());
    let cliAnswer = Promise.resolve('');
    let cliRows: string[] = [];
    let cliFailure = '';
    onNamePicked(async (ws) => {
      await new Promise<void>((listedRow, failed) => {
        cliAnswer = answerOf(
          cliCreate(ws, 'task', {
            ...w5Store,
            updateReservationDiagnostics: async (...args) => {
              listedRow();
              await untilFolderMade;
              return w5Store.updateReservationDiagnostics(...args);
            },
          }),
        );
        void cliAnswer.then((answer) => failed(new Error(answer)));
      });
      cliRows = await listed(ws);
    });
    onFolderMade(async () => {
      folderMade();
      cliFailure = await cliAnswer;
    });
    expect(await combine(setup)).toBe(
      'Couldn\'t combine because another worktree in the combined project uses the folder "task". Try again.',
    );
    expect(cliFailure).toMatch(/EEXIST/);
    expect(cliRows).toHaveLength(1);
    expect(await listed(setup.temp ?? '')).toEqual(cliRows);
    expect(read(setup.work)).toBe('task work');
    expect(await listed(setup.source)).toEqual([UUID]);
  });

  it.each([
    ['an existing project removes what it made', true, false],
    ['a new project removes what it made', false, false],
    ['a project with a row it can’t read removes nothing', true, true],
  ])('a combine that fails into %s', async (_into, reuse, partial) => {
    const setup = seedCombine(reuse);
    ledgerAnswers('not_durable');
    let destination = '';
    let folder = '';
    onNamePicked((ws) => {
      destination = ws;
      return Promise.resolve();
    });
    onFolderMade((made) => {
      folder = made;
      if (partial) {
        unsaved(made, 'other work');
        writeRows(destination, { uuid: OTHER, displayName: 'task' });
      }
      return Promise.resolve();
    });
    expect(await combine(setup)).toBe(
      combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
    );
    expect(folder).not.toBe('');
    expect(existsSync(folder)).toBe(partial);
    expect(read(join(folder, 'unsaved.txt'))).toBe(
      partial ? 'other work' : null,
    );
    expect(existsSync(at(destination))).toBe(reuse);
    expect(read(setup.work)).toBe('task work');
    expect(await listed(setup.source)).toEqual([UUID]);
  });

  it('keep the folder when a repo is removed from one and another uses it or might, and lose only their own', async () => {
    const seedPair = (otherName: string): [string, string, string] => {
      const a = repo();
      const ws = project({ a });
      const work = addCheckout(ws, otherName, 'a', a, 'topic/combined');
      writeRows(
        ws,
        { ...row(UUID, 'task', 'task'), setupPhase: 'git-pending' },
        row(OTHER, otherName, 'topic/combined'),
      );
      return [ws, work, a];
    };
    const [shared, sharedWork] = seedPair('task');
    const stopHooks = jest.spyOn(hookRunner, 'stopHooksForRepoTarget');
    spied(stopHooks);
    expect(await answerOf(removeRepo(shared, 'a'))).toBe(
      'Couldn\'t remove "a" because another worktree in this project uses the same folder. Nothing was removed.',
    );
    expect(read(sharedWork)).toBe('task work');
    expect(stopHooks).not.toHaveBeenCalled();
    expect(await listed(shared)).toEqual([UUID, OTHER]);

    const [partial, partialWork] = seedPair('task');
    writeRows(partial, row(UUID, 'task', 'task'), {
      uuid: OTHER,
      displayName: 'task',
    });
    expect(await answerOf(removeRepo(partial, 'a'))).toBe('done');
    expect(read(partialWork)).toBe('task work');

    const [separate, kept, a] = seedPair('other');
    const removed = at(separate, 'worktrees/task/repos/a');
    git(a, 'worktree', 'add', '-qb', 'task', removed);
    await removeRepo(separate, 'a');
    expect(existsSync(removed)).toBe(false);
    expect(read(kept)).toBe('other work');
    expect(await listed(separate)).toEqual([UUID, OTHER]);
  });

  it('keep a repo’s folder when the paired device removing it is unpaired while its hooks stop, and this computer can still remove it', async () => {
    const a = repo();
    const ws = project({ a });
    const folder = dirname(addCheckout(ws, 'task', 'a', a, 'task'));
    rmSync(join(folder, 'unsaved.txt'));
    writeRows(ws, row(UUID, 'task', 'task'));
    let paired = true;
    const onThisComputer = pairedWhile(() => paired);
    spied(
      jest
        .spyOn(hookRunner, 'stopHooksForRepoTarget')
        .mockImplementation(() => {
          paired = false;
          return Promise.resolve();
        }),
    );
    expect(await answerOf(removeRepo(ws, 'a'))).toBe(REVOKED);
    expect(paired).toBe(false);
    expect(branchOf(folder)).toBe('task');
    onThisComputer();
    await removeRepo(ws, 'a');
    expect(existsSync(folder)).toBe(false);
  });
});

async function shownToPerson(
  thrown: unknown,
  channel: string = IPC_CHANNELS.workspaceRepairWorktree,
  raw = false,
): Promise<{ appError?: unknown; legacy?: string } | undefined> {
  const { toIpcRejection } = await import('../ipc/app-error-rejection');
  const { decodeIpcAppError, formatIpcLegacyError } =
    await import('@canopy/protocol/app-errors/ipc-rejection');
  const appErrorPolicy = await import('../ipc/app-error-policy');
  spied(
    jest.spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail').mockReturnValue(raw),
  );
  const { name, message } = toIpcRejection(channel, thrown);
  return decodeIpcAppError(
    formatIpcLegacyError(channel, `${name}: ${message}`),
  );
}
const shown = (code: string, title: string, description: string): object => ({
  appError: { code, copy: { title, description } },
  legacy: `Error: ${title} ${description}`,
});
const ORIGIN_UNCHECKED = shown(
  'external.worktree_origin_unchecked',
  "Couldn't check the branch on origin.",
  'Try again when origin is reachable.',
);

describe('files in the folders of worktrees that are combined or joined', () => {
  type Action = 'combine' | 'join';
  interface Side {
    ws: string;
    repoPath: string;
    folder: string;
    checkout: string;
  }
  interface Pair {
    a: Side;
    j: Side;
  }
  interface Stop {
    because: string;
    ends?: string;
    copy: readonly [title: string, advice: string];
    kept?: string;
    options?: object;
    late?: (made: string) => void;
    fix?: () => void;
  }
  const FOLDER_KEPT = 'That folder was kept.';
  const COMMIT = 'Commit, move or discard them, then try again.';
  const NOT_SAVED = {
    combine: combineCore.LEDGER_COMBINE_NOT_SAVED_MESSAGE,
    join: combineCore.LEDGER_JOIN_NOT_SAVED_MESSAGE,
  };
  const CHANGES = [
    'A worktree folder has uncommitted changes.',
    COMMIT,
  ] as const;
  const LEFT = [
    "A worktree folder has files or checkouts that wouldn't move with it.",
    'Move them somewhere else, then try again.',
  ] as const;
  const UNCHECKED = [
    "Couldn't check a worktree folder for unsaved work.",
    'Make sure the folder can be opened and Git works in it, then try again.',
  ] as const;
  const IN_USE = [
    'A worktree folder may still be in use.',
    'Stop anything running in it, then try again.',
  ] as const;
  const SAME_REPOSITORY = [
    'The same repository is included twice.',
    'A combined worktree can have only one checkout of it. Remove one of the two from its project, then try again.',
  ] as const;
  const TAKEN = [
    'Something is already where a checkout had to go.',
    'Try again.',
  ] as const;

  const side = (id: string, uuid: string, plain: boolean): Side => {
    const repoPath = repo();
    const source = plain ? undefined : repo(ROOT_FILES);
    const ws = project({ [id]: repoPath }, { sourceRepoPath: source });
    const folder = at(ws, 'worktrees/task');
    if (source) git(source, 'worktree', 'add', '-qb', `root/${ws}`, folder);
    const branch = `topic/${id}`;
    const work = addCheckout(ws, 'task', id, repoPath, branch, `${id} work`);
    writeRows(ws, row(uuid, 'task', branch));
    if (plain) {
      write(join(folder, 'CLAUDE.md'), getDefaultWorkspaceClaudeMd(ws));
      symlinkSync('CLAUDE.md', join(folder, 'AGENTS.md'));
    }
    return { ws, repoPath, folder, checkout: dirname(work) };
  };
  const seedPair = (plain = false): Pair => {
    ledgerAnswers('not_needed');
    return { a: side('a', UUID, plain), j: side('j', OTHER, plain) };
  };
  const shareRepoOf = ({ a, j }: Pair): void => {
    configure(j.ws, { repos: membersOf({ a: a.repoPath, j: j.repoPath }) });
    addCheckout(j.ws, 'task', 'a', a.repoPath, 'topic/changed');
    rmSync(join(a.checkout, 'unsaved.txt'));
  };
  const ignoreEnvIn = (...checkouts: string[]): string[] =>
    checkouts.map((checkout) => {
      write(join(commonDir(checkout), 'info/exclude'), '.env\n');
      return write(join(checkout, '.env'), 'TOKEN=1');
    });
  let thrown: unknown;
  const channelOf = (action: Action): string =>
    action === 'combine'
      ? IPC_CHANNELS.workspaceCombineWorktreeWithWorkspace
      : IPC_CHANNELS.workspaceCombineWorktreeWithExistingWorktree;
  const run = (
    action: Action,
    { a, j }: Pair,
    options: object = {},
  ): Promise<string> =>
    answerOf(
      ipc(channelOf(action), {
        sourceWorkspaceId: a.ws,
        sourceWorktreeId: UUID,
        joinWorkspaceId: j.ws,
        ...(action === 'join' && { joinWorktreeId: OTHER }),
        mode: 'temporary',
        ...options,
      }).catch((error: unknown) => {
        thrown = error;
        throw error;
      }),
    );

  const isLink = (path: string): boolean =>
    lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  const orUnreadable = <T>(what: () => T): T | 'unreadable' => {
    try {
      return what();
    } catch (error) {
      const refusedByGit = Reflect.get(Object(error), 'status') === 128;
      if (!refusedByGit && Reflect.get(Object(error), 'code') !== 'EACCES')
        throw error;
      return 'unreadable';
    }
  };
  const filesIn = (folder: string): [string, string | null][] => {
    const entries = orUnreadable(() =>
      readdirSync(folder, { withFileTypes: true }),
    );
    if (entries === 'unreadable') return [[folder, entries]];
    return entries
      .filter(({ name }) => name !== '.git')
      .flatMap((entry) => {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) return filesIn(path);
        return [
          [
            path,
            entry.isSymbolicLink()
              ? `link to ${readlinkSync(path)}`
              : orUnreadable(() => read(path)),
          ],
        ];
      });
  };
  const setAsideIn = ({ ws }: Side): string[] =>
    readdirSync(at(ws))
      .filter((name) => name.startsWith('.set-aside-'))
      .map((name) => at(ws, name));
  const recordsOf = ({ ws }: Side): string[] => {
    const records = join(data, 'combine-journals');
    if (!existsSync(records)) return [];
    return readdirSync(records).filter((name) =>
      read(join(records, name))?.includes(`"${ws}"`),
    );
  };
  const stateOf = ({ a, j }: Pair): Promise<object[]> =>
    Promise.all(
      [a, j].map(async (one) => ({
        linked: isLink(one.folder),
        files: Object.fromEntries(filesIn(one.folder)),
        git: [one.folder, one.checkout].map((path) =>
          orUnreadable(() => [
            branchOf(path),
            git(path, 'status', '--porcelain'),
          ]),
        ),
        rows: await listed(one.ws),
        setAside: setAsideIn(one),
        records: recordsOf(one),
      })),
    );
  const projects = (): string[] => readdirSync(join(data, 'workspaces')).sort();

  const lock = (path: string, mode: number): (() => void) => {
    chmodSync(path, mode);
    const unlock = (): void => {
      if (existsSync(path)) chmodSync(path, 0o755);
    };
    restores.push(unlock);
    const asked = mode & 0o400 ? constants.W_OK : constants.R_OK;
    expect(() => accessSync(path, asked)).toThrow(/EACCES/);
    return unlock;
  };
  const breakIndex = (folder: string): string =>
    write(
      git(folder, 'rev-parse', '--path-format=absolute', '--git-path', 'index'),
      'not an index',
    );
  const canopyEdits = async ({ a }: Pair): Promise<void> => {
    write(join(a.folder, '.gitignore'), 'dist/\n');
    write(join(a.folder, 'CLAUDE.md'), '# Rules\n');
    git(a.folder, 'add', '.gitignore', 'CLAUDE.md');
    git(a.folder, 'commit', '-qm', 'rules');
    await sourceControl.repairExistingWorkspaceRootWorktrees(a.ws);
    expect(git(a.folder, 'status', '--porcelain').split('\n')).toHaveLength(3);
  };
  const removalFails = (error: Error): void =>
    spied(jest.spyOn(gitModule, 'removeWorktree').mockRejectedValueOnce(error));
  const uncommitted = (folder: string, ...files: string[]): Stop => ({
    because: `the folder "${folder}" has uncommitted changes in ${files.map((file) => `"${file}"`).join(', ')}.`,
    ends: COMMIT,
    copy: CHANGES,
  });
  const stillHas = ({ folder }: Side, name: string): Stop => ({
    because: `the folder "${join(folder, 'repos')}" still has "${name}".`,
    ends: 'Move or delete what is there, then try again.',
    copy: LEFT,
  });
  const instructions = ({ folder }: Side, file: string): Stop => ({
    because: `the folder "${folder}" has instructions in "${file}" that may be yours.`,
    ends: `Move "${file}" out of the folder, then try again.`,
    copy: LEFT,
    fix: (): void => {
      chmodSync(join(folder, file), 0o600);
      renameSync(
        join(folder, file),
        join(root, `moved-out-${String(count++)}`),
      );
    },
  });
  const sameRepository = (...checkouts: [string, Side, string][]): Stop => {
    const names = checkouts.map(
      ([id, { ws }, path]) => `"${id}" in the project "${ws}" (at "${path}")`,
    );
    return {
      because: `${names.join(' and ')} are checkouts of the same repository, and a combined worktree can have only one.`,
      ends: "Decide which one to keep. Move the other one's folder out of its worktree and remove it from its project, then try again.",
      copy: SAME_REPOSITORY,
    };
  };
  const removedRepo = (one: Side): Stop => {
    addCheckout(one.ws, 'task', 'removed', repo(), 'topic/removed');
    return stillHas(one, 'removed');
  };
  const addSecond = (one: Side, second: string): Side => {
    configure(one.ws, { repos: membersOf({ a: one.repoPath, second }) });
    const work = addCheckout(one.ws, 'task', 'second', second, 'topic/second');
    return { ...one, checkout: dirname(work) };
  };
  const secondCheckout = ({ a }: Pair, second: string): Stop =>
    sameRepository(
      ['a', a, a.checkout],
      ['second', a, addSecond(a, second).checkout],
    );
  const cloned = (...clones: string[]): void => {
    const url = 'https://example.invalid/acme/app.git';
    const main = 'refs/remotes/origin/main';
    for (const clone of clones) {
      git(clone, 'remote', 'add', 'origin', url);
      git(clone, 'update-ref', main, 'main');
      git(clone, 'symbolic-ref', 'refs/remotes/origin/HEAD', main);
    }
  };
  const twoClones = (both: Pair): Stop => {
    const second = repo();
    cloned(both.a.repoPath, second);
    return secondCheckout(both, second);
  };
  const ownText =
    (file: string, text: (ws: string) => string) =>
    ({ a }: Pair): Stop => {
      rmSync(join(a.folder, file));
      write(join(a.folder, file), text(a.ws));
      return instructions(a, file);
    };
  const takenByAnother = (): Stop => {
    const stop: Stop = {
      because: '',
      ends: 'Try again.',
      copy: TAKEN,
      kept: 'It was kept.',
      late: (made) => {
        const taken = join(made, 'repos/a');
        write(join(taken, 'other.txt'), 'other work');
        stop.because = `something is already at "${taken}".`;
        restores.push(() =>
          expect(read(join(taken, 'other.txt'))).toBe('other work'),
        );
      },
    };
    return stop;
  };

  it.each<
    [
      string,
      Action,
      'plain' | 'checked out',
      (both: Pair) => Stop | Promise<Stop>,
    ]
  >([
    [
      'a repo that left the project',
      'combine',
      'checked out',
      ({ a }): Stop => removedRepo(a),
    ],
    [
      'a repo that left the project',
      'join',
      'checked out',
      ({ a }): Stop => removedRepo(a),
    ],
    [
      'a repo that left the joined project',
      'join',
      'checked out',
      ({ j }): Stop => ({
        ...removedRepo(j),
        options: { mode: 'update-source-workspace' },
      }),
    ],
    ['two clones of one repository', 'combine', 'checked out', twoClones],
    ['two clones of one repository', 'join', 'checked out', twoClones],
    [
      'one clone listed twice',
      'combine',
      'checked out',
      (both): Stop => secondCheckout(both, both.a.repoPath),
    ],
    [
      'the same repository in both projects',
      'join',
      'checked out',
      ({ a, j }): Stop => {
        const second = repo();
        cloned(a.repoPath, second, j.repoPath);
        rmSync(join(a.checkout, 'unsaved.txt'));
        const { checkout } = addSecond(a, second);
        return sameRepository(['second', a, checkout], ['j', j, j.checkout]);
      },
    ],
    [
      'uncommitted edits',
      'combine',
      'checked out',
      ({ a }): Stop => {
        write(join(a.folder, '.gitignore'), 'repos/\n# edited\n');
        write(join(a.folder, 'notes.txt'), 'root notes');
        return uncommitted(a.folder, '.gitignore', 'notes.txt');
      },
    ],
    [
      'uncommitted edits in the joined one',
      'join',
      'checked out',
      ({ j }): Stop => {
        write(join(j.folder, 'notes.txt'), 'root notes');
        return uncommitted(j.folder, 'notes.txt');
      },
    ],
    [
      'a line of the user’s in a file Canopy edited too',
      'combine',
      'checked out',
      async (both): Promise<Stop> => {
        await canopyEdits(both);
        write(join(both.a.folder, '.gitignore'), 'dist/\nrepos/\nmine.log\n');
        return uncommitted(both.a.folder, '.gitignore');
      },
    ],
    [
      'an index Git cannot read',
      'combine',
      'checked out',
      ({ a }): Stop => {
        breakIndex(a.folder);
        return {
          because: `Git couldn't check the folder "${a.folder}" for uncommitted changes.`,
          ends: 'Make sure Git works in that folder, then try again.',
          copy: UNCHECKED,
        };
      },
    ],
    [
      'no .git any more',
      'combine',
      'checked out',
      ({ a }): Stop => {
        rmSync(join(a.folder, '.git'));
        return {
          because: `Git couldn't check the folder "${a.folder}"`,
          copy: UNCHECKED,
        };
      },
    ],
    [
      'repos nobody can list',
      'combine',
      'plain',
      ({ a }): Stop => ({
        because: `the folder "${join(a.folder, 'repos')}" couldn't be read.`,
        ends: 'Check its permissions, then try again.',
        copy: UNCHECKED,
        fix: lock(join(a.folder, 'repos'), 0o311),
      }),
    ],
    [
      'a lock in Git',
      'combine',
      'checked out',
      ({ a }): Stop => {
        git(a.folder, 'worktree', 'lock', a.folder);
        const unlock = 'Unlock it with "git worktree unlock", then try again.';
        return {
          because: `the folder "${a.folder}" is locked in Git.`,
          ends: unlock,
          copy: ['A worktree folder is locked in Git.', unlock],
        };
      },
    ],
    [
      'lines added to CLAUDE.md',
      'combine',
      'plain',
      ownText(
        'CLAUDE.md',
        (ws) => `${getDefaultWorkspaceClaudeMd(ws)}\nRun make lint.\n`,
      ),
    ],
    [
      'a CLAUDE.md of its own beside a source repository',
      'combine',
      'plain',
      (both): Stop => {
        configure(both.a.ws, { sourceRepoPath: repo(ROOT_FILES) });
        return ownText('CLAUDE.md', () => '# Rules\n')(both);
      },
    ],
    [
      'a title in CLAUDE.md that was never its name',
      'combine',
      'plain',
      ownText('CLAUDE.md', () =>
        getDefaultWorkspaceClaudeMd('Read the docs first'),
      ),
    ],
    [
      'a CLAUDE.md nobody can read',
      'combine',
      'plain',
      ({ a }): Stop => {
        lock(join(a.folder, 'CLAUDE.md'), 0o000);
        return instructions(a, 'CLAUDE.md');
      },
    ],
    [
      'an AGENTS.md of its own',
      'combine',
      'plain',
      ownText('AGENTS.md', () => '# My rules\n'),
    ],
    [
      'an edited CLAUDE.md in the joined one',
      'join',
      'plain',
      ({ j }): Stop => {
        write(join(j.folder, 'CLAUDE.md'), '# Rules\n');
        return { ...instructions(j, 'CLAUDE.md'), fix: undefined };
      },
    ],
    [
      'a process that may still use it',
      'combine',
      'checked out',
      ({ a }): Stop => {
        const inUse = `The directory was retained at ${a.folder} because app-owned writers are still active (4242).`;
        removalFails(new WorktreeProcessCleanupError(inUse));
        return {
          because: `the folder "${a.folder}" may still be in use: ${inUse}`,
          ends: 'Stop anything running in it, then try again.',
          copy: IN_USE,
          kept: FOLDER_KEPT,
        };
      },
    ],
    [
      'an unfinished check for processes',
      'combine',
      'checked out',
      ({ a }): Stop => {
        const unfinished = 'App-owned writer inspection did not finish.';
        removalFails(
          new WorktreeProcessCleanupError(
            unfinished,
            'WORKTREE_WRITER_INSPECTION_INCOMPLETE',
          ),
        );
        return {
          because: `the check for processes still using the folder "${a.folder}" didn't finish: ${unfinished}`,
          ends: 'Try again.',
          copy: UNCHECKED,
          kept: FOLDER_KEPT,
        };
      },
    ],
    [
      'a folder that cannot be moved out of the way',
      'combine',
      'checked out',
      ({ a }): Stop => {
        ignoreEnvIn(a.folder);
        write(join(a.folder, 'sealed/part.txt'), 'part');
        git(a.folder, 'add', 'sealed');
        git(a.folder, 'commit', '-qm', 'sealed');
        lock(a.folder, 0o555);
        return {
          because: `the folder "${a.folder}" may still be in use: `,
          copy: IN_USE,
          kept: FOLDER_KEPT,
        };
      },
    ],
    [
      'another checkout that takes its place meanwhile',
      'combine',
      'checked out',
      takenByAnother,
    ],
    [
      'another checkout that takes its place meanwhile',
      'join',
      'checked out',
      takenByAnother,
    ],
    [
      'a folder that appears in it meanwhile',
      'combine',
      'checked out',
      ({ a }): Stop => ({
        ...stillHas(a, 'late'),
        kept: FOLDER_KEPT,
        late: () => void write(join(a.folder, 'repos/late/work.txt'), 'late'),
      }),
    ],
    [
      'a file that appears in the joined one meanwhile',
      'join',
      'checked out',
      ({ j }): Stop => ({
        ...uncommitted(j.folder, 'late.txt'),
        kept: FOLDER_KEPT,
        late: () => void write(join(j.folder, 'late.txt'), 'late'),
      }),
    ],
    [
      'a file that appears in a checkout it was to drop',
      'join',
      'checked out',
      (both): Stop => {
        shareRepoOf(both);
        const { checkout } = both.a;
        return {
          ...uncommitted(checkout, 'late.txt'),
          kept: FOLDER_KEPT,
          late: () => void write(join(checkout, 'late.txt'), 'late'),
        };
      },
    ],
    [
      'a CLAUDE.md edited meanwhile',
      'combine',
      'plain',
      ({ a }): Stop => ({
        ...instructions(a, 'CLAUDE.md'),
        fix: undefined,
        kept: FOLDER_KEPT,
        late: () => void write(join(a.folder, 'CLAUDE.md'), '# Late rules\n'),
      }),
    ],
  ])(
    'are all still there, and the person is told why, when %s stops a %s (%s folder)',
    async (_found, action, kind, arrange) => {
      const both = seedPair(kind === 'plain');
      const stop = await arrange(both);
      const {
        late,
        options,
        fix,
        kept = 'Nothing was moved or removed.',
      } = stop;
      const before = projects();
      let expected = await stateOf(both);
      let made: string | undefined;
      onFolderMade(async (folder) => {
        made = folder;
        late?.(folder);
        expected = await stateOf(both);
      });
      const answer = await run(action, both, options);
      expect(await stateOf(both)).toEqual(expected);
      if (late) expect(made).toBeDefined();
      if (stop.copy !== TAKEN) {
        expect(projects()).toEqual(before);
        expect(made === undefined || !existsSync(made)).toBe(true);
      }
      const reason = `Couldn't ${action} because ${stop.because}`;
      if (stop.ends) expect(answer).toBe(`${reason} ${kept} ${stop.ends}`);
      else expect(answer).toContain(reason);

      const [title, advice] = stop.copy;
      const stable = await shownToPerson(thrown, channelOf(action));
      expect(stable).toMatchObject({
        appError: {
          kind: 'input',
          copy: { title, description: `${kept} ${advice}` },
        },
      });
      for (const name of [root, both.a.ws, both.j.ws, '.txt', 'topic/'])
        expect(JSON.stringify(stable)).not.toContain(name);
      expect(
        await shownToPerson(thrown, channelOf(action), true),
      ).toMatchObject({ appError: { copy: { title, description: answer } } });

      if (!fix) return;
      fix();
      expect(await run(action, both, options)).toBe('done');
      expect(isLink(both.a.folder)).toBe(true);
      expect(read(join(both.a.checkout, 'unsaved.txt'))).toBe('a work');
    },
  );

  const allGone = ({ a, j }: Pair, action: Action): boolean =>
    isLink(a.folder) &&
    (action === 'combine' || isLink(j.folder)) &&
    [a, j].every(({ folder }) => {
      const env = join(folder, '.env');
      return action === 'combine' && folder === j.folder
        ? true
        : !existsSync(env);
    });
  const FAILURES: Record<
    'a chat starts' | 'the app quits' | 'the move cannot be saved',
    (
      action: Action,
      gone: () => void,
    ) => { answer: string; then?: () => Promise<unknown> }
  > = {
    'a chat starts': (_action, gone) => {
      const scope: sessionChatScope.SessionChatScopeRead = {
        tabsFile: { version: 1, tabs: [], activeTabId: '' },
        daemon: {
          runtimeByChatId: {},
          queue: [],
          turnByChatId: {},
          staleChatIds: new Set(),
          archivedChatIds: new Set(),
        },
      };
      spied(
        jest
          .spyOn(sessionChatScope, 'readSessionChatScope')
          .mockResolvedValue(scope),
      );
      spied(
        jest
          .spyOn(combineChats, 'discardDestinationChats')
          .mockResolvedValue(undefined),
      );
      jest
        .mocked(daemonChatMigrate.adhocMigrateTabsOnDaemon)
        .mockImplementation(() => {
          gone();
          return Promise.reject(
            new CanopyOperationError({
              kind: 'failed_precondition',
              message: 'A chat is running.',
              details: { reason: 'source_chat_running' },
              retry: { kind: 'never' },
            }),
          );
        });
      return {
        answer: 'Stop active chats before adding a repo to this worktree.',
      };
    },
    'the app quits': (_action, gone) => {
      spied(
        jest
          .spyOn(combineCore, 'recordLedgerIntentOfWorktreeMove')
          .mockImplementationOnce(() => {
            gone();
            return Promise.reject(
              new combineChats.CombineUnfinishedError('The app quit'),
            );
          }),
      );
      return { answer: 'The app quit', then: settleSetAsides };
    },
    'the move cannot be saved': (action, gone) => {
      saveFails(gone);
      return { answer: NOT_SAVED[action] };
    },
  };
  function saveFails(step: () => void): void {
    ledgerAnswers('not_durable');
    jest
      .mocked(ledgerLifecycle.recordLedgerMoveIntent)
      .mockImplementation(() => {
        step();
        return Promise.resolve('not_durable');
      });
  }

  it.each<[Action, string, keyof typeof FAILURES]>([
    ['combine', 'checked out', 'a chat starts'],
    ['combine', 'checked out', 'the app quits'],
    ['combine', 'plain', 'the move cannot be saved'],
    ['join', 'checked out', 'a chat starts'],
    ['join', 'checked out', 'the app quits'],
    ['join', 'plain', 'the move cannot be saved'],
    ['join', 'sharing a repository', 'a chat starts'],
    ['join', 'sharing a repository', 'the app quits'],
  ])(
    'come back, the ones Git ignores too, after a %s took its folders away (%s) and %s',
    async (action, kind, failure) => {
      const both = seedPair(kind === 'plain');
      const { a, j } = both;
      if (kind !== 'plain') ignoreEnvIn(a.folder, j.folder);
      if (kind === 'sharing a repository') {
        shareRepoOf(both);
        ignoreEnvIn(a.checkout);
      }
      const [before, listedBefore] = [await stateOf(both), projects()];
      let gone = false;
      const { answer, then } = FAILURES[failure](action, () => {
        gone = allGone(both, action);
      });
      expect(await run(action, both)).toBe(answer);
      expect(gone).toBe(true);
      if (then) {
        expect(setAsideIn(a)).not.toEqual([]);
        await then();
      } else expect(projects()).toEqual(listedBefore);
      expect(await stateOf(both)).toEqual(before);
    },
  );

  const onRootRestore = (step: () => void): void => {
    const restoreRoot = combineCore.restoreConsumedRoot;
    spied(
      jest
        .spyOn(combineCore, 'restoreConsumedRoot')
        .mockImplementationOnce(async (...args) => {
          step();
          await restoreRoot(...args);
        }),
    );
  };
  const watchLog = (): jest.SpyInstance => {
    const warn = jest.spyOn(mainProcessLogging, 'logMainProcessWarn');
    spied(warn);
    return warn;
  };

  it('are kept aside and named when another checkout is in their place, and the next start puts them back', async () => {
    const both = seedPair();
    const { folder } = both.a;
    ignoreEnvIn(folder);
    const before = await stateOf(both);
    saveFails(() => expect(isLink(folder)).toBe(true));
    onRootRestore(() =>
      write(join(folder, '.git'), 'gitdir: /somewhere/else\n'),
    );
    const warn = watchLog();
    const answer = await run('combine', both);
    const [aside = ''] = setAsideIn(both.a);
    expect(answer).toContain(NOT_SAVED.combine);
    expect(answer).toContain(
      `Couldn't put back the folder "${folder}", so what is left of it was kept at "${aside}": Another checkout is there now.`,
    );
    expect(read(join(aside, '.env'))).toBe('TOKEN=1');
    expect(await listed(both.a.ws)).toEqual([UUID]);
    const presented = await shownToPerson(thrown, channelOf('combine'));
    expect(presented).toMatchObject({ appError: { kind: 'defect' } });
    expect(JSON.stringify(presented)).not.toContain(root);
    expect(JSON.stringify(presented)).not.toContain(both.a.ws);
    expect(warn).toHaveBeenCalledWith(
      '[combine] A rollback could not put everything back',
      expect.objectContaining({}),
    );
    expect(JSON.stringify(warn.mock.calls)).toContain(aside);

    rmSync(join(folder, '.git'));
    await settleSetAsides();
    expect(await stateOf(both)).toEqual(before);
  });

  it('are never overwritten by an older CLAUDE.md, and one that cannot be put back is named', async () => {
    const newer = seedPair(true);
    saveFails(() => expect(isLink(newer.a.folder)).toBe(true));
    const claude = join(newer.a.folder, 'CLAUDE.md');
    onRootRestore(() => write(claude, '# Newer rules\n'));
    expect(await run('combine', newer)).toBe(NOT_SAVED.combine);
    expect(Object.fromEntries(filesIn(newer.a.folder))).toEqual({
      [claude]: '# Newer rules\n',
      [join(newer.a.folder, 'AGENTS.md')]: 'link to CLAUDE.md',
      [join(newer.a.checkout, 'README')]: 'repo',
      [join(newer.a.checkout, 'unsaved.txt')]: 'a work',
    });

    const stuck = seedPair(true);
    saveFails(() => expect(isLink(stuck.a.folder)).toBe(true));
    let made = '';
    onFolderMade((folder) => {
      made = folder;
      return Promise.resolve();
    });
    onRootRestore(() => {
      mkdirSync(stuck.a.folder);
      lock(stuck.a.folder, 0o555);
    });
    expect(await run('combine', stuck)).toContain(
      `Couldn't put back "${join(stuck.a.folder, 'CLAUDE.md')}": `,
    );
    expect(read(join(made, 'repos/a/unsaved.txt'))).toBe('a work');
  });

  const commitSealed = (checkout: string): string => {
    const part = write(join(checkout, 'sealed/inner/part.txt'), 'part');
    git(checkout, 'add', 'sealed');
    git(checkout, 'commit', '-qm', 'sealed');
    return part;
  };

  it('are kept in both versions when a dropped checkout comes back and one was written there since', async () => {
    const both = seedPair();
    shareRepoOf(both);
    const { checkout } = both.a;
    ignoreEnvIn(checkout);
    const part = commitSealed(checkout);
    const move = combineCore.moveCheckoutToFreePath;
    let dropped = false;
    spied(
      jest
        .spyOn(combineCore, 'moveCheckoutToFreePath')
        .mockImplementationOnce(async (...args) => {
          dropped = !existsSync(checkout);
          write(part, 'new text');
          await move(...args);
        }),
    );
    const answer = await run('join', both);
    expect(dropped).toBe(true);
    const [aside = ''] = setAsideIn(both.a);
    expect(answer).toContain(
      `Couldn't put back the folder "${checkout}", so what is left of it was kept at "${aside}": Newer files are there now: "${part}".`,
    );
    expect(read(part)).toBe('new text');
    expect(read(join(aside, 'sealed/inner/part.txt'))).toBe('part');
    expect(read(join(checkout, 'README'))).toBe('repo');
    expect(read(join(checkout, '.env'))).toBe('TOKEN=1');
    expect(git(checkout, 'status', '--porcelain')).toBe(
      'M sealed/inner/part.txt',
    );
    expect(branchOf(checkout)).toBe('topic/a');
    expect(read(join(both.j.folder, 'repos/a/unsaved.txt'))).toBe('task work');
  });

  it('do not stop a combine when Git deletes the old folder only partway, and the next start deletes the rest', async () => {
    const both = seedPair();
    const { a } = both;
    commitSealed(a.folder);
    lock(join(a.folder, 'sealed'), 0o555);
    expect(await run('combine', both)).toBe('done');
    expect(isLink(a.folder)).toBe(true);
    expect(read(join(a.checkout, 'unsaved.txt'))).toBe('a work');
    const left = setAsideIn(a);
    expect(left).toHaveLength(1);
    const sealed = join(left[0] ?? '', 'sealed');
    if (existsSync(sealed)) chmodSync(sealed, 0o755);
    await settleSetAsides();
    expect([setAsideIn(a), recordsOf(a)]).toEqual([[], []]);
  });

  it.each([
    ['a new file', 'late.txt', 'temporary'],
    ['a new file', 'late.txt', 'update-source-workspace'],
    ['a file Git ignores', '.env', 'temporary'],
  ])(
    'that a person wrote in a checkout the failed combine had added are kept: %s, %s (%s)',
    async (_what, file, mode) => {
      const both = seedPair(true);
      write(join(both.j.repoPath, '.git/info/exclude'), '.env\n');
      let added = join(both.a.folder, 'repos/j');
      const writeLate = (): void => {
        expect(existsSync(join(added, '.git'))).toBe(true);
        write(join(added, file), 'late work');
      };
      const updates = mode === 'update-source-workspace';
      if (updates)
        spied(
          jest
            .spyOn(combineCore, 'buildUpdatedSourceWorkspaceResponse')
            .mockImplementationOnce(() => {
              writeLate();
              return Promise.reject(new Error('could not be reloaded'));
            }),
        );
      else {
        saveFails(writeLate);
        onFolderMade((made) => {
          added = join(made, 'repos/j');
          return Promise.resolve();
        });
      }
      const warn = watchLog();
      expect(await run('combine', both, { mode })).toBe(
        updates ? 'could not be reloaded' : NOT_SAVED.combine,
      );
      expect(read(join(added, file))).toBe('late work');
      expect(read(join(both.a.checkout, 'unsaved.txt'))).toBe('a work');
      const reason: unknown = expect.stringContaining(file);
      expect(warn).toHaveBeenCalledWith(
        '[combine] A failed combine left something in place',
        { reason },
      );
    },
  );

  it.each<
    [string, string, (ws: string, name: string) => void, (ws: string) => void]
  >([
    [
      'its worktree folder was already there',
      'already exists in the combined project',
      (ws, name): void =>
        void unsaved(
          join(getWorkspaceWorktreesRootDir(ws), name),
          'other work',
        ),
      (ws): void =>
        expect(filesIn(getWorkspaceWorktreesRootDir(ws))).toEqual([
          [expect.stringMatching(/unsaved\.txt$/), 'other work'],
        ]),
    ],
    [
      'its worktree list is missing',
      NOT_SAVED.combine,
      (ws): void =>
        onFolderMade(() => {
          rmSync(at(ws, 'worktrees.json'));
          return Promise.resolve();
        }),
      (ws): void => expect(existsSync(at(ws, 'workspace.json'))).toBe(true),
    ],
    [
      'a worktree was listed there during the cleanup',
      NOT_SAVED.combine,
      (ws): void => {
        const readList = workspacePersistence.readWorkspaceWorktreesDetailed;
        let added = false;
        spied(
          jest
            .spyOn(workspacePersistence, 'readWorkspaceWorktreesDetailed')
            .mockImplementation(async (...args) => {
              const list = await readList(...args);
              const saves = jest.mocked(ledgerLifecycle.recordLedgerMoveIntent);
              if (!added && args[0] === ws && saves.mock.calls.length > 0) {
                added = true;
                writeRows(ws, row(OTHER, 'other', 'topic/other'));
              }
              return list;
            }),
        );
      },
      (ws): void => expect(rowsOf(ws).map(({ uuid }) => uuid)).toEqual([OTHER]),
    ],
  ])(
    'and the new project stay after a failed combine when %s',
    async (_when, says, arrange, check) => {
      const both = seedPair(true);
      ledgerAnswers('not_durable');
      let made = '';
      onNamePicked((ws, name) => {
        made = ws;
        arrange(ws, name);
        return Promise.resolve();
      });
      expect(await run('combine', both)).toContain(says);
      expect([both.a.ws, both.j.ws, '']).not.toContain(made);
      check(made);
      expect(existsSync(at(made, 'workspace.json'))).toBe(true);
      expect(read(join(both.a.checkout, 'unsaved.txt'))).toBe('a work');
    },
  );

  it('stay when the sandbox check refuses a combine, which its key can retry though the list was unreadable', async () => {
    const both = seedPair(true);
    const temp = project(
      { a: both.a.repoPath, j: both.j.repoPath },
      { temporary: true },
    );
    const refusal = 'The sandbox state could not be read.';
    const admit = jest
      .spyOn(workspacePersistence, 'admitWorktreeBeforeCheckout')
      .mockImplementation(() => {
        writeRows(temp, { uuid: OTHER, displayName: 'other' });
        return Promise.reject(
          new LocalSandboxStateError('sandbox_state_unavailable', refusal),
        );
      });
    spied(admit);
    const options = { idempotencyKey: randomUUID() };
    expect(await run('combine', both, options)).toBe(refusal);
    writeRows(temp);
    expect(await run('combine', both, options)).toBe(refusal);
    expect(admit).toHaveBeenCalledTimes(2);
    expect(read(join(both.a.checkout, 'unsaved.txt'))).toBe('a work');
  });

  it.each<
    [string, 'plain' | 'checked out', (both: Pair) => void | Promise<void>]
  >([
    [
      'Finder’s .DS_Store',
      'checked out',
      ({ a }): void => void write(join(a.folder, '.DS_Store'), 'finder'),
    ],
    ['edits only Canopy made', 'checked out', canopyEdits],
    [
      'no checkout of the source repository its project has',
      'plain',
      ({ a }): void =>
        void configure(a.ws, { sourceRepoPath: repo(ROOT_FILES) }),
    ],
    [
      'an AGENTS.md that is a copy of its CLAUDE.md',
      'plain',
      ({ a }): void => {
        rmSync(join(a.folder, 'AGENTS.md'));
        write(join(a.folder, 'AGENTS.md'), getDefaultWorkspaceClaudeMd(a.ws));
      },
    ],
  ])(
    'do not stop a combine when the folder has only %s (%s)',
    async (_what, kind, arrange) => {
      const both = seedPair(kind === 'plain');
      await arrange(both);
      expect(await run('combine', both)).toBe('done');
      expect(isLink(both.a.folder)).toBe(true);
      expect(read(join(both.a.checkout, 'unsaved.txt'))).toBe('a work');
    },
  );

  it.each([false, true])(
    'do not stop a combined worktree nobody edited from being combined again (its project renamed: %s)',
    async (renamed) => {
      const both = seedPair(true);
      const more = project({ k: repo() });
      let combined = '';
      let folder = '';
      onNamePicked((ws, name) => {
        combined = ws;
        folder = join(getWorkspaceWorktreesRootDir(ws), name);
        return Promise.resolve();
      });
      expect(await run('combine', both)).toBe('done');
      expect(read(join(folder, 'CLAUDE.md'))).not.toBeNull();
      if (renamed) {
        const index = at('index.json');
        const named = new RegExp(
          `("id":\\s*"${combined}",\\s*"name":\\s*)"[^"]*"`,
        );
        write(index, (read(index) ?? '').replace(named, '$1"Renamed"'));
        const { file } = await readAllSidebarItemsSnapshot({
          persistRemovalCleanup: false,
        });
        expect(file.items).toContainEqual(
          expect.objectContaining({ id: combined, name: 'Renamed' }),
        );
      }
      expect(
        await run('combine', both, {
          sourceWorkspaceId: combined,
          joinWorkspaceId: more,
        }),
      ).toBe('done');
      expect(isLink(folder)).toBe(true);
      expect(read(join(both.a.checkout, 'unsaved.txt'))).toBe('a work');
    },
  );

  it.each<[Action, string]>([
    ['combine', 'a new project'],
    ['combine', 'an existing project'],
    ['join', 'an existing project'],
    ['combine', 'its own project'],
    ['join', 'its own project'],
  ])(
    'stay where they were when the paired device is unpaired before the first move of a %s into %s',
    async (action, into) => {
      const both = seedPair();
      const { a, j } = both;
      if (into === 'an existing project')
        project({ a: a.repoPath, j: j.repoPath }, { temporary: true });
      const updates = into === 'its own project';
      const options = updates ? { mode: 'update-source-workspace' } : {};
      const everything = async (): Promise<unknown> => [
        await stateOf(both),
        projects(),
        settingsOf(a.ws),
      ];
      const before = await everything();
      let paired = true;
      let made = '';
      const onThisComputer = pairedWhile(() => {
        const answer = paired;
        if (updates) paired = false;
        return answer;
      });
      onFolderMade((folder) => {
        made = folder;
        paired = false;
        return Promise.resolve();
      });
      expect(await run(action, both, options)).toBe(REVOKED);
      expect(paired).toBe(false);
      expect(made === '').toBe(updates);
      expect(existsSync(made)).toBe(false);
      expect(await everything()).toEqual(before);
      onThisComputer();
      expect(await run(action, both, options)).toBe('done');
    },
  );

  it('go on moving when the paired device is unpaired after the first move of a combine', async () => {
    const both = seedPair();
    const move = gitModule.moveWorktree;
    let moves = 0;
    spied(
      jest.spyOn(gitModule, 'moveWorktree').mockImplementation((...args) => {
        moves += 1;
        return move(...args);
      }),
    );
    pairedWhile(() => moves === 0);
    expect(await run('combine', both)).toBe('done');
    expect(moves).toBeGreaterThan(0);
    expect(read(join(both.a.checkout, 'unsaved.txt'))).toBe('a work');
  });

  it.each<[Action, 'temporary' | 'update-source-workspace']>([
    ['combine', 'temporary'],
    ['join', 'temporary'],
    ['join', 'update-source-workspace'],
  ])(
    'move with an ordinary %s (%s), which links the old folder and drops what Git ignores in it',
    async (action, mode) => {
      const both = seedPair();
      const { a, j } = both;
      ignoreEnvIn(a.folder, j.folder);
      const updates = mode === 'update-source-workspace';
      const target = updates
        ? a.ws
        : project({ a: a.repoPath, j: j.repoPath }, { temporary: true });
      expect(await run(action, both, { mode })).toBe('done');
      const combined = at(target, 'worktrees/task');
      expect(readdirSync(dirname(combined))).toEqual(['task']);
      expect(readdirSync(join(combined, 'repos')).sort()).toEqual(['a', 'j']);
      expect(branchOf(join(combined, 'repos/a'))).toBe('topic/a');
      expect(read(join(combined, 'repos/a/unsaved.txt'))).toBe('a work');
      expect(isLink(a.folder)).toBe(!updates);
      expect(realpathSync(a.folder)).toBe(combined);
      expect(await listed(a.ws)).toEqual(updates ? [UUID] : []);
      if (!updates) {
        expect(await listed(target)).toEqual([UUID]);
        expect(read(join(a.folder, '.env'))).toBeNull();
      }
      if (action === 'combine') return;
      expect(read(join(combined, 'repos/j/unsaved.txt'))).toBe('j work');
      expect(isLink(j.folder)).toBe(true);
      expect(realpathSync(j.folder)).toBe(combined);
      expect(await listed(j.ws)).toEqual([]);
    },
  );
});

describe('repairing a worktree', () => {
  const folderA = ({ checkout }: Project): string =>
    join(checkout, 'repos', 'a');

  it.each<[string, (shared: string) => void, object, string, string]>([
    [
      'the existing branch it was created for',
      (shared): void => void git(shared, 'branch', 'feature'),
      { existingBranch: 'feature' },
      'feature',
      'main',
    ],
    [
      'a branch only origin has',
      (shared): void => {
        const origin = join(root, `origin-${String(count++)}.git`);
        git(shared, 'init', '-q', '--bare', origin);
        git(shared, 'remote', 'add', 'origin', origin);
        git(shared, 'push', '-q', 'origin', 'HEAD:refs/heads/remote-only');
        git(shared, 'update-ref', '-d', 'refs/remotes/origin/remote-only');
      },
      { existingBranch: 'remote-only' },
      'remote-only',
      'main',
    ],
    [
      'a new branch when the existing one is gone',
      (): void => undefined,
      { existingBranch: 'gone' },
      'task',
      'main',
    ],
    [
      'a new branch from the base it tracks',
      (shared): void => {
        git(shared, 'checkout', '-qb', 'base');
        git(shared, 'commit', '-qm', 'base', '--allow-empty');
        git(shared, 'checkout', '-q', 'main');
      },
      { trackedRepoBaseBranches: { a: 'base' } },
      'task',
      'base',
    ],
  ])('checks out %s', async (_what, arrange, request, branch, tip) => {
    const shared = repo();
    arrange(shared);
    const task = seed({ a: shared });
    expect(await repair(task.ws, request)).toEqual({
      id: UUID,
      branchName: 'task',
      createdAt: CREATED_AT,
      ...('trackedRepoBaseBranches' in request && request),
    });
    expect(branchOf(folderA(task))).toBe(branch);
    expect(git(folderA(task), 'rev-parse', 'HEAD')).toBe(
      git(shared, 'rev-parse', tip),
    );
    expect(rowsOf(task.ws)[0]).toMatchObject(READY);
  });

  it('makes no branch while origin cannot be checked, and says so', async () => {
    const shared = repo();
    git(shared, 'remote', 'add', 'origin', join(data, 'missing-origin.git'));
    const task = seed({ a: shared });
    const thrown = await repair(task.ws, { existingBranch: 'feature' }).catch(
      (error: unknown) => error,
    );
    expect(thrown).toMatchObject({
      message:
        'Couldn\'t check origin for branch "feature" in "a". Try again when origin is reachable.',
    });
    expect(await shownToPerson(thrown)).toMatchObject(ORIGIN_UNCHECKED);
    expect(existsSync(folderA(task))).toBe(false);
    expect(git(shared, 'branch', '--list', 'task')).toBe('');
  });

  it('writes back lost project files, CLAUDE.md only when asked, and nothing without a source repository', async () => {
    for (const restoreClaudeMd of [true, false]) {
      const { ws, source, checkout } = seed({ a: repo() });
      write(join(source, 'CLAUDE.md'), '# Project\n');
      rmSync(join(checkout, '.gitignore'));
      rmSync(join(checkout, 'canopy.json'));
      await repair(ws, { restoreClaudeMd });
      expect(read(join(checkout, '.gitignore'))).toContain('repos/');
      expect(existsSync(join(checkout, 'canopy.json'))).toBe(true);
      expect(existsSync(join(checkout, 'CLAUDE.md'))).toBe(restoreClaudeMd);
    }

    const [a, b] = [repo(), repo()];
    const { ws, source, checkout } = seed({ a, b });
    const url = 'https://example.com/b.git';
    configure(ws, {
      repos: membersOf({ a, b }).map((member) => ({
        ...member,
        ...(member.id === 'b' && { source: 'manifest', manifestUrl: url }),
      })),
    });
    rmSync(join(source, 'canopy.json'));
    rmSync(join(checkout, 'canopy.json'));
    write(join(checkout, '.gitignore'), 'node_modules/\r\n');
    await repair(ws);
    expect(JSON.parse(read(join(checkout, 'canopy.json')) ?? '')).toEqual({
      version: 1,
      repos: [{ id: 'b', name: 'b', url }],
    });
    expect(read(join(checkout, '.gitignore'))).toBe(
      'node_modules/\r\nrepos/\r\n',
    );

    const orphan = seed({ a });
    configure(orphan.ws, { sourceRepoPath: undefined });
    await expect(repair(orphan.ws)).rejects.toThrow(
      'Project does not have a source repository',
    );
    expect(existsSync(folderA(orphan))).toBe(false);
    expect(rowsOf(orphan.ws)[0]).not.toMatchObject(READY);
  });

  it.each([
    ['whose creation it finishes', true, true],
    ['that was only damaged', false, true],
    ['that is not listed', false, false],
  ])(
    'announces a worktree %s as ready only if that is news or messages wait for it, and releases them',
    async (_which, finishes, isListed) => {
      const task = seed(
        { a: repo() },
        { record: finishes ? 'recovery-required' : null },
      );
      if (!isListed) writeRows(task.ws);
      jest.mocked(triggerDiscovery).mockClear();
      const payload = {
        projectId: task.ws,
        worktreeId: UUID,
        branchName: 'task',
      };
      const announced = { channel: IPC_CHANNELS.worktreeGitReady, payload };
      expect(await repair(task.ws)).toEqual({
        id: UUID,
        branchName: 'task',
        ...(finishes && { createdAt: CREATED_AT }),
      });
      expect(mockSent).toEqual(finishes ? [announced] : []);
      expect(triggerDiscovery).toHaveBeenCalledTimes(1);
      expect(triggerDiscovery).toHaveBeenCalledWith(
        task.ws,
        UUID,
        expect.any(Function),
      );
      expect(branchOf(getWorkspaceWorktreeRepoDir(task.ws, UUID, 'a'))).toBe(
        'task',
      );
      if (!isListed) expect(rowsOf(task.ws)).toEqual([]);

      mockSent.length = 0;
      gitSetup.beginWorktreeGitSetup(task.ws, UUID);
      const waiting = gitSetup.waitForWorktreeGitSetup(task.ws, UUID);
      await repair(task.ws);
      expect(await waiting).toBe('ready');
      expect(mockSent).toEqual([announced]);
    },
  );
});

describe('a repair a window asks the background service for', () => {
  interface Peer {
    sent: [string, { _meta?: { idempotencyKey: string } }, unknown][];
    track: jest.Mock;
    closing: AbortController;
    offered: boolean;
    session: () => Promise<DaemonWorktreeRepoMembershipClient>;
  }
  const identity = { workspaceId: 'peer-repair', worktreeId: UUID };
  const plain = { ...identity, branchName: 'task' };
  const completion = {
    ...plain,
    createdAt: 'c2',
    completedBranchName: 'ready',
  };
  const ready = (branchName: string): object => ({
    channel: IPC_CHANNELS.worktreeGitReady,
    payload: {
      projectId: identity.workspaceId,
      worktreeId: UUID,
      branchName,
    },
  });
  const failure = (
    kind: CanopyErrorPayload['kind'],
    message: string,
    extra: Partial<CanopyErrorPayload> = {},
  ): CanopyOperationError =>
    new CanopyOperationError({
      kind,
      message,
      retry: { kind: 'never' },
      ...extra,
    });
  const refusedWith = (
    code: string,
    details: object,
    kind: string,
  ): object => ({
    payload: {
      kind: 'unavailable',
      code: `core.worktree.repair.${code}`,
      details,
      retry: { kind },
    },
  });
  const ask = (request: object = plain): Promise<unknown> =>
    ipc(IPC_CHANNELS.workspaceRepairWorktree, request, WINDOW);
  const readyEvents = (): unknown[] =>
    mockSent.filter(({ channel }) => channel === IPC_CHANNELS.worktreeGitReady);
  const serve = (...answers: unknown[]): Peer => {
    const peer: Peer = {
      track: jest.fn(),
      sent: [],
      closing: new AbortController(),
      offered: true,
      session: () =>
        Promise.resolve({
          manifest: { has: () => peer.offered },
          signal: peer.closing.signal,
          instruction: jest
            .fn()
            .mockImplementation((...sent: Peer['sent'][number]) => {
              peer.sent.push(sent);
              const answer = answers.shift();
              return answer instanceof Error
                ? Promise.reject(answer)
                : Promise.resolve(answer);
            }),
        }),
    };
    getElectronDaemonHealth().observe({ kind: 'reached' });
    restores.push(
      registerDesktopDaemonWorktreeRepairRoute(peer.track, () =>
        peer.session(),
      ),
    );
    return peer;
  };
  afterEach(() => gitSetup.endWorktreeGitSetup(identity.workspaceId, UUID));

  it('is sent once under its own key, like removing a repo, and is refused when the service does not offer it', async () => {
    const peer = serve(completion, { folderRemoved: true });
    restores.push(
      registerDaemonWorktreeRepoMembershipRoute(
        createDaemonWorktreeRepoMembershipRoute({
          session: () => peer.session(),
          track: peer.track,
          unreachableReason: () => null,
        }),
      ),
    );
    const remove = (): Promise<unknown> =>
      ipc(
        IPC_CHANNELS.workspaceRemoveRepoFromWorktree,
        { ...identity, repoId: 'api', path: 'ignored' },
        WINDOW,
      );
    const request = { ...plain, _meta: { idempotencyKey: 'ignored' } };
    expect(await ask(request)).toEqual({
      id: UUID,
      branchName: 'task',
      createdAt: 'c2',
    });
    expect(readyEvents()).toEqual([ready('ready')]);
    await remove();
    const idempotencyKey: unknown = expect.stringMatching(/^[a-f0-9-]{36}$/);
    const execution: unknown = expect.any(Object);
    const sent = [
      [
        'core.worktree.repair',
        { ...plain, restoreClaudeMd: true, _meta: { idempotencyKey } },
        expect.objectContaining({ execution }),
      ],
      [
        'core.worktree.repo.remove',
        { ...identity, repoId: 'api' },
        expect.anything(),
      ],
    ];
    expect(peer.sent).toEqual(sent);
    expect(peer.track).toHaveBeenCalledTimes(2);
    peer.offered = false;
    const unavailable = { payload: { kind: 'unavailable' } };
    await expect(ask(request)).rejects.toMatchObject(unavailable);
    await expect(remove()).rejects.toMatchObject(unavailable);
    expect(peer.sent).toEqual(sent);
  });

  it('says nothing happened when it never reached the service', async () => {
    const refused = async (reason: string): Promise<void> => {
      await expect(ask()).rejects.toMatchObject(
        refusedWith(
          'daemonUnavailable',
          { reason, effects: 'none' },
          'same_request',
        ),
      );
    };
    serve().session = (): Promise<never> =>
      Promise.reject(
        markUnreachable(new Error('no daemon'), 'connect_timeout'),
      );
    await refused('connect_timeout');
    const unserved = serve();
    unserved.offered = false;
    await refused('operation_unadvertised');
    expect(unserved.sent).toEqual([]);
    const notForwarded = failure('unavailable', 'Not accepting this call now.');
    const { closing } = serve(notForwarded);
    spied(
      jest
        .spyOn(daemonConnection, 'isElectronDaemonPreForwardRefusal')
        .mockImplementation((error) => {
          if (error === notForwarded) closing.abort();
          return error === notForwarded;
        }),
    );
    await refused('not_forwarded');
    expect(readyEvents()).toEqual([]);
  });

  it('says it may have happened when the answer was lost, resends nothing, and later announces the worktree ready once', async () => {
    const lost = [
      failure('unavailable', 'The connection closed.'),
      failure('not_found', 'The client lease expired.', {
        retry: { kind: 'same_idempotency_key' },
      }),
      { ...plain, worktreeId: OTHER },
    ];
    gitSetup.beginWorktreeGitSetup(identity.workspaceId, UUID);
    const waiting = gitSetup.waitForWorktreeGitSetup(
      identity.workspaceId,
      UUID,
    );
    const { sent } = serve(...lost, plain, plain, completion, plain);
    for (const index of lost.keys()) {
      await expect(ask()).rejects.toMatchObject(
        refusedWith('outcomeUnknown', { effects: 'unknown' }, 'after_refresh'),
      );
      expect(sent).toHaveLength(index + 1);
    }
    expect(readyEvents()).toEqual([]);
    await ask();
    expect(
      new Set(sent.map(([, { _meta }]) => _meta?.idempotencyKey)).size,
    ).toBe(lost.length + 1);
    expect(await waiting).toBe('ready');
    expect(readyEvents()).toEqual([ready('task')]);
    await ask();
    expect(readyEvents()).toHaveLength(1);
    gitSetup.beginWorktreeGitSetup(identity.workspaceId, UUID);
    await ask();
    await ask();
    expect(readyEvents()).toEqual([ready('task'), ready('ready')]);
  });

  it('passes on the service’s own refusals, and shows what a person can do about them', async () => {
    const originUnchecked = failure(
      'failed_precondition',
      'Couldn\'t check origin for branch "feature" in "api". Try again when origin is reachable.',
      {
        code: 'core.worktree.originUnchecked',
        details: { reason: 'origin-unchecked' },
      },
    );
    const refusals = [
      failure(
        'not_found',
        'This operation requires a live client lease on this connection.',
      ),
      failure('failed_precondition', 'Refused.', {
        code: 'core.worktree.invalidState',
      }),
      originUnchecked,
    ];
    const peer = serve(...refusals);
    for (const refusal of refusals) await expect(ask()).rejects.toBe(refusal);
    expect(await shownToPerson(originUnchecked)).toMatchObject(
      ORIGIN_UNCHECKED,
    );

    const tooLarge = new daemonGitEnvironment.DaemonGitEnvironmentError();
    spied(
      jest
        .spyOn(daemonGitEnvironment, 'daemonGitRequestExecution')
        .mockImplementation(() => {
          throw tooLarge;
        }),
    );
    await expect(ask()).rejects.toBe(tooLarge);
    expect(peer.sent).toHaveLength(refusals.length);
    expect(await shownToPerson(tooLarge)).toMatchObject(
      shown(
        'external.git_environment_too_large',
        "Couldn't run this Git action.",
        "The app's environment variables are too many or too large to pass to Git, so nothing ran. Remove unused ones or shorten long values, then restart the app.",
      ),
    );
    expect(readyEvents()).toEqual([]);
  });
});

describe('programs that name a checkout when it is removed', () => {
  const CHECKOUT = '/checkouts/task';
  const APP = 90_000_002;
  const PROGRAMS = [
    { pid: APP, parentPid: 90_000_001, command: 'the app' },
    { pid: 90_000_003, parentPid: APP, command: `git -C ${CHECKOUT} status` },
    {
      pid: 90_000_005,
      parentPid: 90_000_004,
      command: `vim ${CHECKOUT}/notes.md`,
    },
  ];

  it.each(['the app', 'the background service'])(
    'are stopped by %s only on Linux, and only when it started them',
    async (remover) => {
      for (const os of ['darwin', 'win32', 'linux'] as const) {
        const sent: string[] = [];
        let lists = 0;
        let running = PROGRAMS;
        const standIns = {
          currentPid: APP,
          listProcesses: (): Promise<typeof PROGRAMS> => {
            lists += 1;
            return Promise.resolve(running);
          },
          kill: (pid: number, signal: string): void => {
            const program = PROGRAMS.find((row) => row.pid === pid);
            sent.push(`${signal} ${program?.command ?? 'an unknown program'}`);
            running = running.filter((row) => row !== program);
          },
          isAlive: (pid: number): boolean =>
            running.some((row) => row.pid === pid),
          processIdentity: (): Promise<string> => Promise.resolve('same start'),
          delay: (): Promise<void> => Promise.resolve(),
          resolveRealPath: (path: string): Promise<string> =>
            Promise.resolve(path),
        };
        const platform = jest
          .spyOn(hostPlatform, 'hostOperatingSystem')
          .mockReturnValue(os);
        spied(platform);
        const ended =
          remover === 'the app'
            ? await appRemoval.terminateProcessesReferencingPath(CHECKOUT, {
                ...standIns,
                protectedPids: (rows) =>
                  appRemoval.protectedPidsForCurrentProcess(rows, APP),
              })
            : await serviceRemoval.terminateProcessesReferencingPath(CHECKOUT, {
                ...standIns,
                platform: os,
              });
        const signals =
          os === 'linux' ? [`SIGTERM git -C ${CHECKOUT} status`] : [];
        expect({ os, ended, sent, listed: lists > 0 }).toEqual({
          os,
          ended: signals.length,
          sent: signals,
          listed: os === 'linux',
        });
      }
    },
  );
});

describe('a repository name that is no plain folder name', () => {
  const folders = (): string[] => readdirSync(join(data, 'repos')).sort();
  const projectWith = (name: string, first?: string): string =>
    repo({
      'canopy.json': {
        version: 1,
        repos: [
          ...(first
            ? [{ id: 'first', name: first, url: `file://${repo()}` }]
            : []),
          { id: 'app', name, url: `file://${repo()}` },
        ],
      },
    });
  const create = (
    request: RoutedWorkspaceCreateRequest,
  ): ReturnType<typeof createRoutedCliWorkspace> =>
    createRoutedCliWorkspace(request, {
      store: w5Store,
      idempotencyKey: randomUUID(),
      signal: new AbortController().signal,
      initializationProfile: 'cli',
    });
  const refused = async (
    request: RoutedWorkspaceCreateRequest,
  ): Promise<void> => {
    const before = folders();
    await expect(create(request)).rejects.toThrow(/repository name/i);
    expect(folders()).toEqual(before);
  };
  beforeEach(() => {
    registerIndex();
    mkdirSync(join(data, 'repos'), { recursive: true });
  });

  it.each([
    ['.git', '.git'],
    ['.git in capital letters', '.GIT'],
    ['.git with a dot at its end', '.git.'],
    ['.git with a colon', '.git::$INDEX_ALLOCATION'],
    ['.git with a sign without width', '.g\u200cit'],
    ['.git with a sign that only changes a look', '.g\ufe0fit'],
    ['.git with a blank before a colon', '.git ::$INDEX_ALLOCATION'],
    ['a slash before .git', 'x/.git'],
    ['a slash after .git', '.git/x'],
    ['a backslash before .git', 'x\\.git'],
  ])('is refused when a project is imported: %s', (_what, name) =>
    refused({ kind: 'import', repoPath: projectWith(name) }),
  );

  it('is refused when a project comes from an address, loading only the project itself, or nothing when its own name is the bad one', async () => {
    const remoteUrl = `file://${projectWith('.git', `site-${randomUUID()}`)}`;
    const loaded = join(root, 'from-address');
    await refused({ kind: 'remote', remoteUrl, destinationDir: loaded });
    expect(existsSync(join(loaded, 'canopy.json'))).toBe(true);

    mkdirSync(join(root, 'address'));
    const named = join(root, 'address/.git.git');
    renameSync(repo(), named);
    const destinationDir = join(root, 'from-short-address');
    await refused({
      kind: 'remote',
      remoteUrl: `file://${named}`,
      destinationDir,
    });
    expect(existsSync(destinationDir)).toBe(false);
  });

  it('is not one that only begins with .git', async () => {
    expect(
      await create({ kind: 'import', repoPath: projectWith('.github') }),
    ).toMatchObject({ repos: [{ name: '.github' }] });
    expect(existsSync(join(data, 'repos', '.github', 'README'))).toBe(true);
  });

  it('gives an imported folder that is named "Standalone chat" an ID that no single chat uses', async () => {
    const repoPath = join(root, `folder-${randomUUID()}`, 'Standalone chat');
    mkdirSync(repoPath, { recursive: true });
    expect((await create({ kind: 'import', repoPath })).id).toBe(
      'standalone-chat-2',
    );
  });

  it('gives an imported folder an ID that is not the older ID of a moved project', async () => {
    const moved = { default: 'cowork-default', shop: 'shop-2' };
    const map = join(data, 'cowork-migration.json');
    write(map, { version: 1, idMap: moved });
    try {
      const givenIds: string[] = [];
      for (const name of ['default', 'shop']) {
        const repoPath = join(root, `folder-${randomUUID()}`, name);
        mkdirSync(repoPath, { recursive: true });
        givenIds.push((await create({ kind: 'import', repoPath })).id);
      }
      expect(
        Object.keys(moved).filter((older) => givenIds.includes(older)),
      ).toEqual([]);
    } finally {
      rmSync(map);
    }
  });
});
