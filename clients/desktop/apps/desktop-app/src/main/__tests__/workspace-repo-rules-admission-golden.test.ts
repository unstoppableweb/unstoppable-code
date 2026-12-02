/**
 * CAN-4735 PR 3: Electron main's repo-rules policy write passes the storage
 * ownership admission and installs durably. While the row stays legacy an
 * apply goes ahead as before; with the owner set to the daemon (a test-only
 * override of the runtime ownership table) it is refused before the policy is
 * read. The policy's sibling is synced before its rename and its folder
 * flushed after; a flush that fails once the policy is in place answers
 * outcome unknown, and a policy that exists but can't be read is never
 * replaced. Real repo-rules IPC handler, desktop dispatcher, policy and store
 * on a temporary data root, with file-system faults injected.
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  );
  return { ...actual, STORAGE_OWNERSHIP: [...actual.STORAGE_OWNERSHIP] };
});

/** The real file system, recording opens, syncs, renames and flushes. */
const mockFs = {
  /** Paths opened by numeric flags: the store's bounded reads. */
  readOpens: [] as string[],
  folderOpens: [] as Array<{ folder: string; flags: string }>,
  /** File syncs, renames and folder flushes, in the order they ran. */
  order: [] as Array<{ op: 'sync' | 'rename' | 'flush'; path: string }>,
  /** A bounded read of this path fails with EIO. */
  failReadOf: undefined as string | undefined,
  /** A file sync in this folder fails with EIO. */
  failFileSyncIn: undefined as string | undefined,
  /** Renames onto this path fail with EPERM, `failRenameCount` times. */
  failRenameTo: undefined as string | undefined,
  failRenameCount: 0,
  /** A flush of this folder fails with EIO. */
  failFlushOf: undefined as string | undefined,
  /** Runs once, just after a rename onto `path` lands. */
  afterRenameTo: undefined as { path: string; run: () => void } | undefined,
  /** The host's own platform, before a case forces win32. */
  hostPlatform: process.platform,
};

// Jest runs tests in a separate realm, so built-in fs errors fail production
// `instanceof Error` checks; rethrow them as same-realm errors.
const mockSameRealm = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && !(error instanceof Error)
    ? Object.assign(new Error(String(Reflect.get(error, 'message'))), error)
    : error;

const mockInjected = (code: string): Promise<never> =>
  Promise.reject(Object.assign(new Error(`${code}: injected`), { code }));

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const wrapped = Object.fromEntries(
    [
      'access',
      'chmod',
      'link',
      'lstat',
      'mkdir',
      'readFile',
      'readdir',
      'readlink',
      'realpath',
      'rm',
      'stat',
      'unlink',
      'writeFile',
    ].map((name) => {
      const original: unknown = Reflect.get(actual, name);
      if (typeof original !== 'function') throw new Error(name);
      return [
        name,
        async (...args: unknown[]): Promise<unknown> => {
          try {
            return await Reflect.apply(original, actual, args);
          } catch (error) {
            throw mockSameRealm(error);
          }
        },
      ];
    }),
  );
  return {
    ...actual,
    ...wrapped,
    rename: async (
      ...args: Parameters<typeof actual.rename>
    ): ReturnType<typeof actual.rename> => {
      const [, target] = args;
      if (target === mockFs.failRenameTo && mockFs.failRenameCount > 0) {
        mockFs.failRenameCount -= 1;
        return mockInjected('EPERM');
      }
      try {
        await actual.rename(...args);
      } catch (error) {
        throw mockSameRealm(error);
      }
      if (typeof target === 'string')
        mockFs.order.push({ op: 'rename', path: target });
      const after = mockFs.afterRenameTo;
      if (after?.path === target) {
        mockFs.afterRenameTo = undefined;
        after.run();
      }
    },
    open: async (
      ...args: Parameters<typeof actual.open>
    ): ReturnType<typeof actual.open> => {
      const [target, flags] = args;
      if (typeof target !== 'string') return actual.open(...args);
      if (typeof flags === 'number') {
        mockFs.readOpens.push(target);
        if (target === mockFs.failReadOf) return mockInjected('EIO');
      }
      // A folder flush opens the folder 'r', or 'r+' on Windows.
      const folder =
        (flags === 'r' || flags === 'r+') && statSync(target).isDirectory();
      if (folder) mockFs.folderOpens.push({ folder: target, flags });
      let handle: Awaited<ReturnType<typeof actual.open>>;
      try {
        // Only Windows opens a folder read-write; a forced win32 elsewhere
        // reads it, so the flush still reaches the real folder.
        handle =
          folder && mockFs.hostPlatform !== 'win32'
            ? await actual.open(target, 'r')
            : await actual.open(...args);
      } catch (error) {
        throw mockSameRealm(error);
      }
      const sync = handle.sync.bind(handle);
      handle.sync = (): Promise<void> => {
        if (folder && mockFs.failFlushOf === target) return mockInjected('EIO');
        if (!folder && mockFs.failFileSyncIn === dirname(target))
          return mockInjected('EIO');
        mockFs.order.push({ op: folder ? 'flush' : 'sync', path: target });
        return sync();
      };
      return handle;
    },
  };
});

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));

import { CanopyOperationError } from '@canopy/core-runtime';
import { REPO_RULES_OUTCOME_UNKNOWN_MESSAGE } from '@canopy/core-runtime/node/workspace/workspace-repo-rules';
import { registerRepoRulesHandlers } from '../ipc/repo-rules';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';

jest.setTimeout(60_000);

const SAVE_FAILED =
  'Unable to save workspace rule policy. Try again; this review remains available.';

const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.workspace.read', 'core.workspace.write', 'core.worktree.read'],
};

const WORKSPACES = [
  'admit-ws',
  'durable-ws',
  'flush-ws',
  'retry-ws',
  'exhaust-ws',
  'sync-ws',
  'windows-ws',
  'mode-ws',
  'eio-ws',
  'big-ws',
] as const;
type Workspace = (typeof WORKSPACES)[number];

const GIT_ENV = [
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_NOSYSTEM',
  'XDG_CONFIG_HOME',
  'HOME',
] as const;
const originalGitEnv = new Map<string, string | undefined>();

let dir: string;
let dataDir: string;
let originalDataDir: string | undefined;
let runtime: DesktopCanopyDispatcher;

function workspaceDir(id: Workspace): string {
  return join(dataDir, 'workspaces', id);
}

function policyPath(id: Workspace): string {
  return join(workspaceDir(id), 'repo-rules.json');
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

/** A saved policy, as an earlier apply left it. */
function seedPolicy(id: Workspace): string {
  const text = JSON.stringify({
    version: 1,
    enabled: true,
    revision: 4,
    disabledRuleIds: [],
    reviewed: {},
    nestedDirectories: {},
  });
  writeFileSync(policyPath(id), text, { mode: 0o600 });
  return text;
}

/** The daemon owns the policy row, or nothing does when `owned` is false. */
function setDaemonOwned(owned: boolean): void {
  const compiled = jest.requireActual<typeof CoreStorage>(
    '@canopy/core-runtime/storage',
  ).STORAGE_OWNERSHIP;
  const rows = jest.requireMock<{
    STORAGE_OWNERSHIP: CoreStorage.StorageOwnershipRow[];
  }>('@canopy/core-runtime/storage').STORAGE_OWNERSHIP;
  compiled.forEach((row, index) => {
    rows[index] =
      owned && row.id === 'workspace_repo_rules'
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row;
  });
}

type Outcome =
  | { result: unknown }
  | { error: { kind: string; code?: string; details?: unknown } };

/** `core.workspace.repoRules.apply` over the dispatcher, typed errors kept. */
async function dispatchApply(params: {
  workspaceId: string;
  enabled: boolean;
  scanId?: string;
  disabledRuleIds?: string[];
}): Promise<Outcome> {
  try {
    return {
      result: await runtime.instruction(
        'core.workspace.repoRules.apply',
        params,
        { caller: CALLER },
      ),
    };
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    const { kind, code, details } = error.payload;
    return {
      error: {
        kind,
        ...(code !== undefined ? { code } : {}),
        ...(details !== undefined ? { details } : {}),
      },
    };
  }
}

/** A saved apply's enabled flag and revision, or the failure as it came. */
function saved(outcome: Outcome): Record<string, unknown> {
  if (!('result' in outcome)) return outcome;
  const result: unknown = outcome.result;
  return {
    enabled: Reflect.get(Object(result), 'enabled'),
    revision: Reflect.get(Object(result), 'revision'),
  };
}

/** The `repo-rules:apply` IPC channel's thrown message, if it throws. */
async function ipcApplyError(request: unknown): Promise<string | undefined> {
  const handler = mockHandlers.get(IPC_CHANNELS.repoRulesApply);
  if (!handler) throw new Error('repo-rules:apply was not registered');
  try {
    const event: Partial<IpcMainInvokeEvent> = {};
    await handler(event, request);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function scanId(workspaceId: Workspace): Promise<string> {
  const review = await runtime.query(
    'core.workspace.repoRules.scan',
    { workspaceId },
    { caller: CALLER },
  );
  return review.scanId;
}

/** Siblings of the policy other than the files a case expects. */
function strays(id: Workspace): string[] {
  return readdirSync(workspaceDir(id)).filter(
    (name) => name !== 'workspace.json' && name !== 'repo-rules.json',
  );
}

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'repo-rules-admission-')));
  dataDir = join(dir, 'data');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  for (const name of GIT_ENV) originalGitEnv.set(name, process.env[name]);
  writeFileSync(join(dir, 'gitconfig'), '');
  mkdirSync(join(dir, 'home'));
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.XDG_CONFIG_HOME = join(dir, 'xdg');
  process.env.HOME = join(dir, 'home');
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.cursor', 'rules'), { recursive: true });
  writeFileSync(
    join(repo, '.cursor', 'rules', 'always.mdc'),
    '---\nalwaysApply: true\n---\nAlways rule body.',
  );
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 'golden@example.com'],
    ['config', 'user.name', 'Golden'],
    ['add', '.'],
    ['commit', '-q', '-m', 'initial'],
  ])
    execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: WORKSPACES.map((id, order) => ({
      id,
      name: id,
      type: 'single-repo',
      color: '#38BDF8',
      collapsed: false,
      order,
    })),
  });
  for (const id of WORKSPACES)
    writeJson(join(workspaceDir(id), 'workspace.json'), {
      version: 1,
      type: 'single-repo',
      repoPath: repo,
      repos: [],
    });
  runtime = createDesktopRuntime();
  registerRepoRulesHandlers(runtime, (): CanopyCallerDescriptor => CALLER);
});

afterAll(async () => {
  await runtime.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  for (const [name, value] of originalGitEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  setDaemonOwned(false);
  mockFs.failReadOf = undefined;
  mockFs.failFileSyncIn = undefined;
  mockFs.failRenameTo = undefined;
  mockFs.failRenameCount = 0;
  mockFs.failFlushOf = undefined;
  mockFs.afterRenameTo = undefined;
});

describe('CAN-4735 repo-rules policy write admission', () => {
  it('syncs the policy before its rename and flushes its folder chain and folder', async () => {
    const id = 'durable-ws';
    mockFs.order.length = 0;
    expect(
      saved(await dispatchApply({ workspaceId: id, enabled: false })),
    ).toEqual({ enabled: false, revision: 1 });
    const at = (op: string, test: (path: string) => boolean): number =>
      mockFs.order.findIndex((entry) => entry.op === op && test(entry.path));
    const synced = at(
      'sync',
      (path) =>
        dirname(path) === workspaceDir(id) &&
        path.includes('repo-rules.json.') &&
        path.endsWith('.tmp'),
    );
    const renamed = at('rename', (path) => path === policyPath(id));
    const flushed = mockFs.order.findIndex(
      (entry, index) =>
        index > renamed &&
        entry.op === 'flush' &&
        entry.path === workspaceDir(id),
    );
    expect(synced).toBeGreaterThanOrEqual(0);
    expect(renamed).toBeGreaterThan(synced);
    expect(flushed).toBeGreaterThan(renamed);
    // The new workspace folder's entry is flushed before the policy lands.
    expect(
      mockFs.order
        .slice(0, renamed)
        .some(
          (entry) =>
            entry.op === 'flush' && entry.path === join(dataDir, 'workspaces'),
        ),
    ).toBe(true);
  });

  it('refuses an apply with nothing read or written once the daemon owns the policy', async () => {
    const id = 'admit-ws';
    const before = seedPolicy(id);
    setDaemonOwned(true);
    mockFs.readOpens.length = 0;
    expect(await dispatchApply({ workspaceId: id, enabled: false })).toEqual({
      error: {
        kind: 'capability_unavailable',
        details: {
          namespaceId: 'workspace_repo_rules',
          reason: 'daemon_owned',
        },
      },
    });
    expect(await ipcApplyError({ workspaceId: id, enabled: false })).toMatch(
      /workspace_repo_rules .*refused: daemon_owned/,
    );
    expect(mockFs.readOpens).not.toContain(policyPath(id));
    expect(readFileSync(policyPath(id), 'utf8')).toBe(before);
    // Still legacy-admitted once the row is Electron's again.
    setDaemonOwned(false);
    expect(
      saved(await dispatchApply({ workspaceId: id, enabled: false })),
    ).toEqual({ enabled: false, revision: 5 });
  });

  it('answers outcome unknown when the folder flush after the rename fails, and a retry is refused as changed', async () => {
    const id = 'flush-ws';
    seedPolicy(id);
    const review = await scanId(id);
    mockFs.afterRenameTo = {
      path: policyPath(id),
      run: (): void => {
        mockFs.failFlushOf = workspaceDir(id);
      },
    };
    const disabledRuleIds: string[] = [];
    const request = {
      workspaceId: id,
      enabled: true,
      scanId: review,
      disabledRuleIds,
    };
    expect(await dispatchApply(request)).toEqual({
      error: {
        kind: 'unavailable',
        code: 'core.workspace.repoRules.outcomeUnknown',
      },
    });
    mockFs.failFlushOf = undefined;
    // The new policy is in place.
    expect(JSON.parse(readFileSync(policyPath(id), 'utf8'))).toMatchObject({
      enabled: true,
      revision: 5,
    });
    // The review was not consumed, but its revision is stale.
    expect(await dispatchApply(request)).toEqual({
      error: {
        kind: 'conflict',
        code: 'core.workspace.repoRules.policyChanged',
      },
    });
    // The IPC channel shows the outcome-unknown copy.
    mockFs.afterRenameTo = {
      path: policyPath(id),
      run: (): void => {
        mockFs.failFlushOf = workspaceDir(id);
      },
    };
    expect(await ipcApplyError({ workspaceId: id, enabled: false })).toBe(
      REPO_RULES_OUTCOME_UNKNOWN_MESSAGE,
    );
  });

  it('rides out a short sharing violation on the rename', async () => {
    const id = 'retry-ws';
    seedPolicy(id);
    mockFs.failRenameTo = policyPath(id);
    mockFs.failRenameCount = 2;
    expect(
      saved(await dispatchApply({ workspaceId: id, enabled: false })),
    ).toEqual({ enabled: false, revision: 5 });
    expect(mockFs.failRenameCount).toBe(0);
    expect(strays(id)).toEqual([]);
  });

  it('keeps the old policy and no sibling when the rename keeps failing', async () => {
    const id = 'exhaust-ws';
    const before = seedPolicy(id);
    mockFs.failRenameTo = policyPath(id);
    mockFs.failRenameCount = 100;
    expect(await ipcApplyError({ workspaceId: id, enabled: false })).toBe(
      SAVE_FAILED,
    );
    expect(readFileSync(policyPath(id), 'utf8')).toBe(before);
    expect(strays(id)).toEqual([]);
  });

  it('keeps the old policy and no sibling when the sibling sync fails', async () => {
    const id = 'sync-ws';
    const before = seedPolicy(id);
    mockFs.failFileSyncIn = workspaceDir(id);
    expect(await ipcApplyError({ workspaceId: id, enabled: false })).toBe(
      SAVE_FAILED,
    );
    expect(readFileSync(policyPath(id), 'utf8')).toBe(before);
    expect(strays(id)).toEqual([]);
  });

  it('flushes on Windows through a read-write handle', async () => {
    const id = 'windows-ws';
    seedPolicy(id);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      mockFs.folderOpens.length = 0;
      expect(
        saved(await dispatchApply({ workspaceId: id, enabled: false })),
      ).toMatchObject({ enabled: false });
      expect(mockFs.folderOpens).toContainEqual({
        folder: workspaceDir(id),
        flags: 'r+',
      });
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });

  (process.platform === 'win32' ? it.skip : it)(
    'writes a new policy private to the user',
    async () => {
      const id = 'mode-ws';
      rmSync(policyPath(id), { force: true });
      expect(
        saved(await dispatchApply({ workspaceId: id, enabled: false })),
      ).toMatchObject({ enabled: false });
      expect(statSync(policyPath(id)).mode & 0o777).toBe(0o600);
    },
  );

  it('never replaces a policy whose read fails', async () => {
    const id = 'eio-ws';
    const before = seedPolicy(id);
    mockFs.failReadOf = policyPath(id);
    expect(await ipcApplyError({ workspaceId: id, enabled: false })).toBe(
      SAVE_FAILED,
    );
    mockFs.failReadOf = undefined;
    expect(readFileSync(policyPath(id), 'utf8')).toBe(before);
    expect(strays(id)).toEqual([]);
  });

  it('never replaces a policy over the size limit', async () => {
    const id = 'big-ws';
    const before = `${'x'.repeat(300 * 1024)}\n`;
    writeFileSync(policyPath(id), before, { mode: 0o600 });
    expect(await ipcApplyError({ workspaceId: id, enabled: false })).toBe(
      SAVE_FAILED,
    );
    expect(readFileSync(policyPath(id), 'utf8')).toBe(before);
    expect(strays(id)).toEqual([]);
  });
});
