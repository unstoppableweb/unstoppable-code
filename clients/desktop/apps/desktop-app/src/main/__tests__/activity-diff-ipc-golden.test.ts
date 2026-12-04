import { toAppError } from '@canopy/protocol/app-errors';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as childProcess from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import * as untrackedLineEstimate from '../lib/untracked-line-estimate';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { getEventListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectCanopyClient } from '@canopy/core-client/node';
import { CanopyOperationError } from '@canopy/core-runtime';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import { getWorkspaceWorktreesFilePath } from '../lib/paths';
import { readWorkspaceWorktreesUnlocked } from '../lib/workspace-persistence';
// CAN-4070 rule: captured on the unchanged `activity:changed-files`,
// `activity:file-diff` and `activity:turn-file-diff` IPC handlers before
// CAN-4103 served them through `worker.git.diff.get`. Real data root,
// workspace records, Git checkouts and bare origins; only IPC registration is
// mocked. Pinned divergences the canonical engine handles differently:
// rename/copy line counts and binary flags dropped (1), untracked files past
// 200 dropped without a flag (2), Git failures read as empty (3), trimmed
// paths (4), and the desktop status vocabulary (5). CAN-3224 corrects the
// C-quoted-path divergence: snapshots now retain actual filename identities.
import type { IpcMainInvokeEvent } from 'electron';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  IPC_CHANNELS,
  STANDALONE_CHAT_PROJECT_ID,
  WORKSPACE_ROOT_REPO_ID,
  type WorkspaceType,
  type ActivityChangedFilesResponse,
  type ChangedFileInfo,
} from '@canopy/desktop-shared/types';
import {
  CONFLICT_WS,
  GONE_BASE_WORKTREE,
  MANY_WS,
  MULTI_WS,
  NO_ORIGIN_WS,
  PENDING_WORKTREE,
  PENDING_WS,
  POSIX,
  POSIX_WS,
  SINGLE_WS,
  UNBORN_WS,
  WORKTREE,
  createDiffGoldenFixture,
  diffGoldenWorktreeUuid,
  describeError,
  git,
  type DiffGoldenFixture,
} from './helpers/diff-golden-fixtures';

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

// CAN-8685: a passthrough, so a test can list a folder the way APFS or NTFS
// does when another spelling opens the same file.
let mockReaddir: ((dir: string) => Promise<string[]>) | undefined;
// CAN-8867: lets a test change a folder just before a path is resolved.
let mockBeforeRealpath: (() => void) | undefined;
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const readdir = (
    ...args: Parameters<typeof actual.readdir>
  ): Promise<unknown> =>
    mockReaddir && args[1] === undefined && typeof args[0] === 'string'
      ? mockReaddir(args[0])
      : actual.readdir(...args);
  const realpath = (
    ...args: Parameters<typeof actual.realpath>
  ): ReturnType<typeof actual.realpath> => {
    mockBeforeRealpath?.();
    return actual.realpath(...args);
  };
  return { ...actual, readdir, realpath };
});

// CAN-8378: a passthrough, so the cancel rows can see and stub Git's helper
// listing. The promisify hook is kept, so promisified callers are unchanged,
// except that a test can act just before one of them launches (CAN-8685).
let mockBeforeGit: ((args: readonly unknown[]) => void) | undefined;
jest.mock('node:child_process', () => {
  const actual = jest.requireActual<typeof childProcess>('node:child_process');
  const custom = Symbol.for('nodejs.util.promisify.custom');
  const promisified: unknown = Reflect.get(actual.execFile, custom);
  // Synchronous, so the promise keeps the `child` the cancel path reads.
  const launch = (...args: unknown[]): unknown => {
    const gitArgs: readonly unknown[] = Array.isArray(args[1]) ? args[1] : [];
    mockBeforeGit?.(gitArgs);
    if (typeof promisified !== 'function') throw new Error('no promisify');
    const pending: unknown = Reflect.apply(promisified, undefined, args);
    return pending;
  };
  return {
    ...actual,
    execFile: Object.assign(jest.fn(actual.execFile), { [custom]: launch }),
  };
});

import { registerActivityGoldenHandlers } from './helpers/activity-golden-registration';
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
import {
  desktopWorkerGitDiffHost,
  resolveRepository,
} from '../canopy-runtime/worker-git-adapter';
import { FakeSender } from '../canopy-runtime/__tests__/daemon-files-route-harness';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import {
  getWorkspaceType,
  listRegisteredWorkspaceIds,
  registerWorkspaceTypes,
} from '../lib/workspace-registry';
import { diffScopeAdmitted } from '../lib/worktree-health';
import {
  checkoutDetachedRef,
  cloneRepoWithLiveProgress,
  cleanupPersistedTurnDiffTreeRefs,
  cloneRepoWithProgress,
  getChangedFilesList,
  getFileDiffUncommitted,
  gitChangeSetReads,
  listUntrackedFilesStrict,
  materializeGitCommitRaw,
  moveWorktree,
  persistTurnDiffTreeRef,
  remoteReadPin,
  removeWorktree,
  withWorkingTreePin,
  workingTreeIgnoreState,
  WORKTREE_GIT_TIMEOUT_MS,
} from '../lib/git';
import { getWorktreeDeleteTimeoutMs } from '../lib/worktree-delete-config';
import { registerCodeReviewTarget } from '../lib/code-review-registry';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../core-daemon/src/daemon';

jest.setTimeout(120_000);

const posixIt = POSIX ? it : it.skip;

let fixture: DiffGoldenFixture;
let originalDataDir: string | undefined;
let registration: ReturnType<typeof registerActivityGoldenHandlers> | undefined;

beforeAll(() => {
  fixture = createDiffGoldenFixture('activity-diff-golden-');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = fixture.dataDir;
  registration = registerActivityGoldenHandlers();
});

afterAll(async () => {
  await registration?.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  fixture.cleanup();
});

it('rejects non-string stop-polling IDs and keeps valid cleanup idempotent', async () => {
  const stop = mockHandlers.get(IPC_CHANNELS.activityStopOutputPolling);
  if (!stop) throw new Error('Stop-polling handler was not registered');
  const request = {
    projectId: 'project',
    worktreeId: 'worktree',
    chatId: 'chat',
  };

  const error = await Promise.resolve()
    .then(() => stop({}, { ...request, taskId: 23 }))
    .catch((thrown: unknown) => toAppError(thrown));
  expect(error).toMatchObject({ code: 'input.not_accepted' });
  await expect(
    Promise.resolve().then(() => stop({}, { ...request, taskId: '23' })),
  ).resolves.toBeUndefined();
});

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
  /** The read rejected with Node's own abort error, caused by the caller's reason. */
  const expectCancelled = async (
    reading: Promise<unknown>,
    reason: Error,
  ): Promise<void> => {
    const error: unknown = await reading.then(
      () => undefined,
      (rejection: unknown) => rejection,
    );
    expect(error).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR' });
    expect(error).toHaveProperty('cause', reason);
    expect(Reflect.get(Object(error), 'cause')).toBe(reason);
  };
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

  it('ends the core.fsmonitor hook Git started, listing helpers with /bin/ps', async () => {
    const launched = jest.mocked(childProcess.execFile);
    launched.mockClear();
    await whileHookRuns(async ({ controller, reading, hookPid }) => {
      controller.abort();
      await expect(reading).rejects.toThrow();
      await waitUntil(() => !alive(hookPid), 5_000);
      expect(alive(hookPid)).toBe(false);
      expect(launched.mock.calls.map(([file]) => file)).toContain('/bin/ps');
    });
  });

  it('kills a hook that ignores SIGTERM after the grace period', async () => {
    await whileHookRuns(
      async ({ controller, reading, hookPid }) => {
        controller.abort();
        await expect(reading).rejects.toThrow();
        await delay(1_000);
        expect(alive(hookPid)).toBe(true);
        await waitUntil(() => !alive(hookPid), 6_000);
        expect(alive(hookPid)).toBe(false);
      },
      { ignoreTerm: true },
    );
  });

  it('sends no SIGKILL to a helper whose start time changed (a reused PID)', async () => {
    const launched = jest.mocked(childProcess.execFile);
    launched.mockClear();
    await whileHookRuns(
      async ({ controller, reading, hookPid }) => {
        controller.abort();
        await expect(reading).rejects.toThrow();
        await waitUntil(() => launched.mock.calls.length > 0, 2_000);
        // The re-read before SIGKILL reports another process under the hook's PID.
        let compared = (): void => undefined;
        const reRead = new Promise<void>((resolve) => {
          compared = resolve;
        });
        launched.mockImplementationOnce((_file, _args, _options, callback) =>
          realExecFile(
            '/bin/echo',
            [`${hookPid} 1 Thu Jan  1 00:00:00 1970`],
            (_error, stdout) => {
              callback?.(null, stdout, '');
              compared();
            },
          ),
        );
        const kill = jest.spyOn(process, 'kill');
        try {
          await reRead;
          expect(kill).not.toHaveBeenCalledWith(hookPid, 'SIGKILL');
          expect(alive(hookPid)).toBe(true);
        } finally {
          kill.mockRestore();
        }
      },
      { ignoreTerm: true },
    );
  });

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
  });

  it('rejects a cancelled stdin-fed call with the cancel, not the stdin EPIPE', async () => {
    const repo = await checkout();
    const destination = await mkdtemp(join(tmpdir(), 'git-cancel-raw-'));
    // About 410 KB of object ids, more than any platform's pipe or socket buffer holds, so the stdin write is still pending.
    await Promise.all(
      Array.from({ length: 10_000 }, (_, index) =>
        writeFile(join(repo, `f${index}.txt`), `${index}\n`),
      ),
    );
    git(repo, ['add', '.']);
    // 10,000 loose objects would start a background `git gc` that races the cleanup.
    git(repo, [
      '-c',
      'gc.auto=0',
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-qm',
      'many',
    ]);
    git(repo, ['config', 'remote.origin.promisor', 'true']);
    const commit = git(repo, ['rev-parse', 'HEAD']);
    const controller = new AbortController();
    const reason = new Error('cancelled by the caller');
    let stdinError: unknown;
    // The fetch stands in for a Git that closes stdin after 0.5 s; the helper listing is held for 2 s.
    jest
      .mocked(childProcess.execFile)
      .mockImplementation((file, args, options, callback) => {
        if (Array.from(args ?? []).includes('--stdin')) {
          queueMicrotask(() => controller.abort(reason));
          const standIn = realExecFile(
            '/bin/sh',
            ['-c', 'sleep 0.5; exec /bin/sleep 30 0<&-'],
            options,
            callback,
          );
          standIn.stdin?.on('error', (error) => {
            stdinError = Reflect.get(error, 'code');
          });
          return standIn;
        }
        if (file === '/bin/ps')
          return realExecFile('/bin/sleep', ['2'], () =>
            callback?.(null, '', ''),
          );
        return realExecFile(file, args, options, callback);
      });
    try {
      await expectCancelled(
        materializeGitCommitRaw(repo, commit, {
          resolveDestination: (path) => join(destination, path),
          signal: controller.signal,
        }),
        reason,
      );
      // The stdin write really failed, so the cancel won over a real EPIPE.
      expect(stdinError).toBe('EPIPE');
    } finally {
      await rm(destination, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("ends the tree on Windows: System32's taskkill, /PID <git> /T /F, then the cancel rejection", async () => {
    const launched = jest.mocked(childProcess.execFile);
    launched.mockClear();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const systemRoot = process.env.SystemRoot;
    try {
      await whileHookRuns(async ({ controller, reading, hookPid }) => {
        const gitPid = Number(
          childProcess.execFileSync(
            '/bin/ps',
            ['-o', 'ppid=', '-p', `${hookPid}`],
            {
              encoding: 'utf8',
            },
          ),
        );
        // taskkill /T /F ends git.exe before Node's own abort can.
        launched.mockImplementationOnce((_file, _args, _options, callback) => {
          killOwn(gitPid, /git/);
          return realExecFile('/bin/sleep', ['0.3'], () =>
            callback?.(null, '', ''),
          );
        });
        const reason = new Error('cancelled by the caller');
        process.env.SystemRoot = 'C:\\Windows';
        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          controller.abort(reason);
        } finally {
          if (platform) Object.defineProperty(process, 'platform', platform);
        }
        await expectCancelled(reading, reason);
        expect(launched.mock.calls).toEqual([
          [
            'C:\\Windows\\System32\\taskkill.exe',
            ['/PID', `${gitPid}`, '/T', '/F'],
            expect.anything(),
            expect.any(Function),
          ],
        ]);
      });
    } finally {
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
    }
  });

  it('rejects a cancelled read that Git finished while its helpers were ended', async () => {
    let listing: childProcess.ChildProcess | undefined;
    try {
      await whileHookRuns(
        async ({ controller, reading }) => {
          // The listing is held, so Node never ends Git: the hook exits after 1.5 s and Git exits 0.
          // Git's ChildProcess isn't observable: execFileAsync uses the real promisify hook.
          jest
            .mocked(childProcess.execFile)
            .mockImplementationOnce((_file, _args, _options, callback) => {
              listing = realExecFile('/bin/sleep', ['10'], () =>
                callback?.(null, '', ''),
              );
              return listing;
            });
          const reason = new Error('cancelled by the caller');
          controller.abort(reason);
          expect(await settlesWithin(reading, 8_000)).toBe(true);
          expect(listing?.exitCode).toBeNull();
          await expectCancelled(reading, reason);
        },
        { ms: 1_500 },
      );
    } finally {
      listing?.kill();
    }
  });

  it('settles a cancelled read when Git exits during the helper listing and a stray helper holds its stderr', async () => {
    let listing: childProcess.ChildProcess | undefined;
    try {
      await whileHookRuns(
        async ({ controller, reading }) => {
          jest
            .mocked(childProcess.execFile)
            .mockImplementationOnce((_file, _args, _options, callback) => {
              listing = realExecFile('/bin/sleep', ['10'], () =>
                callback?.(null, '', ''),
              );
              return listing;
            });
          const reason = new Error('cancelled by the caller');
          controller.abort(reason);
          expect(await settlesWithin(reading, 6_000)).toBe(true);
          await expectCancelled(reading, reason);
        },
        { ms: 1_500, stray: true },
      );
    } finally {
      listing?.kill();
    }
  });

  it('settles a read cancelled after Git exited while a stray helper holds its stderr', async () => {
    await whileHookRuns(
      async ({ controller, reading, hookPid }) => {
        const gitPid = Number(
          childProcess.execFileSync(
            '/bin/ps',
            ['-o', 'ppid=', '-p', `${hookPid}`],
            { encoding: 'utf8' },
          ),
        );
        // Git exits 0 once the hook ends, but the stray keeps the read open.
        await waitUntil(() => !alive(gitPid), 6_000);
        expect(alive(gitPid)).toBe(false);
        const reason = new Error('cancelled by the caller');
        controller.abort(reason);
        expect(await settlesWithin(reading, 6_000)).toBe(true);
        await expectCancelled(reading, reason);
      },
      { ms: 1_500, stray: true },
    );
  });

  /** How many helper walks (`/bin/ps -A …`) were launched since the last mockClear. */
  const walks = (): number =>
    jest
      .mocked(childProcess.execFile)
      .mock.calls.filter(
        ([file, args]) =>
          file === '/bin/ps' && Array.from(args ?? [])[0] === '-A',
      ).length;
  /** A strict read (runGitUntrimmedBuffer): `ls-files --others` runs the hook. */
  const strictRead =
    (timeoutMs: number) =>
    (repo: string, signal: AbortSignal): Promise<unknown> =>
      listUntrackedFilesStrict(repo, { timeoutMs, signal });
  const timedOut = { killed: true, signal: 'SIGTERM' };

  it('ends the hook a cancelled strict read started, with one walk even after its timeout passes', async () => {
    jest.mocked(childProcess.execFile).mockClear();
    await whileHookRuns(
      async ({ controller, reading, hookPid }) => {
        const reason = new Error('cancelled by the caller');
        controller.abort(reason);
        await expectCancelled(reading, reason);
        await waitUntil(() => !alive(hookPid), 5_000);
        expect(alive(hookPid)).toBe(false);
        // The 3 s timeout passes after the cancel and starts no second walk.
        await delay(3_500);
        expect(walks()).toBe(1);
      },
      {},
      strictRead(3_000),
    );
  });

  it("ends the hook when a strict read's timeout fires while its signal stays unaborted", async () => {
    jest.mocked(childProcess.execFile).mockClear();
    await whileHookRuns(
      async ({ controller, reading, hookPid }) => {
        await expect(reading).rejects.toMatchObject(timedOut);
        expect(controller.signal.aborted).toBe(false);
        await waitUntil(() => !alive(hookPid), 5_000);
        expect(alive(hookPid)).toBe(false);
        expect(walks()).toBe(1);
      },
      {},
      strictRead(2_000),
    );
  });

  it('ends the hook when a timeout without a signal ends Git, with the same killed SIGTERM error', async () => {
    jest.mocked(childProcess.execFile).mockClear();
    await whileHookRuns(
      async ({ reading, hookPid }) => {
        await expect(reading).rejects.toMatchObject(timedOut);
        await waitUntil(() => !alive(hookPid), 5_000);
        expect(alive(hookPid)).toBe(false);
        expect(walks()).toBe(1);
      },
      {},
      (repo) => checkoutDetachedRef(repo, 'HEAD', { timeoutMs: 2_000 }),
    );
  });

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
  });

  it('starts no walk after a strict read settled before its timeout', async () => {
    const repo = await checkout();
    jest.mocked(childProcess.execFile).mockClear();
    try {
      await expect(
        listUntrackedFilesStrict(repo, {
          timeoutMs: 1_000,
          signal: new AbortController().signal,
        }),
      ).resolves.toEqual([]);
      await delay(1_500);
      expect(walks()).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('ends a timed-out read with the timeout error when its helper listing fails to launch', async () => {
    let thrown = 0;
    await whileHookRuns(
      async ({ reading }) => {
        // `ps` can throw at launch (spawn EPERM); that must not escape the timer.
        jest
          .mocked(childProcess.execFile)
          .mockImplementation((file, args, options, callback) => {
            if (file === '/bin/ps' && Array.from(args ?? [])[0] === '-A') {
              thrown += 1;
              throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
            }
            return realExecFile(file, args, options, callback);
          });
        expect(await settlesWithin(reading, 5_000)).toBe(true);
        // The launch failure really happened, so the recovery path ran.
        expect(thrown).toBe(1);
        await expect(reading).rejects.toMatchObject(timedOut);
      },
      {},
      strictRead(1_500),
    );
  });

  it("ends the hook before rejecting a cancel made while the timeout's walk runs, with the caller's reason", async () => {
    let listing: childProcess.ChildProcess | undefined;
    let releaseListing: (() => void) | undefined;
    jest.mocked(childProcess.execFile).mockClear();
    try {
      await whileHookRuns(
        async ({ controller, reading, hookPid }) => {
          // The timeout's helper listing is held, so its walk is still running when the caller cancels.
          jest
            .mocked(childProcess.execFile)
            .mockImplementation((file, args, options, callback) => {
              if (file !== '/bin/ps' || Array.from(args ?? [])[0] !== '-A')
                return realExecFile(file, args, options, callback);
              releaseListing = (): void => {
                realExecFile(file, args, options, callback);
              };
              listing = realExecFile('/bin/sleep', ['10'], () => undefined);
              return listing;
            });
          await waitUntil(() => releaseListing !== undefined, 5_000);
          expect(releaseListing).toBeDefined();
          // The order the cleanup promises: the hook is signalled before the caller sees the cancel.
          const order: string[] = [];
          const realKill = process.kill.bind(process);
          const kill = jest
            .spyOn(process, 'kill')
            .mockImplementation((pid, signal) => {
              if (pid === hookPid && signal === 'SIGTERM') order.push('hook');
              return realKill(pid, signal);
            });
          reading.catch(() => order.push('rejected'));
          const reason = new Error('cancelled by the caller');
          try {
            controller.abort(reason);
            // The listing now returns with real `ps` output: the walk signals the hook, then ends Git.
            releaseListing?.();
            expect(await settlesWithin(reading, 6_000)).toBe(true);
            await expectCancelled(reading, reason);
          } finally {
            kill.mockRestore();
          }
          expect(order).toEqual(['hook', 'rejected']);
          await waitUntil(() => !alive(hookPid), 5_000);
          expect(alive(hookPid)).toBe(false);
          // One walk: the cancel started none of its own.
          expect(walks()).toBe(1);
        },
        {},
        strictRead(1_500),
      );
    } finally {
      listing?.kill();
    }
  });

  it('settles a timed-out call whose Git ignores SIGTERM until its output is closed', async () => {
    const repo = await checkout();
    git(repo, ['config', 'remote.origin.promisor', 'true']);
    const commit = git(repo, ['rev-parse', 'HEAD']);
    const destination = await mkdtemp(join(tmpdir(), 'git-timeout-raw-'));
    // A stand-in for the fetch Git: ignores SIGTERM and exits only on its next write to a closed stdout.
    const marker = `can8378-standin-${process.pid}-${Date.now()}`;
    let standInPid = 0;
    jest
      .mocked(childProcess.execFile)
      .mockImplementation((file, args, options, callback) => {
        if (!Array.from(args ?? []).includes('--stdin'))
          return realExecFile(file, args, options, callback);
        // One line every 0.2 s stays far below execFile's maxBuffer.
        const standIn = realExecFile(
          '/bin/sh',
          [
            '-c',
            `trap '' TERM; while :; do echo ${marker} || exit 0; /bin/sleep 0.2; done`,
          ],
          options,
          callback,
        );
        standInPid = standIn.pid ?? 0;
        return standIn;
      });
    const materializing = materializeGitCommitRaw(repo, commit, {
      resolveDestination: (path) => join(destination, path),
      timeoutMs: 2_000,
    });
    materializing.catch(() => undefined);
    try {
      // 2 s timeout, then the helper walk (its listing is bounded at 5 s), then the closed stdout ends it.
      expect(await settlesWithin(materializing, 9_000)).toBe(true);
      await expect(materializing).rejects.toMatchObject({
        killed: true,
        signal: 'SIGTERM',
        code: null,
      });
      expect(standInPid).toBeGreaterThan(0);
      await waitUntil(() => !alive(standInPid), 2_000);
      expect(alive(standInPid)).toBe(false);
    } finally {
      killOwn(standInPid, new RegExp(marker));
      await materializing.catch(() => undefined);
      await rm(destination, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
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

  // `git worktree list --porcelain` splits on newlines, so the newline destination checks the move isn't judged by that listing.
  it.each([
    ['a', '-to'],
    ['a newline in the', '-to\nnewline'],
  ])(
    'keeps a worktree move to %s destination that Git finished during the timeout walk',
    async (_label, suffix) => {
      const repo = await checkout();
      const from = `${repo}-from`;
      const to = `${repo}${suffix}`;
      git(repo, ['worktree', 'add', '-q', from, '-b', 'moving']);
      await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
      // The move reads the worktree's index, which runs this hook, so Git outlives the cut timer.
      const hook = join(repo, '.git', 'slow-fsmonitor');
      await writeFile(hook, '#!/bin/sh\n/bin/sleep 1\nexit 1\n', {
        mode: 0o755,
      });
      git(repo, ['config', 'core.fsmonitor', hook]);
      const walk = holdWalkAfterTimer(WORKTREE_GIT_TIMEOUT_MS, 200);
      const moving = moveWorktree(repo, from, to);
      moving.catch(() => undefined);
      try {
        await waitUntil(() => !existsSync(from) && existsSync(to), 15_000);
        // Git renames the checkout, then rewrites its gitdir and exits.
        await delay(1_000);
        expect(walk.held()).toBe(true);
        walk.release();
        await expect(moving).resolves.toBeUndefined();
        expect(await readFile(join(to, 'uncommitted.txt'), 'utf8')).toBe(
          'keep\n',
        );
        expect(registeredAt(to)).toBe(true);
      } finally {
        walk.release();
        await moving.catch(() => undefined);
        for (const path of [to, from, repo])
          await rm(path, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it('keeps and re-registers a move whose Git failed after the checkout was renamed', async () => {
    const repo = await checkout();
    const from = `${repo}-from`;
    const to = `${repo}-to`;
    git(repo, ['worktree', 'add', '-q', from, '-b', 'renamed']);
    await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
    // The move's validation runs this hook, which renames the checkout first: Git then fails (exit 128),
    // not a timeout, with the checkout at `to` and its admin entry still naming `from`.
    const hook = join(repo, '.git', 'renaming-fsmonitor');
    await writeFile(
      hook,
      `#!/bin/sh\n[ -d ${JSON.stringify(from)} ] && /bin/mv ${JSON.stringify(from)} ${JSON.stringify(to)}\nexit 1\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hook]);
    try {
      await expect(moveWorktree(repo, from, to)).resolves.toBeUndefined();
      expect(await readFile(join(to, 'uncommitted.txt'), 'utf8')).toBe(
        'keep\n',
      );
      expect(registeredAt(to)).toBe(true);
    } finally {
      for (const path of [to, from, repo])
        await rm(path, { recursive: true, force: true });
    }
  }, 30_000);

  // With relative pointers, a `.git` Git has not rewritten yet resolves from the old location, not the new one.
  it.each([
    ['one level deeper', true],
    ['at the same depth', false],
  ])(
    'keeps and re-registers a relative-pointer move %s whose Git failed after the checkout was renamed',
    async (_label, deeper) => {
      const repo = await checkout();
      git(repo, ['config', 'worktree.useRelativePaths', 'true']);
      const from = `${repo}-from`;
      const deepDir = `${repo}-deep`;
      const to = deeper ? join(deepDir, 'to') : `${repo}-to`;
      if (deeper) await mkdir(deepDir);
      git(repo, ['worktree', 'add', '-q', from, '-b', 'relative']);
      expect(readFileSync(join(from, '.git'), 'utf8')).toMatch(/^gitdir: \.\./);
      await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
      const hook = join(repo, '.git', 'renaming-fsmonitor');
      await writeFile(
        hook,
        `#!/bin/sh\n[ -d ${JSON.stringify(from)} ] && /bin/mv ${JSON.stringify(from)} ${JSON.stringify(to)}\nexit 1\n`,
        { mode: 0o755 },
      );
      git(repo, ['config', 'core.fsmonitor', hook]);
      try {
        await expect(moveWorktree(repo, from, to)).resolves.toBeUndefined();
        expect(await readFile(join(to, 'uncommitted.txt'), 'utf8')).toBe(
          'keep\n',
        );
        // Git works inside the moved checkout, and lists it at its new path.
        expect(git(to, ['rev-parse', '--absolute-git-dir'])).toContain(
          'worktrees',
        );
        expect(git(to, ['status', '--porcelain'])).toContain('uncommitted.txt');
        expect(git(repo, ['worktree', 'list', '--porcelain'])).toContain(
          `worktree ${realpathSync(to)}\n`,
        );
      } finally {
        for (const path of [to, from, deepDir, repo])
          await rm(path, { recursive: true, force: true });
      }
    },
    30_000,
  );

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

  it('keeps a move whose Git failed after the rename even when the old path was recreated', async () => {
    const repo = await checkout();
    const from = `${repo}-from`;
    const to = `${repo}-to`;
    git(repo, ['worktree', 'add', '-q', from, '-b', 'recreated']);
    await writeFile(join(from, 'uncommitted.txt'), 'keep\n');
    // Once: rename the checkout, then recreate an empty old path (an editor writing back), then Git fails.
    const once = join(repo, '.git', 'hook-ran');
    const hook = join(repo, '.git', 'recreating-fsmonitor');
    await writeFile(
      hook,
      `#!/bin/sh\n[ -e ${JSON.stringify(once)} ] || { /usr/bin/touch ${JSON.stringify(once)}; /bin/mv ${JSON.stringify(from)} ${JSON.stringify(to)} && /bin/mkdir ${JSON.stringify(from)}; }\nexit 1\n`,
      { mode: 0o755 },
    );
    git(repo, ['config', 'core.fsmonitor', hook]);
    try {
      await expect(moveWorktree(repo, from, to)).resolves.toBeUndefined();
      expect(await readFile(join(to, 'uncommitted.txt'), 'utf8')).toBe(
        'keep\n',
      );
      expect(registeredAt(to)).toBe(true);
    } finally {
      for (const path of [to, from, repo])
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

  // Git resolves a relative path against the repository, so the removal's own checks must too.
  it.each([
    ['an absolute', false],
    ['a repository-relative', true],
  ])(
    'treats a worktree removal at %s path Git finished during the timeout walk as done',
    async (_label, relative) => {
      const repo = await checkout();
      const checkoutPath = relative ? join(repo, 'removed') : `${repo}-removed`;
      git(repo, ['worktree', 'add', '-q', checkoutPath, '-b', 'removing']);
      const walk = holdWalkAfterTimer(getWorktreeDeleteTimeoutMs(), 0);
      const removing = removeWorktree(
        repo,
        relative ? 'removed' : checkoutPath,
      );
      removing.catch(() => undefined);
      try {
        await waitUntil(() => !existsSync(checkoutPath), 15_000);
        await delay(1_000);
        expect(walk.held()).toBe(true);
        walk.release();
        await expect(removing).resolves.toBeUndefined();
        expect(git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(
          'removing',
        );
      } finally {
        walk.release();
        await removing.catch(() => undefined);
        for (const path of [checkoutPath, repo])
          await rm(path, { recursive: true, force: true });
      }
    },
    30_000,
  );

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

  it("cancels a progress clone on Windows: System32's taskkill, /PID <git> /T /F, then the cancel rejection", async () => {
    const launched = jest.mocked(childProcess.execFile);
    const sockets: Socket[] = [];
    // A remote that accepts and never answers keeps the clone running.
    const server = createServer((socket) => sockets.push(socket));
    await new Promise<void>((listening) =>
      server.listen(0, '127.0.0.1', listening),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const destination = await mkdtemp(join(tmpdir(), 'git-cancel-clone-'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const systemRoot = process.env.SystemRoot;
    const controller = new AbortController();
    const cloning = cloneRepoWithProgress(
      `git://127.0.0.1:${port}/repo`,
      join(destination, 'repo'),
      {
        nonInteractive: true,
        signal: controller.signal,
        onProgress: () => undefined,
      },
    );
    cloning.catch(() => undefined);
    try {
      await waitUntil(() => sockets.length > 0, 10_000);
      launched.mockClear();
      let ended = '';
      // taskkill /T /F ends Git's tree; Git's group stands in for it here.
      launched.mockImplementationOnce((_file, args, _options, callback) => {
        const pid = Number(Array.from(args ?? [])[1]);
        ended = childProcess.execFileSync(
          '/bin/ps',
          ['-o', 'command=', '-p', `${pid}`],
          { encoding: 'utf8' },
        );
        process.kill(-pid, 'SIGKILL');
        return realExecFile('/bin/sleep', ['0.1'], () =>
          callback?.(null, '', ''),
        );
      });
      process.env.SystemRoot = 'C:\\Windows';
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        controller.abort();
      } finally {
        if (platform) Object.defineProperty(process, 'platform', platform);
      }
      expect(launched.mock.calls).toEqual([
        [
          'C:\\Windows\\System32\\taskkill.exe',
          ['/PID', expect.stringMatching(/^\d+$/), '/T', '/F'],
          expect.anything(),
          expect.any(Function),
        ],
      ]);
      // The pid taskkill got is the clone's Git.
      expect(ended).toContain(join(destination, 'repo'));
      await expect(cloning).rejects.toThrow('Clone cancelled or timed out');
    } finally {
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
      for (const socket of sockets) socket.destroy();
      server.close();
      await cloning.catch(() => undefined);
      await rm(destination, { recursive: true, force: true });
    }
  });

  /**
   * A clone from an `ext::` remote whose helper leaves a stray in Git's process
   * group holding Git's stderr (a `sleep`, or a `perl` that ignores SIGTERM),
   * then exits 1 after 1 s or, with `block`, keeps Git waiting.
   */
  async function withExtClone(
    clone: (url: string, destination: string) => Promise<void>,
    helper: { ignoresTerm?: boolean; block?: boolean },
    body: (run: {
      cloning: Promise<void>;
      gitPid: number;
      strayPid: number;
    }) => Promise<void>,
  ): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'git-cancel-ext-'));
    const strayFile = join(dir, 'stray.pid');
    const stray = helper.ignoresTerm
      ? `/usr/bin/perl -e '$SIG{TERM} = "IGNORE"; open(my $f, ">", $ARGV[0]); print $f $$; close $f; sleep 30' ${JSON.stringify(strayFile)} </dev/null >/dev/null &`
      : `(/bin/sleep 30 </dev/null >/dev/null & echo $! > ${JSON.stringify(strayFile)})`;
    await writeFile(
      join(dir, 'remote'),
      `#!/bin/sh\n${stray}\n${helper.block ? 'exec /bin/sleep 30' : '/bin/sleep 1; exit 1'}\n`,
      { mode: 0o755 },
    );
    const config = [
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
    ];
    const saved = config.map((name) => process.env[name]);
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'protocol.ext.allow',
      GIT_CONFIG_VALUE_0: 'always',
    });
    const destination = join(dir, 'repo');
    const cloning = clone(`ext::${join(dir, 'remote')}`, destination);
    cloning.catch(() => undefined);
    const strayPid = (): number =>
      Number(readFileSync(strayFile, { encoding: 'utf8', flag: 'a+' }) || 0);
    try {
      let gitPid = 0;
      await waitUntil(() => {
        // The clone's own Git is the process whose command line names the destination.
        gitPid = Number(
          childProcess
            .execFileSync('/bin/ps', ['-A', '-o', 'pid=,command='], {
              encoding: 'utf8',
            })
            .split('\n')
            .find((line) => line.includes(destination))
            ?.trim()
            .split(/\s+/)[0] ?? 0,
        );
        return gitPid > 0 && strayPid() > 0;
      }, 10_000);
      expect(gitPid).toBeGreaterThan(0);
      await body({ cloning, gitPid, strayPid: strayPid() });
    } finally {
      config.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
      });
      killOwn(strayPid(), /sleep|perl/);
      await cloning.catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  }
  /** Runs `abort` with `process.platform` set to win32 and SystemRoot to C:\Windows. */
  const asWindows = (abort: () => void): void => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const systemRoot = process.env.SystemRoot;
    process.env.SystemRoot = 'C:\\Windows';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      abort();
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
      if (systemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = systemRoot;
    }
  };
  const progressClone =
    (signal: AbortSignal) =>
    (url: string, destination: string): Promise<void> =>
      cloneRepoWithProgress(url, destination, {
        nonInteractive: true,
        signal,
        onProgress: () => undefined,
      });
  const liveClone =
    (signal: AbortSignal) =>
    (url: string, destination: string): Promise<void> =>
      cloneRepoWithLiveProgress(url, destination, {
        signal,
        onProgress: () => undefined,
      });

  it("ends a progress clone's group after its Git exited, and settles", async () => {
    const controller = new AbortController();
    await withExtClone(
      progressClone(controller.signal),
      {},
      async ({ cloning, gitPid, strayPid }) => {
        await waitUntil(() => !alive(gitPid), 10_000);
        expect(alive(gitPid)).toBe(false);
        controller.abort();
        expect(await settlesWithin(cloning, 6_000)).toBe(true);
        await expect(cloning).rejects.toThrow('Clone cancelled or timed out');
        await waitUntil(() => !alive(strayPid), 2_000);
        expect(alive(strayPid)).toBe(false);
      },
    );
  });

  it("ends a live-progress clone's group after its Git exited, and settles", async () => {
    const controller = new AbortController();
    await withExtClone(
      liveClone(controller.signal),
      {},
      async ({ cloning, gitPid, strayPid }) => {
        await waitUntil(() => !alive(gitPid), 10_000);
        expect(alive(gitPid)).toBe(false);
        controller.abort();
        expect(await settlesWithin(cloning, 6_000)).toBe(true);
        await expect(cloning).rejects.toThrow('Clone cancelled');
        await waitUntil(() => !alive(strayPid), 2_000);
        expect(alive(strayPid)).toBe(false);
      },
    );
  });

  it('SIGKILLs a same-group helper that ignored SIGTERM after a live-progress clone was cancelled', async () => {
    const controller = new AbortController();
    await withExtClone(
      liveClone(controller.signal),
      { ignoresTerm: true, block: true },
      async ({ cloning, strayPid }) => {
        controller.abort();
        // The helper outlives SIGTERM, so only the grace's SIGKILL lets the clone settle.
        expect(await settlesWithin(cloning, 8_000)).toBe(true);
        await expect(cloning).rejects.toThrow('Clone cancelled');
        await waitUntil(() => !alive(strayPid), 2_000);
        expect(alive(strayPid)).toBe(false);
      },
    );
  });

  it('launches no taskkill on Windows for a clone whose Git exited, and settles', async () => {
    const launched = jest.mocked(childProcess.execFile);
    for (const clone of [progressClone, liveClone]) {
      const controller = new AbortController();
      await withExtClone(
        clone(controller.signal),
        {},
        async ({ cloning, gitPid }) => {
          await waitUntil(() => !alive(gitPid), 10_000);
          expect(alive(gitPid)).toBe(false);
          launched.mockClear();
          asWindows(() => controller.abort());
          expect(launched).not.toHaveBeenCalled();
          expect(await settlesWithin(cloning, 6_000)).toBe(true);
        },
      );
    }
  });

  it('starts no helper listing and sends no kill when the signal aborts after the read settled', async () => {
    const repo = await checkout();
    const controller = new AbortController();
    const launched = jest.mocked(childProcess.execFile);
    const kill = jest.spyOn(process, 'kill');
    const listeners = getEventListeners(controller.signal, 'abort').length;
    try {
      await gitChangeSetReads(repo, controller.signal).read(nameStatus);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(
        listeners,
      );
      launched.mockClear();
      // A listener left behind would launch the listing synchronously here.
      controller.abort();
      expect(launched).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      await rm(repo, { recursive: true, force: true });
    }
  });
});

type Outcome = { result: unknown } | { error: Record<string, unknown> };

const localEvent: Partial<IpcMainInvokeEvent> = {};
// A remote-control bridge sender, which the desktop resolves to a
// `remote-device:<id>` principal with the desktop grants.
const remoteEvent = { sender: { id: 9_001 }, remoteDeviceId: 'device-01' };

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
async function changedFilesResult(
  request: unknown,
): Promise<ActivityChangedFilesResponse> {
  const handler = mockHandlers.get(IPC_CHANNELS.activityChangedFiles);
  if (!handler) throw new Error('activity:changed-files was not registered');
  const value = await handler(localEvent, request);
  if (!isChangedFilesResponse(value))
    throw new Error('expected a changed-files response');
  return value;
}

function isChangedFileList(value: unknown): value is ChangedFileInfo[] {
  return (
    Array.isArray(value) &&
    value.every(
      (file: unknown) =>
        typeof file === 'object' &&
        file !== null &&
        typeof Reflect.get(file, 'path') === 'string' &&
        typeof Reflect.get(file, 'status') === 'string' &&
        typeof Reflect.get(file, 'insertions') === 'number',
    )
  );
}

function isChangedFilesResponse(
  value: unknown,
): value is ActivityChangedFilesResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    isChangedFileList(Reflect.get(value, 'uncommitted')) &&
    isChangedFileList(Reflect.get(value, 'committed'))
  );
}

const fileDiff = (request: unknown): Promise<Outcome> =>
  ipc(IPC_CHANNELS.activityFileDiff, request);
const turnFileDiff = (request: unknown): Promise<Outcome> =>
  ipc(IPC_CHANNELS.activityTurnFileDiff, request);

describe('activity:changed-files', () => {
  it('lists uncommitted and committed files of a single-repo worktree', async () => {
    const outcome = await changedFiles({
      projectId: SINGLE_WS,
      worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
    });
    expect(outcome).toMatchSnapshot();
    // The projection fetched origin first; the merge base keeps the upstream
    // commit out of the committed set.
    expect(
      git(fixture.repos[SINGLE_WS], ['rev-parse', 'refs/remotes/origin/main']),
    ).toBe(fixture.upstreamTip);
  });

  it('answers a tunneled caller with the same result', async () => {
    const request = {
      projectId: SINGLE_WS,
      worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
    };
    expect(await changedFiles(request, remoteEvent)).toEqual(
      await changedFiles(request),
    );
  });

  // A symlinked repos/ folder would list and fetch another checkout on this
  // computer (CAN-8685).
  posixIt(
    'lists only repositories whose folder resolves inside the worktree',
    async () => {
      const worktree = fixture.worktreePath(MULTI_WS);
      const repos = join(worktree, 'repos');
      const moved = join(worktree, 'repos-moved');
      const outside = join(fixture.dir, 'outside-repos');
      const stolen = join(outside, 'alpha');
      await mkdir(stolen, { recursive: true });
      git(stolen, ['init', '-q']);
      await writeFile(join(stolen, 'stolen-secret.txt'), 'outside\n');
      childProcess.execFileSync('mv', [repos, moved]);
      await symlink(outside, repos);
      try {
        const listed = JSON.stringify(
          await changedFiles({
            projectId: MULTI_WS,
            worktreeId: diffGoldenWorktreeUuid(MULTI_WS),
          }),
        );
        expect(listed).not.toContain('stolen-secret');
        expect(listed).toContain('root.txt');
      } finally {
        await rm(repos, { force: true });
        childProcess.execFileSync('mv', [moved, repos]);
      }
    },
  );

  it('drops rename and copy line counts and the renamed binary flag (1)', async () => {
    const response = await changedFilesResult({
      projectId: SINGLE_WS,
      worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
    });
    expect(
      response.committed.filter(
        (file) => file.status === 'renamed' || file.status === 'copied',
      ),
    ).toMatchSnapshot();
  });

  it('keeps 200 untracked files without a truncated flag (2)', async () => {
    const response = await changedFilesResult({
      projectId: MANY_WS,
      worktreeId: diffGoldenWorktreeUuid(MANY_WS),
    });
    expect({
      keys: Object.keys(response),
      count: response.uncommitted.length,
      first: response.uncommitted[0],
      last: response.uncommitted.at(-1),
      insertions: response.uncommitted.reduce(
        (sum, file) => sum + file.insertions,
        0,
      ),
      committed: response.committed,
    }).toMatchSnapshot();
  });

  it('reads Git failures in a checkout without a commit as empty (3)', async () => {
    expect(
      await changedFiles({
        projectId: UNBORN_WS,
        worktreeId: diffGoldenWorktreeUuid(UNBORN_WS),
      }),
    ).toMatchSnapshot();
  });

  posixIt(
    'decodes Git-quoted filename identities while retaining edge trimming (CAN-3224)',
    async () => {
      expect(
        await changedFiles({
          projectId: POSIX_WS,
          worktreeId: diffGoldenWorktreeUuid(POSIX_WS),
        }),
      ).toMatchSnapshot();
    },
  );

  it('marks unmerged paths during a stopped merge (5)', async () => {
    expect(
      await changedFiles({
        projectId: CONFLICT_WS,
        worktreeId: diffGoldenWorktreeUuid(CONFLICT_WS),
      }),
    ).toMatchSnapshot();
  });

  it('selects the local default without origin and lists nothing committed for a missing base', async () => {
    expect(
      await changedFiles({
        projectId: NO_ORIGIN_WS,
        worktreeId: diffGoldenWorktreeUuid(NO_ORIGIN_WS),
      }),
    ).toMatchSnapshot('local main');
    expect(
      await changedFiles({
        projectId: NO_ORIGIN_WS,
        worktreeId: diffGoldenWorktreeUuid(NO_ORIGIN_WS, GONE_BASE_WORKTREE),
      }),
    ).toMatchSnapshot('missing tracked base');
  });

  it('fans out over multi-repo checkouts with repository identity', async () => {
    expect(
      await changedFiles({
        projectId: MULTI_WS,
        worktreeId: diffGoldenWorktreeUuid(MULTI_WS),
      }),
    ).toMatchSnapshot();
  });

  it('returns nothing for a Git-pending worktree reservation', async () => {
    expect(
      await changedFiles({
        projectId: PENDING_WS,
        worktreeId: diffGoldenWorktreeUuid(PENDING_WS, PENDING_WORKTREE),
      }),
    ).toMatchSnapshot();
  });

  it('keeps the failures of invalid and unknown scopes', async () => {
    for (const request of [
      { projectId: 'Bad', worktreeId: diffGoldenWorktreeUuid(SINGLE_WS) },
      { projectId: SINGLE_WS, worktreeId: '' },
      { projectId: 'ghost-ws', worktreeId: diffGoldenWorktreeUuid(SINGLE_WS) },
      { projectId: SINGLE_WS, worktreeId: 'ghost-01' },
    ])
      expect(await changedFiles(request)).toMatchSnapshot(
        `${request.projectId}/${request.worktreeId}`,
      );
  });
});

describe('activity:file-diff', () => {
  const sources = ['uncommitted', 'committed', 'combined'] as const;

  it('reads each source for each kind of change', async () => {
    for (const filePath of [
      'edit.txt',
      'renamed.txt',
      'copied.txt',
      'delete-me.txt',
      'image.bin',
      'bin-renamed.bin',
      'uncommitted-edit.txt',
      'keep.txt',
      'staged-new.txt',
      'staged-renamed.txt',
      'café.md',
      'untracked.txt',
      'untracked.bin',
      'big-untracked.txt',
      'missing.txt',
    ])
      for (const source of sources)
        expect(
          await fileDiff({
            projectId: SINGLE_WS,
            worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
            filePath,
            source,
          }),
        ).toMatchSnapshot(`${filePath} ${source}`);
  });

  it('selects multi-repo checkouts by repository id', async () => {
    for (const [repoId, filePath] of [
      [undefined, 'root.txt'],
      [WORKSPACE_ROOT_REPO_ID, 'root-committed.txt'],
      ['alpha', 'shared.txt'],
      ['beta', 'beta-committed.txt'],
    ] as const)
      for (const source of sources)
        expect(
          await fileDiff({
            projectId: MULTI_WS,
            worktreeId: diffGoldenWorktreeUuid(MULTI_WS),
            ...(repoId === undefined ? {} : { repoId }),
            filePath,
            source,
          }),
        ).toMatchSnapshot(`${String(repoId)} ${filePath} ${source}`);
  });

  it('reads an unborn checkout and a missing base', async () => {
    for (const source of sources) {
      expect(
        await fileDiff({
          projectId: UNBORN_WS,
          worktreeId: diffGoldenWorktreeUuid(UNBORN_WS),
          filePath: 'staged.txt',
          source,
        }),
      ).toMatchSnapshot(`unborn ${source}`);
      expect(
        await fileDiff({
          projectId: NO_ORIGIN_WS,
          worktreeId: diffGoldenWorktreeUuid(NO_ORIGIN_WS, GONE_BASE_WORKTREE),
          filePath: 'README.md',
          source,
        }),
      ).toMatchSnapshot(`missing base ${source}`);
    }
  });

  // A paired desktop reads these diffs too (CAN-7777): a symlink in the
  // checkout never hands it a file outside the worktree.
  posixIt(
    'never reads through a symlink to a file outside the worktree',
    async () => {
      const worktree = fixture.worktreePath(SINGLE_WS);
      const outside = join(fixture.dir, 'outside-the-worktree');
      // 15 bytes, so its base64 shows up whole inside a data URL.
      const secret = 'outside secret\n';
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'secret.txt'), secret);
      await writeFile(join(outside, 'secret.png'), secret);
      // A link outside, reached through the folder link: it must read as
      // a missing image does, so nothing outside can be told apart.
      await symlink('secret.png', join(outside, 'alias.png'));
      const links = {
        'link-file.txt': join(outside, 'secret.txt'),
        'link-image.png': join(outside, 'secret.png'),
        'link-dir': outside,
      };
      for (const [name, target] of Object.entries(links))
        await symlink(target, join(worktree, name));
      try {
        for (const filePath of [
          'link-file.txt',
          'link-image.png',
          'link-dir/secret.txt',
          'link-dir/secret.png',
        ])
          for (const source of ['uncommitted', 'combined'] as const) {
            const read = JSON.stringify(
              await fileDiff({
                projectId: SINGLE_WS,
                worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
                filePath,
                source,
              }),
            );
            const leaked =
              read.includes('outside secret') ||
              read.includes(Buffer.from(secret).toString('base64'));
            expect({ filePath, source, leaked }).toEqual({
              filePath,
              source,
              leaked: false,
            });
          }
        // A symlink reads as its target, as Git stores it.
        expect(
          JSON.stringify(
            await fileDiff({
              projectId: SINGLE_WS,
              worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
              filePath: 'link-file.txt',
              source: 'uncommitted',
            }),
          ),
        ).toContain('outside-the-worktree/secret.txt');
        for (const source of ['uncommitted', 'combined']) {
          // The same answer but for the path the reply echoes.
          const read = async (filePath: string): Promise<string> =>
            JSON.stringify(
              await fileDiff({
                projectId: SINGLE_WS,
                worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
                filePath,
                source,
              }),
            ).replaceAll(filePath, '<path>');
          expect(await read('link-dir/alias.png')).toBe(
            await read('link-dir/missing.png'),
          );
        }
        // So does one named like an image, rather than an empty image.
        for (const source of ['uncommitted', 'combined'])
          expect(
            await fileDiff({
              projectId: SINGLE_WS,
              worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
              filePath: 'link-image.png',
              source,
            }),
          ).toMatchObject({
            result: { binary: false, newValue: join(outside, 'secret.png') },
          });
      } finally {
        for (const name of Object.keys(links))
          await rm(join(worktree, name), { force: true });
      }
    },
  );

  posixIt(
    'reads a symlink to a binary file as its path and never blocks on a named pipe (CAN-8656)',
    async () => {
      const worktree = fixture.worktreePath(SINGLE_WS);
      const outside = join(fixture.dir, 'outside-binary');
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'secret.bin'), Buffer.from([80, 0, 75, 0]));
      const link = join(worktree, 'link-binary.txt');
      const pipe = join(worktree, 'pipe.txt');
      await symlink(join(outside, 'secret.bin'), link);
      childProcess.execFileSync('mkfifo', [pipe]);
      const read = (filePath: string, source: string): Promise<unknown> =>
        fileDiff({
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          filePath,
          source,
        });
      try {
        for (const source of ['uncommitted', 'combined']) {
          // The binary check never follows the link: the diff is its path.
          expect(await read('link-binary.txt', source)).toMatchObject({
            result: {
              binary: false,
              newValue: join(outside, 'secret.bin'),
            },
          });
          // A read that blocks on the pipe loses to the timer, which stops
          // once the read settles.
          const timer = new AbortController();
          const blocked = delay(10_000, 'blocked', { signal: timer.signal });
          const settled = await Promise.race([
            read('pipe.txt', source),
            blocked,
          ]).finally(() => timer.abort());
          await blocked.catch(() => undefined);
          expect(settled).toMatchObject({
            result: { binary: false, newValue: '' },
          });
        }
      } finally {
        // Release a read a failing run left waiting on the pipe.
        const writer = await open(pipe, fsConstants.O_RDWR).catch(() => null);
        await writer?.close();
        await rm(pipe, { force: true });
        await rm(link, { force: true });
      }
    },
  );

  posixIt(
    'refuses a repository folder that resolves outside the worktree before Git runs (CAN-8656)',
    async () => {
      const link = join(fixture.worktreePath(MULTI_WS), 'repos', 'elsewhere');
      await symlink(fixture.worktreePath(SINGLE_WS), link);
      const ids = {
        projectId: MULTI_WS,
        worktreeId: diffGoldenWorktreeUuid(MULTI_WS),
        repoId: 'elsewhere',
        filePath: 'edit.txt',
      };
      const refused = { error: { message: 'Invalid repoId' } };
      try {
        for (const source of sources)
          expect(await fileDiff({ ...ids, source })).toMatchObject(refused);
        expect(
          await turnFileDiff({
            ...ids,
            startTree: fixture.turn.startTree,
            endTree: fixture.turn.endTree,
          }),
        ).toMatchObject(refused);
      } finally {
        await rm(link, { force: true });
      }
    },
  );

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
    } finally {
      await rm(join(worktree, '.env'), { force: true });
      await rm(join(worktree, 'nested'), { recursive: true, force: true });
      await writeFile(exclude, excluded);
    }
  });

  // Git reads a leading colon as pathspec syntax: the ignore check must test
  // the same literal name the diff opens (CAN-8685, review 1).
  posixIt(
    'refuses an ignored file whose name starts with a colon to a remote caller',
    async () => {
      const worktree = fixture.worktreePath(SINGLE_WS);
      const exclude = resolve(
        worktree,
        git(worktree, ['rev-parse', '--git-path', 'info/exclude']),
      );
      const excluded = await readFile(exclude, 'utf8').catch(() => '');
      await writeFile(exclude, `${excluded}\n/:colon.env\n`);
      await writeFile(join(worktree, ':colon.env'), 'API_KEY=colon\n');
      try {
        expect(
          await ipc(
            IPC_CHANNELS.activityFileDiff,
            {
              projectId: SINGLE_WS,
              worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
              filePath: ':colon.env',
              source: 'uncommitted',
            },
            remoteEvent,
          ),
        ).toMatchObject({
          error: { message: 'This file is not shown remotely' },
        });
        expect(await workingTreeIgnoreState(worktree, ':colon.env')).toBe(
          'withheld',
        );
      } finally {
        await rm(join(worktree, ':colon.env'), { force: true });
        await writeFile(exclude, excluded);
      }
    },
  );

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
    } finally {
      git(worktree, ['rm', '--cached', '-q', 'secret1.env']);
      await rm(join(worktree, 'secret1.env'), { force: true });
      await rm(join(worktree, 'secret[1].env'), { force: true });
      await rm(join(worktree, 'app'), { recursive: true, force: true });
      await writeFile(exclude, excluded);
    }
  });

  // A file counts as tracked only when the index names exactly it: an
  // index entry under a same-named directory doesn't (review 4).
  posixIt(
    'refuses an ignored file whose path is a directory of a tracked path',
    async () => {
      const worktree = fixture.worktreePath(SINGLE_WS);
      const exclude = resolve(
        worktree,
        git(worktree, ['rev-parse', '--git-path', 'info/exclude']),
      );
      const excluded = await readFile(exclude, 'utf8').catch(() => '');
      await writeFile(exclude, `${excluded}\n/cfg\n`);
      // The index keeps `cfg/a.txt` while the working tree has a file `cfg`.
      await mkdir(join(worktree, 'cfg'), { recursive: true });
      await writeFile(join(worktree, 'cfg', 'a.txt'), 'tracked\n');
      git(worktree, ['add', '-f', 'cfg/a.txt']);
      await rm(join(worktree, 'cfg'), { recursive: true, force: true });
      await writeFile(join(worktree, 'cfg'), 'API_KEY=prefix\n');
      try {
        expect(
          await ipc(
            IPC_CHANNELS.activityFileDiff,
            {
              projectId: SINGLE_WS,
              worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
              filePath: 'cfg',
              source: 'uncommitted',
            },
            remoteEvent,
          ),
        ).toMatchObject({
          error: { message: 'This file is not shown remotely' },
        });
        expect(await workingTreeIgnoreState(worktree, 'cfg')).toBe('withheld');
      } finally {
        git(worktree, ['rm', '--cached', '-q', 'cfg/a.txt']);
        await rm(join(worktree, 'cfg'), { recursive: true, force: true });
        await writeFile(exclude, excluded);
      }
    },
  );

  // The remote ignore check refuses only an ignored untracked file's
  // working-tree contents, not names or states that carry none (review 5).
  posixIt('reads remotely what the ignore check must not refuse', async () => {
    const remoteRead = async (
      projectId: string,
      filePath: string,
    ): Promise<[Outcome, Outcome]> => {
      const request = {
        projectId,
        worktreeId: diffGoldenWorktreeUuid(projectId),
        filePath,
        source: 'uncommitted',
      };
      return [
        await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
        await fileDiff(request),
      ];
    };
    const single = fixture.worktreePath(SINGLE_WS);
    const posix = fixture.worktreePath(POSIX_WS);
    const excludes = [single, posix].map((tree) =>
      resolve(tree, git(tree, ['rev-parse', '--git-path', 'info/exclude'])),
    );
    const saved = await Promise.all(
      excludes.map((path) => readFile(path, 'utf8').catch(() => '')),
    );
    // A staged deletion of a committed file that now matches a rule.
    await writeFile(excludes[0], `${saved[0]}\n/keep.txt\n`);
    // A tracked file that matches a rule, its name starting with a space.
    await writeFile(excludes[1], `${saved[1]}\n/ lead.txt\n`);
    git(posix, ['add', '-f', ' lead.txt']);
    try {
      const same = async (
        projectId: string,
        filePath: string,
      ): Promise<boolean> => {
        const [remote, local] = await remoteRead(projectId, filePath);
        return JSON.stringify(remote) === JSON.stringify(local);
      };
      const [nul] = await remoteRead(SINGLE_WS, 'untracked.txt\0.env');
      // A name Git would quote, committed on this branch, read combined.
      const backslashRequest = {
        projectId: POSIX_WS,
        worktreeId: diffGoldenWorktreeUuid(POSIX_WS),
        filePath: 'b\\slash.txt',
        source: 'combined',
      };
      const backslash = await ipc(
        IPC_CHANNELS.activityFileDiff,
        backslashRequest,
        remoteEvent,
      );
      // Each case on its own line, so a failure names every one that broke.
      expect({
        stagedDeletion: await same(SINGLE_WS, 'keep.txt'),
        // A backslash is an ordinary name character here, and the gate lists
        // the exact name, not Git's quoted form (CAN-8823, CAN-8763).
        backslashName:
          'result' in backslash &&
          JSON.stringify(backslash) ===
            JSON.stringify(await fileDiff(backslashRequest)),
        leadingSpace: await same(POSIX_WS, ' lead.txt'),
        // A NUL would split one path into several ignore records.
        nulRefused:
          'error' in nul &&
          nul.error.message === 'This file is not shown remotely',
      }).toEqual({
        stagedDeletion: true,
        backslashName: true,
        leadingSpace: true,
        nulRefused: true,
      });
      // A staged deletion recreated while the request is in flight, once Git
      // is asked for its committed side, is never served: it is refused, or
      // read as absent (review 10).
      const secret = 'API_KEY=raced\n';
      let raced = false;
      mockBeforeGit = (args): void => {
        if (
          raced ||
          !args.some(
            (arg) => typeof arg === 'string' && arg.endsWith(':keep.txt'),
          )
        )
          return;
        raced = true;
        writeFileSync(join(single, 'keep.txt'), secret);
      };
      let racedRead: Outcome;
      try {
        [racedRead] = await remoteRead(SINGLE_WS, 'keep.txt');
      } finally {
        mockBeforeGit = undefined;
        await rm(join(single, 'keep.txt'), { force: true });
      }
      expect({
        raced,
        served: JSON.stringify(racedRead).includes('API_KEY=raced'),
      }).toEqual({ raced: true, served: false });
      // A deletion committed since the merge base that now matches a rule
      // shows only Git's side in a combined diff, as locally (review 10).
      const combined = {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
        filePath: 'keep.txt',
        source: 'combined',
      };
      git(single, ['commit', '-q', '-m', 'drop keep', '--only', 'keep.txt']);
      let committedDeletion: [Outcome, Outcome];
      try {
        committedDeletion = [
          await ipc(IPC_CHANNELS.activityFileDiff, combined, remoteEvent),
          await fileDiff(combined),
        ];
      } finally {
        git(single, ['reset', '-q', '--soft', 'HEAD~1']);
      }
      expect(committedDeletion[0]).toEqual(committedDeletion[1]);
      expect(committedDeletion[0]).toMatchObject({
        result: { oldValue: 'keep\n', newValue: '' },
      });
      // A listed path whose working-tree file is untracked and ignored is
      // refused by the ignore check, past the listed-path gate: a staged
      // deletion recreated in place, and a committed file removed from the
      // index with an ignore rule (CAN-8685 after CAN-8720).
      await writeFile(join(single, 'keep.txt'), 'API_KEY=recreated\n');
      await writeFile(excludes[0], `${saved[0]}\n/keep.txt\n/edit.txt\n`);
      git(single, ['rm', '--cached', '-q', 'edit.txt']);
      const [recreated] = await remoteRead(SINGLE_WS, 'keep.txt');
      const [unindexed] = await remoteRead(SINGLE_WS, 'edit.txt');
      expect({ recreated, unindexed }).toMatchObject({
        recreated: {
          error: { message: 'Ignored files are not shown remotely' },
        },
        unindexed: {
          error: { message: 'Ignored files are not shown remotely' },
        },
      });
      // That refusal reaches the remote caller, after the IPC conversion, as
      // its own code with fixed copy.
      const handler = mockHandlers.get(IPC_CHANNELS.activityFileDiff);
      if (!handler) throw new Error('activity:file-diff was not registered');
      const thrown: unknown = await Promise.resolve()
        .then(() =>
          handler(remoteEvent, {
            projectId: SINGLE_WS,
            worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
            filePath: 'edit.txt',
            source: 'uncommitted',
          }),
        )
        .then(
          () => undefined,
          (refused: unknown) => refused,
        );
      const converted: unknown = JSON.parse(
        toIpcRejection(IPC_CHANNELS.activityFileDiff, thrown).message,
      );
      expect(converted).toHaveProperty(
        'appError.code',
        'input.remote_ignored_file_refused',
      );
      expect(converted).toHaveProperty(
        'appError.copy.title',
        "This file isn't shown on another computer.",
      );
    } finally {
      await rm(join(single, 'keep.txt'), { force: true });
      git(single, ['reset', '-q', '--', 'edit.txt']);
      git(posix, ['rm', '--cached', '-q', ' lead.txt']);
      await Promise.all(
        excludes.map((path, index) => writeFile(path, saved[index])),
      );
    }
  });

  // A remote committed diff reads only a path in the committed change set:
  // never an unchanged tracked file's history. This computer's own windows
  // read any path (CAN-7777, #11592 review 5).
  it('reads a remote committed diff only for a changed path', async () => {
    const unchanged = {
      projectId: MANY_WS,
      worktreeId: diffGoldenWorktreeUuid(MANY_WS),
      filePath: 'README.md',
      source: 'committed',
    };
    const changed = {
      projectId: SINGLE_WS,
      worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
      filePath: 'copy-src.txt',
      source: 'committed',
    };
    expect(
      await ipc(IPC_CHANNELS.activityFileDiff, unchanged, remoteEvent),
    ).toMatchObject({ error: { message: 'This file is not shown remotely' } });
    expect(await fileDiff(unchanged)).toMatchObject({
      result: { oldValue: 'many\n', newValue: 'many\n' },
    });
    expect(
      await ipc(IPC_CHANNELS.activityFileDiff, changed, remoteEvent),
    ).toEqual(await fileDiff(changed));
    // A path changed only in the working tree has no committed change, so
    // its committed diff is refused too (review 6); locally it reads.
    const workingTreeOnly = { ...changed, filePath: 'uncommitted-edit.txt' };
    expect(
      await ipc(IPC_CHANNELS.activityFileDiff, workingTreeOnly, remoteEvent),
    ).toMatchObject({ error: { message: 'This file is not shown remotely' } });
    expect(await fileDiff(workingTreeOnly)).toHaveProperty('result');
    expect(JSON.stringify(await fileDiff(changed))).toContain('copy tail');
  });

  // A listed file reads remotely whatever spelling its folder lists, and a
  // deletion under a folder replaced by a file shows Git's side (CAN-8713).
  // The stubbed listing stands in for APFS: an NFC folder listed in NFD, a
  // name listed in another case. An unlisted alias of an ignored file is
  // refused by the listed-path gate.
  // The gate lists Git's exact paths: a changed name with a trailing space
  // never admits its unchanged twin. It lists no more than Changed Files
  // (CAN-8823).
  posixIt('lists exact paths for the remote gate', async () => {
    const many = fixture.worktreePath(MANY_WS);
    const read = (
      projectId: string,
      filePath: string,
      source: string,
    ): Record<string, string> => ({
      projectId,
      worktreeId: diffGoldenWorktreeUuid(projectId),
      filePath,
      source,
    });
    const shown = async (
      args: Record<string, string>,
    ): Promise<{ remote: boolean; local: boolean }> => ({
      remote:
        'result' in
        (await ipc(IPC_CHANNELS.activityFileDiff, args, remoteEvent)),
      local: 'result' in (await fileDiff(args)),
    });
    // An untracked `README.md ` beside the unchanged, tracked `README.md`.
    await writeFile(join(many, 'README.md '), 'twin\n');
    try {
      expect({
        twin: await shown(read(MANY_WS, 'README.md', 'uncommitted')),
        exact: await shown(read(MANY_WS, 'README.md ', 'uncommitted')),
      }).toEqual({
        twin: { remote: false, local: true },
        exact: { remote: true, local: true },
      });
      // Committed on the branch instead, as the committed list's last row:
      // Changed Files trims it and shows `README.md`, so the gate admits
      // neither name (#11786 review 5).
      git(many, ['add', 'README.md ']);
      git(many, ['commit', '-q', '-m', 'twin', '--only', 'README.md ']);
      try {
        expect({
          twin: await shown(read(MANY_WS, 'README.md', 'combined')),
          exact: await shown(read(MANY_WS, 'README.md ', 'combined')),
        }).toEqual({
          twin: { remote: false, local: true },
          exact: { remote: false, local: true },
        });
      } finally {
        git(many, ['reset', '-q', '--soft', 'HEAD~1']);
        git(many, ['rm', '-q', '--cached', 'README.md ']);
      }
    } finally {
      await rm(join(many, 'README.md '), { force: true });
    }
    // Changed Files lists only the first 200 untracked files, so the gate
    // admits no more: one past them is refused remotely (#11786 review 1).
    expect({
      first: await shown(read(MANY_WS, 'u-000.txt', 'uncommitted')),
      pastCap: await shown(read(MANY_WS, 'u-204.txt', 'uncommitted')),
    }).toEqual({
      first: { remote: true, local: true },
      pastCap: { remote: false, local: true },
    });
    // Changed Files trims its listing, so a whitespace-only first name isn't
    // listed or counted: the gate counts the same 200 (#11786 review 4).
    await writeFile(join(many, ' '), 'space\n');
    try {
      expect({
        space: await shown(read(MANY_WS, ' ', 'uncommitted')),
        lastListed: await shown(read(MANY_WS, 'u-199.txt', 'uncommitted')),
        pastCap: await shown(read(MANY_WS, 'u-200.txt', 'uncommitted')),
      }).toEqual({
        space: { remote: false, local: true },
        lastListed: { remote: true, local: true },
        pastCap: { remote: false, local: true },
      });
    } finally {
      await rm(join(many, ' '), { force: true });
    }
    // A first name the trim only shortens: Changed Files shows `a` in its
    // place and counts it, so the gate admits neither name and still stops
    // at Changed Files' 200th file (#11786 review 5).
    await writeFile(join(many, '  a'), 'shortened\n');
    try {
      expect({
        shortened: await shown(read(MANY_WS, '  a', 'uncommitted')),
        lastListed: await shown(read(MANY_WS, 'u-198.txt', 'uncommitted')),
        pastCap: await shown(read(MANY_WS, 'u-199.txt', 'uncommitted')),
      }).toEqual({
        shortened: { remote: false, local: true },
        lastListed: { remote: true, local: true },
        pastCap: { remote: false, local: true },
      });
    } finally {
      await rm(join(many, '  a'), { force: true });
    }
    // Untracked names whose quoted listing passes 8 MiB (about 4 MiB as
    // Git's raw names): Changed Files drops the whole list, and the gate
    // admits none of it (#11786 review 3).
    const quoted = Array.from(
      { length: 17_300 },
      (_, index) => `${String(index).padStart(5, '0')}${'\\'.repeat(240)}`,
    );
    // In batches, under a low open-file limit.
    const eachName = async (
      act: (path: string) => Promise<unknown>,
    ): Promise<void> => {
      for (let start = 0; start < quoted.length; start += 100)
        await Promise.all(
          quoted.slice(start, start + 100).map((name) => act(join(many, name))),
        );
    };
    await eachName((path) => writeFile(path, ''));
    try {
      const listing = await changedFilesResult({
        projectId: MANY_WS,
        worktreeId: diffGoldenWorktreeUuid(MANY_WS),
      });
      expect(
        listing.uncommitted.filter((file) => file.status === 'untracked'),
      ).toEqual([]);
      // The gate's own refusal, for the first and the last name alike
      // (review 4); this computer's own windows read both.
      for (const name of [quoted[0] ?? '', quoted.at(-1) ?? '']) {
        expect(
          await ipc(
            IPC_CHANNELS.activityFileDiff,
            read(MANY_WS, name, 'uncommitted'),
            remoteEvent,
          ),
        ).toMatchObject({
          error: { message: 'This file is not shown remotely' },
        });
        expect(await shown(read(MANY_WS, name, 'uncommitted'))).toEqual({
          remote: false,
          local: true,
        });
      }
    } finally {
      await eachName((path) => rm(path, { force: true }));
    }
    // A staged rename's prior path isn't listed: on a case-insensitive
    // checkout it could name another file (#11786 review 1, CAN-8839).
    const renamedFrom = read(SINGLE_WS, 'staged-rename.txt', 'uncommitted');
    expect(await shown(renamedFrom)).toEqual({ remote: false, local: true });
    // An untracked name that isn't UTF-8 reaches the gate decoded with
    // U+FFFD, which could be another file's name: never listed. APFS refuses
    // such a name (EILSEQ), so this row runs on Linux only.
    if (process.platform === 'linux') {
      const badPath = Buffer.concat([
        Buffer.from(`${many}/`),
        Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]),
      ]);
      await writeFile(badPath, 'undecodable\n');
      try {
        expect(
          await shown(read(MANY_WS, 'bad\uFFFD.txt', 'uncommitted')),
        ).toEqual({ remote: false, local: true });
      } finally {
        await rm(badPath, { force: true });
      }
    }
  });

  posixIt('reads listed files whatever their on-disk spelling', async () => {
    const single = fixture.worktreePath(SINGLE_WS);
    const exclude = resolve(
      single,
      git(single, ['rev-parse', '--git-path', 'info/exclude']),
    );
    const saved = await readFile(exclude, 'utf8').catch(() => '');
    const nfc = 'caf\u00e9-notes';
    const nfd = 'cafe\u0301-notes';
    const { readdir: listed } =
      jest.requireActual<typeof FsPromises>('node:fs/promises');
    const remoteRead = async (filePath: string): Promise<Outcome> =>
      ipc(
        IPC_CHANNELS.activityFileDiff,
        {
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          filePath,
          source: 'uncommitted',
        },
        remoteEvent,
      );
    await mkdir(join(single, nfc), { recursive: true });
    await writeFile(join(single, nfc, 'notes.txt'), 'notes\n');
    await writeFile(join(single, 'Readme-Case.md'), 'readme\n');
    // A committed `fold/bar.txt` whose folder is now a file.
    await mkdir(join(single, 'fold'), { recursive: true });
    await writeFile(join(single, 'fold', 'bar.txt'), 'bar\n');
    git(single, ['add', 'fold/bar.txt']);
    git(single, ['commit', '-q', '-m', 'fold', '--only', 'fold/bar.txt']);
    await rm(join(single, 'fold'), { recursive: true });
    await writeFile(join(single, 'fold'), 'now a file\n');
    await writeFile(join(single, '.env'), 'API_KEY=local-only\n');
    await writeFile(exclude, `${saved}\n/.env\n`);
    try {
      mockReaddir = async (dir): Promise<string[]> =>
        (await listed(dir)).map((name) =>
          name === nfc
            ? nfd
            : name === 'Readme-Case.md'
              ? 'readme-case.md'
              : name,
        );
      const [nfdFolder, caseOnly, replacedFolder, ignoredAlias] = [
        await remoteRead(`${nfc}/notes.txt`),
        await remoteRead('Readme-Case.md'),
        await remoteRead('fold/bar.txt'),
        await remoteRead('.ENV'),
      ];
      expect({
        nfdFolder,
        caseOnly,
        replacedFolder,
        ignoredAlias,
      }).toMatchObject({
        nfdFolder: { result: { newValue: 'notes\n' } },
        caseOnly: { result: { newValue: 'readme\n' } },
        replacedFolder: { result: { oldValue: 'bar\n', newValue: '' } },
        ignoredAlias: { error: { message: 'This file is not shown remotely' } },
      });
    } finally {
      mockReaddir = undefined;
      git(single, ['reset', '-q', '--soft', 'HEAD~1']);
      git(single, ['rm', '--cached', '-q', 'fold/bar.txt']);
      await rm(join(single, 'fold'), { recursive: true, force: true });
      await rm(join(single, nfc), { recursive: true, force: true });
      await rm(join(single, 'Readme-Case.md'), { force: true });
      await rm(join(single, '.env'), { force: true });
      await writeFile(exclude, saved);
    }
  });

  // A listed deletion's file is gone to Git. On a case-insensitive checkout
  // another, unlisted file can answer to its name, so a remote read opens it
  // only under its exact name, else shows Git's side alone (CAN-8867). Here
  // `v.txt` sorts past Changed Files' 200 untracked files, and the folder
  // lists it as `V.txt`, the way APFS or NTFS list a file stored that way.
  posixIt('opens a listed deletion only under its exact name', async () => {
    const many = fixture.worktreePath(MANY_WS);
    const exclude = resolve(
      many,
      git(many, ['rev-parse', '--git-path', 'info/exclude']),
    );
    const saved = await readFile(exclude, 'utf8').catch(() => '');
    const { readdir: listed } =
      jest.requireActual<typeof FsPromises>('node:fs/promises');
    const request = {
      projectId: MANY_WS,
      worktreeId: diffGoldenWorktreeUuid(MANY_WS),
      filePath: 'v.txt',
      source: 'uncommitted',
    };
    await writeFile(join(many, 'v.txt'), 'committed\n');
    git(many, ['add', 'v.txt']);
    git(many, ['commit', '-q', '-m', 'v', '--only', 'v.txt']);
    git(many, ['rm', '-q', 'v.txt']);
    await writeFile(join(many, 'v.txt'), 'secret\n');
    try {
      // Spelled exactly on disk, the entry found reads as before.
      expect(
        await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
      ).toMatchObject({
        result: { oldValue: 'committed\n', newValue: 'secret\n' },
      });
      mockReaddir = async (dir): Promise<string[]> =>
        (await listed(dir)).map((name) => (name === 'v.txt' ? 'V.txt' : name));
      expect({
        remote: await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
        local: await fileDiff(request),
      }).toMatchObject({
        remote: { result: { oldValue: 'committed\n', newValue: '' } },
        local: { result: { oldValue: 'committed\n', newValue: 'secret\n' } },
      });
      // In every mode: a combined diff, which reads the working tree, shows
      // Git's side only too. A committed diff, held to the committed changes,
      // reads Git's history alone (here the commit that added `v.txt`), never
      // the working-tree file.
      expect({
        combined: await ipc(
          IPC_CHANNELS.activityFileDiff,
          { ...request, source: 'combined' },
          remoteEvent,
        ),
        committed: await ipc(
          IPC_CHANNELS.activityFileDiff,
          { ...request, source: 'committed' },
          remoteEvent,
        ),
      }).toMatchObject({
        combined: { result: { newValue: '' } },
        committed: { result: { oldValue: '', newValue: 'committed\n' } },
      });
      // A file swapped in under the exact name for the check, with the pinned
      // file put back before the read, still shows Git's side only (#11821
      // review 2).
      const exact = join(many, 'v.txt');
      const held = join(many, '.v-held');
      const restore = (): void => {
        mockBeforeRealpath = undefined;
        if (!existsSync(held)) return;
        rmSync(exact, { force: true });
        renameSync(held, exact);
      };
      mockReaddir = async (dir): Promise<string[]> => {
        if (!existsSync(held) && realpathSync(dir) === realpathSync(many)) {
          renameSync(exact, held);
          writeFileSync(exact, 'decoy\n');
          mockBeforeRealpath = restore;
        }
        return listed(dir);
      };
      try {
        expect(
          await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
        ).toMatchObject({
          result: { oldValue: 'committed\n', newValue: '' },
        });
      } finally {
        mockReaddir = undefined;
        restore();
      }
      // Ignored as well, it is still refused whole
      // (input.remote_ignored_file_refused), never shown as Git's side
      // alone (#11821 review 1).
      await writeFile(exclude, `${saved}\n/v.txt\n`);
      for (const source of ['uncommitted', 'combined'])
        expect(
          await ipc(
            IPC_CHANNELS.activityFileDiff,
            { ...request, source },
            remoteEvent,
          ),
        ).toMatchObject({
          error: { message: 'Ignored files are not shown remotely' },
        });
      expect(
        await ipc(
          IPC_CHANNELS.activityFileDiff,
          { ...request, source: 'committed' },
          remoteEvent,
        ),
      ).toMatchObject({ result: { newValue: 'committed\n' } });
    } finally {
      mockReaddir = undefined;
      await writeFile(exclude, saved);
      git(many, ['reset', '-q', '--soft', 'HEAD~1']);
      await rm(join(many, 'v.txt'), { force: true });
    }
  });

  // A file deleted on the branch and added back is no deletion: its
  // working-tree side reads under any spelling, as for any listed file
  // (#11821 review 1).
  posixIt('reads a re-added file as listed whatever its spelling', async () => {
    const many = fixture.worktreePath(MANY_WS);
    const { readdir: listed } =
      jest.requireActual<typeof FsPromises>('node:fs/promises');
    const request = {
      projectId: MANY_WS,
      worktreeId: diffGoldenWorktreeUuid(MANY_WS),
      filePath: 'README.md',
      source: 'combined',
    };
    git(many, ['rm', '-q', 'README.md']);
    git(many, ['commit', '-q', '-m', 'drop readme']);
    await writeFile(join(many, 'README.md'), 'added back\n');
    try {
      mockReaddir = async (dir): Promise<string[]> =>
        (await listed(dir)).map((name) =>
          name === 'README.md' ? 'readme.md' : name,
        );
      expect(
        await ipc(IPC_CHANNELS.activityFileDiff, request, remoteEvent),
      ).toMatchObject({ result: { newValue: 'added back\n' } });
    } finally {
      mockReaddir = undefined;
      git(many, ['reset', '-q', '--soft', 'HEAD~1']);
      git(many, ['reset', '-q', '--', 'README.md']);
      git(many, ['checkout', '-q', '--', 'README.md']);
    }
  });

  // A remote caller can't read Git metadata such as `.git/config`, which can
  // hold remote credentials, under any name that opens it (CAN-8720).
  posixIt('refuses Git metadata to a remote caller only', async () => {
    const single = fixture.worktreePath(SINGLE_WS);
    const request = (filePath: string, source = 'uncommitted'): unknown => ({
      projectId: SINGLE_WS,
      worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
      filePath,
      source,
    });
    const refused = async (
      filePath: string,
      source?: string,
    ): Promise<boolean> => {
      const outcome = await ipc(
        IPC_CHANNELS.activityFileDiff,
        request(filePath, source),
        remoteEvent,
      );
      return (
        'error' in outcome &&
        outcome.error.message === 'This file is not shown remotely'
      );
    };
    // A checkout whose `.git` is a folder, and a link that opens it.
    const nested = join(single, 'vendor-nested');
    await mkdir(nested, { recursive: true });
    git(nested, ['init', '-q']);
    await symlink('.git', join(nested, 'meta'));
    // Links to a `.git` in another folder (review 1).
    await mkdir(join(nested, 'docs'), { recursive: true });
    await symlink('../.git', join(nested, 'docs', 'meta'));
    await symlink('vendor-nested/.git', join(single, 'git-alias'));
    // File links into `.git`, whose folders are ordinary.
    await symlink('.git/config', join(nested, 'notes.txt'));
    await symlink('vendor-nested/.git/HEAD', join(single, 'head-link'));
    // A checkout in a folder whose name starts with `..` (review 2).
    const dotted = join(single, '..vendor');
    await mkdir(dotted, { recursive: true });
    git(dotted, ['init', '-q']);
    await mkdir(join(single, '..notes'), { recursive: true });
    await writeFile(join(single, '..notes', 'readme.txt'), 'plain\n');
    await symlink('..vendor/.git', join(single, 'dotted-alias'));
    // A `.git` that is a link to a folder elsewhere: the resolved path has
    // no `.git` in it, so the typed name is checked too (review 3).
    await mkdir(join(single, 'vendor-gitdir', 'objects'), { recursive: true });
    await writeFile(
      join(single, 'vendor-gitdir', 'HEAD'),
      'ref: refs/heads/main\n',
    );
    await writeFile(join(single, 'vendor-gitdir', 'config'), '[core]\n');
    // A Git folder whose `HEAD` is a symlink, as Git allows (review 5).
    const linkedHead = join(single, 'vendor-gitdir-linkhead');
    await mkdir(join(linkedHead, 'objects'), { recursive: true });
    await symlink('refs/heads/main', join(linkedHead, 'HEAD'));
    await writeFile(join(linkedHead, 'config'), '[core]\n');
    // A Git folder whose object store is a symlink (review 6).
    const linkedObjects = join(single, 'vendor-gitdir-linkobj');
    await mkdir(linkedObjects, { recursive: true });
    await writeFile(join(linkedObjects, 'HEAD'), 'ref: refs/heads/main\n');
    await symlink('../vendor-gitdir/objects', join(linkedObjects, 'objects'));
    await writeFile(join(linkedObjects, 'config'), '[core]\n');
    await mkdir(join(single, 'linked-vendor'), { recursive: true });
    await symlink('../vendor-gitdir', join(single, 'linked-vendor', '.git'));
    await mkdir(join(single, 'linked-upper'), { recursive: true });
    await symlink('../vendor-gitdir', join(single, 'linked-upper', '.GIT'));
    // A file inside a nested checkout: Git doesn't list it (review 4).
    await writeFile(join(nested, 'inner.txt'), 'inner\n');
    // Rows only one guard stops, once a path is listed (review 4): a `.git`
    // link to a folder with no Git layout, a link into a plain folder named
    // `.git`, and a Git folder that isn't named `.git`.
    await mkdir(join(single, 'plain-gitlike'), { recursive: true });
    await writeFile(join(single, 'plain-gitlike', 'config'), '[core]\n');
    await mkdir(join(single, 'linked-plain'), { recursive: true });
    await symlink('../plain-gitlike', join(single, 'linked-plain', '.git'));
    await mkdir(join(single, 'fake-nested', '.git'), { recursive: true });
    await writeFile(join(single, 'fake-nested', '.git', 'config'), '[core]\n');
    await symlink('.git', join(single, 'fake-nested', 'meta'));
    // A folder that can't be read is not a missing path (review 2).
    await mkdir(join(single, 'locked'), { recursive: true });
    chmodSync(join(single, 'locked'), 0o000);
    // Names that only look like `.git` are ordinary folders.
    await mkdir(join(single, '.github', 'workflows'), { recursive: true });
    await writeFile(
      join(single, '.github', 'workflows', 'x.yml'),
      'on: push\n',
    );
    await mkdir(join(single, 'foo.git'), { recursive: true });
    await writeFile(join(single, 'foo.git', 'x.txt'), 'plain\n');
    try {
      expect({
        gitConfig: await refused('vendor-nested/.git/config'),
        dottedPath: await refused('vendor-nested/./.git/config'),
        linkToGit: await refused('vendor-nested/meta/config'),
        linkFromSubfolder: await refused('vendor-nested/docs/meta/config'),
        linkFromRoot: await refused('git-alias/config'),
        linkFromRootCombined: await refused('git-alias/config', 'combined'),
        fileLink: await refused('vendor-nested/notes.txt'),
        fileLinkFromRoot: await refused('head-link'),
        // Paths Changed Files doesn't list are refused (review 4).
        missingFile: await refused('delete-me.txt'),
        missingFolder: await refused('gone/a.txt'),
        missingGitCase: await refused('missing/.GIT/config'),
        missingUnderLink: await refused('vendor-nested/docs/meta/gone.txt'),
        dottedFolder: await refused('..vendor/.git/config'),
        dottedFolderCombined: await refused('..vendor/.git/config', 'combined'),
        dottedLink: await refused('dotted-alias/config'),
        dottedPlainFile: await refused('..notes/readme.txt'),
        nestedCheckoutFile: await refused('vendor-nested/inner.txt'),
        gitFolderByName: await refused('vendor-gitdir/config'),
        gitFolderByNameCombined: await refused(
          'vendor-gitdir/config',
          'combined',
        ),
        linkedHeadFolder: await refused('vendor-gitdir-linkhead/config'),
        linkedObjectsFolder: await refused('vendor-gitdir-linkobj/config'),
        linkedObjectsFolderCombined: await refused(
          'vendor-gitdir-linkobj/config',
          'combined',
        ),
        linkedHeadFolderCombined: await refused(
          'vendor-gitdir-linkhead/config',
          'combined',
        ),
        gitLinkElsewhere: await refused('linked-vendor/.git/config'),
        gitLinkElsewhereCombined: await refused(
          'linked-vendor/.git/config',
          'combined',
        ),
        upperGitLinkElsewhere: await refused('linked-upper/.GIT/config'),
        gitFile: await refused('.git'),
        githubFolder: await refused('.github/workflows/x.yml'),
        dotGitSuffix: await refused('foo.git/x.txt'),
        plainFile: await refused('untracked.txt'),
      }).toEqual({
        gitConfig: true,
        dottedPath: true,
        linkToGit: true,
        linkFromSubfolder: true,
        linkFromRoot: true,
        linkFromRootCombined: true,
        fileLink: true,
        fileLinkFromRoot: true,
        missingFile: true,
        missingFolder: true,
        missingGitCase: true,
        missingUnderLink: true,
        dottedFolder: true,
        dottedFolderCombined: true,
        dottedLink: true,
        dottedPlainFile: false,
        nestedCheckoutFile: true,
        gitFolderByName: true,
        gitFolderByNameCombined: true,
        linkedHeadFolder: true,
        linkedObjectsFolder: true,
        linkedObjectsFolderCombined: true,
        linkedHeadFolderCombined: true,
        gitLinkElsewhere: true,
        gitLinkElsewhereCombined: true,
        upperGitLinkElsewhere: true,
        gitFile: true,
        githubFolder: false,
        dotGitSuffix: false,
        plainFile: false,
      });
      // Each guard on its own, past the listed-path gate: the typed name,
      // the resolved name or inode, and the Git folder layout, including a
      // repository root that is itself a Git folder (review 4).
      expect({
        typedName: await remoteReadPin(single, 'linked-plain/.git/config'),
        resolvedName: await remoteReadPin(single, 'fake-nested/meta/config'),
        gitLayout: await remoteReadPin(single, 'vendor-gitdir/config'),
        linkedObjectsLayout: await remoteReadPin(
          single,
          'vendor-gitdir-linkobj/config',
        ),
        // Past gate 1, the guard alone refuses these too (review 6).
        unreadableFolder: await remoteReadPin(single, 'locked/missing.txt'),
        deepPath: await remoteReadPin(single, `${'d/'.repeat(300)}x.txt`),
        linkedHeadLayout: await remoteReadPin(
          single,
          'vendor-gitdir-linkhead/config',
        ),
        gitFolderRoot: await remoteReadPin(join(nested, '.git'), 'config'),
        listedInGitFolder: (await getChangedFilesList(join(nested, '.git')))
          .length,
      }).toEqual({
        typedName: 'refused',
        resolvedName: 'refused',
        gitLayout: 'refused',
        linkedHeadLayout: 'refused',
        linkedObjectsLayout: 'refused',
        unreadableFolder: 'refused',
        deepPath: 'refused',
        gitFolderRoot: 'refused',
        listedInGitFolder: 0,
      });
      // A remote deletion diff still shows Git's side, as locally.
      const deletion = await ipc(
        IPC_CHANNELS.activityFileDiff,
        request('keep.txt'),
        remoteEvent,
      );
      expect(deletion).toEqual(await fileDiff(request('keep.txt')));
      expect(JSON.stringify(deletion)).toContain('keep\\n');
      // This computer's own windows still read it.
      const local = await fileDiff(request('vendor-nested/.git/config'));
      expect('result' in local).toBe(true);
      expect(JSON.stringify(local)).toContain('[core]');
    } finally {
      await rm(nested, { recursive: true, force: true });
      await rm(join(single, 'git-alias'), { force: true });
      await rm(join(single, 'head-link'), { force: true });
      chmodSync(join(single, 'locked'), 0o700);
      await rm(join(single, 'locked'), { recursive: true, force: true });
      await rm(join(single, '..vendor'), { recursive: true, force: true });
      await rm(join(single, 'dotted-alias'), { force: true });
      for (const folder of [
        'vendor-gitdir',
        'vendor-gitdir-linkhead',
        'vendor-gitdir-linkobj',
        'linked-vendor',
        'linked-upper',
        'plain-gitlike',
        'linked-plain',
        'fake-nested',
        '..notes',
      ])
        await rm(join(single, folder), { recursive: true, force: true });
      await rm(join(single, '.github'), { recursive: true, force: true });
      await rm(join(single, 'foo.git'), { recursive: true, force: true });
    }
  });

  // The listed-path gate reads only Git's path lists: it counts no lines and
  // reads no untracked file (review 6).
  posixIt(
    'checks a remote path against Git lists without reading files',
    async () => {
      const estimate = jest.spyOn(
        untrackedLineEstimate,
        'estimateUntrackedChanges',
      );
      const launched = jest.mocked(childProcess.execFile);
      launched.mockClear();
      try {
        const outcome = await ipc(
          IPC_CHANNELS.activityFileDiff,
          {
            projectId: SINGLE_WS,
            worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
            filePath: 'untracked.txt',
            source: 'combined',
          },
          remoteEvent,
        );
        const listings = launched.mock.calls.filter(([, args]) => {
          const list: unknown[] = Array.isArray(args) ? args : [];
          return list.includes('--numstat') && list.includes('--find-copies');
        });
        expect({
          served: 'result' in outcome,
          estimates: estimate.mock.calls.length,
          numstatListings: listings.length,
        }).toEqual({ served: true, estimates: 0, numstatListings: 0 });
      } finally {
        estimate.mockRestore();
      }
    },
  );

  // A remote read opens only the entry the check saw: a folder swapped for a
  // link to `.git` afterwards, or a file created where there was none,
  // reads nothing (CAN-8720).
  posixIt('reads only what the remote check pinned', async () => {
    const single = fixture.worktreePath(SINGLE_WS);
    const nested = join(single, 'swap-nested');
    await mkdir(join(nested, 'sub'), { recursive: true });
    git(nested, ['init', '-q']);
    await writeFile(join(nested, 'sub', 'config'), 'benign\n');
    const read = async (filePath: string): Promise<string> => {
      const pin = await remoteReadPin(single, filePath);
      if (pin === 'refused') return 'refused';
      if (filePath.endsWith('config')) {
        await rm(join(nested, 'sub'), { recursive: true });
        await symlink('.git', join(nested, 'sub'));
      } else await writeFile(join(single, filePath), 'API_KEY=late\n');
      const diff = await withWorkingTreePin(pin, () =>
        getFileDiffUncommitted(single, filePath),
      );
      return diff.newValue;
    };
    try {
      expect({
        swappedFolder: await read('swap-nested/sub/config'),
        createdLater: await read('late.txt'),
      }).toEqual({ swappedFolder: '', createdLater: '' });
      // Even a pin that names `.git/config` (a check that lost a swap race)
      // reads nothing: the reader checks again where it opens from.
      const config = await stat(join(nested, '.git', 'config'));
      const gitPin = { dev: config.dev, ino: config.ino };
      expect(
        (
          await withWorkingTreePin(gitPin, () =>
            getFileDiffUncommitted(single, 'swap-nested/sub/config'),
          )
        ).newValue,
      ).toBe('');
      // The pin stays with its own read: a local read of the same file at
      // the same time, or after the pinned read returns, is served as usual.
      await writeFile(join(single, 'late.txt'), 'local\n');
      const newValue = (diff: { newValue: string }): string => diff.newValue;
      const unread = { dev: 0, ino: 0 };
      expect(
        await Promise.all([
          withWorkingTreePin(unread, () =>
            getFileDiffUncommitted(single, 'late.txt'),
          ).then(newValue),
          getFileDiffUncommitted(single, 'late.txt').then(newValue),
        ]),
      ).toEqual(['', 'local\n']);
      expect(newValue(await getFileDiffUncommitted(single, 'late.txt'))).toBe(
        'local\n',
      );
    } finally {
      await rm(nested, { recursive: true, force: true });
      await rm(join(single, 'late.txt'), { force: true });
    }
  });

  it('keeps request validation messages', async () => {
    for (const request of [
      {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
        filePath: '../x',
      },
      {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
        filePath: '/etc/hosts',
      },
      {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
        filePath: '',
      },
      {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
        filePath: 'edit.txt',
        source: 'staged',
      },
      {
        projectId: MULTI_WS,
        worktreeId: diffGoldenWorktreeUuid(MULTI_WS),
        repoId: 'Bad',
        filePath: 'shared.txt',
        source: 'uncommitted',
      },
    ])
      expect(
        await fileDiff({ source: 'uncommitted', ...request }),
      ).toMatchSnapshot(JSON.stringify(request));
  });
});

describe('activity:turn-file-diff', () => {
  it('reads a file between two trees', async () => {
    const { startTree, endTree, startCommit } = fixture.turn;
    for (const [filePath, start, end] of [
      ['edit.txt', startTree, endTree],
      ['renamed.txt', startTree, endTree],
      ['rename-src.txt', startTree, endTree],
      ['image.bin', startTree, endTree],
      ['new-file.txt', startTree, endTree],
      ['delete-me.txt', startTree, endTree],
      ['edit.txt', endTree, startTree],
      ['edit.txt', startCommit, endTree],
      ['missing.txt', startTree, endTree],
      ['edit.txt', 'f'.repeat(40), endTree],
    ] as const)
      expect(
        await turnFileDiff({
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          filePath,
          startTree: start,
          endTree: end,
        }),
      ).toMatchSnapshot(
        `${filePath} ${start === startTree ? 'start' : start === endTree ? 'end' : start === startCommit ? 'commit' : 'absent'}..${end === endTree ? 'end' : 'start'}`,
      );
  });

  // A remote caller reads a turn diff only between two snapshots this host
  // captured for the task (its turn refs), and only a file the host's own
  // diff of them names: never another tree in the object store, whatever a
  // chat record claims (CAN-8806). This computer's own windows read any.
  posixIt(
    'reads a remote turn diff only between captured snapshots',
    async () => {
      const single = fixture.worktreePath(SINGLE_WS);
      const { startTree, endTree } = fixture.turn;
      const worktreeId = diffGoldenWorktreeUuid(SINGLE_WS);
      const request = (
        filePath: string,
        start: string = startTree,
        end: string = endTree,
      ): Record<string, string> => ({
        projectId: SINGLE_WS,
        worktreeId,
        filePath,
        startTree: start,
        endTree: end,
      });
      // A tree another branch could hold, and the tree of a stash: real
      // objects, but no snapshot this host captured.
      const gitWith = (args: string[], input: string): string =>
        childProcess
          .execFileSync('git', ['-C', single, ...args], {
            input,
            encoding: 'utf8',
          })
          .trim();
      const blob = gitWith(['hash-object', '-w', '--stdin'], 'secret\n');
      const otherTree = gitWith(['mktree'], `100644 blob ${blob}\tedit.txt\n`);
      const stashTree = git(single, [
        'rev-parse',
        `${git(single, ['stash', 'create'])}^{tree}`,
      ]);
      const remote = (args: Record<string, string>): Promise<Outcome> =>
        ipc(IPC_CHANNELS.activityTurnFileDiff, args, remoteEvent);
      const shown = (outcome: Outcome): boolean => 'result' in outcome;
      const rows = {
        changed: request('edit.txt'),
        renamedFrom: request('rename-src.txt'),
        otherBranch: request('edit.txt', startTree, otherTree),
        stash: request('edit.txt', startTree, stashTree),
        unchanged: request('keep.txt'),
      };
      const outcomes = async (): Promise<{
        remote: Record<string, boolean>;
        local: Record<string, boolean>;
      }> => {
        const remoteShown: Record<string, boolean> = {};
        const localShown: Record<string, boolean> = {};
        for (const [name, args] of Object.entries(rows)) {
          remoteShown[name] = shown(await remote(args));
          localShown[name] = shown(await turnFileDiff(args));
        }
        return { remote: remoteShown, local: localShown };
      };
      // Before capture, as with a chat record naming trees the host never
      // captured, nothing reads remotely.
      expect((await outcomes()).remote).toEqual({
        changed: false,
        renamedFrom: false,
        otherBranch: false,
        stash: false,
        unchanged: false,
      });
      await persistTurnDiffTreeRef(single, SINGLE_WS, worktreeId, startTree);
      await persistTurnDiffTreeRef(single, SINGLE_WS, worktreeId, endTree, [
        startTree,
      ]);
      let posingBranch = '';
      let replaced = '';
      try {
        const { remote: remoteShown, local: localShown } = await outcomes();
        expect(remoteShown).toEqual({
          changed: true,
          renamedFrom: true,
          otherBranch: false,
          stash: false,
          unchanged: false,
        });
        // This computer's own windows are unchanged.
        expect(Object.values(localShown).every(Boolean)).toBe(true);
        // A captured turn's file reads remotely exactly as locally.
        expect(await remote(rows.changed)).toEqual(
          await turnFileDiff(rows.changed),
        );
        expect(await remote(rows.stash)).toMatchObject({
          error: { message: 'This file is not shown remotely' },
        });
        // A replacement ref for the recorded end tree never swaps in the
        // other tree's contents: a remote read uses the recorded objects
        // (review 4).
        const recorded = await remote(rows.changed);
        replaced = `refs/replace/${endTree}`;
        git(single, ['update-ref', replaced, otherTree]);
        expect(await remote(rows.changed)).toEqual(recorded);
        git(single, ['update-ref', '-d', replaced]);
        replaced = '';
        // A branch named after a pair ref with the other tree, pointing at a
        // commit of that tree, never counts as a captured pair: only the
        // exact ref does (review 2).
        const pairRef = git(single, [
          'for-each-ref',
          '--format=%(refname)',
          `--points-at=${endTree}`,
          'refs/app/turn-diff-pairs/',
        ]);
        posingBranch = `refs/heads/${pairRef.slice(0, -endTree.length)}${otherTree}`;
        git(single, [
          'update-ref',
          posingBranch,
          git(single, ['commit-tree', otherTree, '-m', 'posing']),
        ]);
        expect(await remote(rows.otherBranch)).toMatchObject({
          error: { message: 'This file is not shown remotely' },
        });
        expect(shown(await turnFileDiff(rows.otherBranch))).toBe(true);
        // A second captured turn, after an edit made between the turns. Its
        // own pair reads, but turn 1's start with turn 2's end, both
        // captured snapshots, never pairs up (review 3).
        const withFile = (tree: string, name: Buffer, body: string): string => {
          const object = gitWith(['hash-object', '-w', '--stdin'], body);
          const entries = childProcess.execFileSync('git', [
            '-C',
            single,
            'ls-tree',
            '-z',
            tree,
          ]);
          return childProcess
            .execFileSync('git', ['-C', single, 'mktree', '-z'], {
              input: Buffer.concat([
                entries,
                Buffer.from(`100644 blob ${object}\t`),
                name,
                Buffer.from('\0'),
              ]),
              encoding: 'utf8',
            })
            .trim();
        };
        const secondStart = withFile(
          endTree,
          Buffer.from('between.txt'),
          'edited between turns\n',
        );
        const turnEnd = withFile(
          withFile(secondStart, Buffer.from('turn2.txt'), 'turn 2\n'),
          // A name that isn't valid UTF-8: Git reports it decoded with U+FFFD.
          Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74]),
          'undecodable\n',
        );
        await persistTurnDiffTreeRef(
          single,
          SINGLE_WS,
          worktreeId,
          secondStart,
        );
        await persistTurnDiffTreeRef(single, SINGLE_WS, worktreeId, turnEnd, [
          secondStart,
        ]);
        const secondTurn = {
          ownPair: shown(
            await remote(request('turn2.txt', secondStart, turnEnd)),
          ),
          crossTurn: shown(
            await remote(request('between.txt', startTree, turnEnd)),
          ),
          replacementName: shown(
            await remote(request('bad\uFFFD.txt', secondStart, turnEnd)),
          ),
        };
        expect(secondTurn).toEqual({
          ownPair: true,
          crossTurn: false,
          replacementName: false,
        });
        expect(
          shown(await turnFileDiff(request('between.txt', startTree, turnEnd))),
        ).toBe(true);
      } finally {
        if (posingBranch) git(single, ['update-ref', '-d', posingBranch]);
        if (replaced) git(single, ['update-ref', '-d', replaced]);
        await cleanupPersistedTurnDiffTreeRefs(single, SINGLE_WS, worktreeId);
      }
    },
  );

  // A pair ref only lets a remote caller read a turn: when it can't be
  // written, the turn's own tree ref still is, and capture goes on, with the
  // pair refused remotely (#11775 review 4).
  posixIt('records a turn when its pair ref cannot be written', async () => {
    const single = fixture.worktreePath(SINGLE_WS);
    const { startTree, endTree } = fixture.turn;
    const worktreeId = diffGoldenWorktreeUuid(SINGLE_WS);
    const refsAt = (prefix: string): string =>
      git(single, ['for-each-ref', '--format=%(refname)', prefix]);
    await persistTurnDiffTreeRef(single, SINGLE_WS, worktreeId, endTree, [
      startTree,
    ]);
    const pairRef = refsAt('refs/app/turn-diff-pairs/');
    await cleanupPersistedTurnDiffTreeRefs(single, SINGLE_WS, worktreeId);
    // A ref where the pair ref's folder goes blocks its write.
    const blocking = pairRef.slice(0, pairRef.lastIndexOf('/'));
    git(single, ['update-ref', blocking, endTree]);
    try {
      await expect(
        persistTurnDiffTreeRef(single, SINGLE_WS, worktreeId, endTree, [
          startTree,
        ]),
      ).resolves.toBeUndefined();
      expect({
        treeRef: refsAt('refs/app/turn-diff-trees/').endsWith(endTree),
        remote: await ipc(
          IPC_CHANNELS.activityTurnFileDiff,
          {
            projectId: SINGLE_WS,
            worktreeId,
            filePath: 'edit.txt',
            startTree,
            endTree,
          },
          remoteEvent,
        ),
      }).toMatchObject({
        treeRef: true,
        remote: { error: { message: 'This file is not shown remotely' } },
      });
    } finally {
      git(single, ['update-ref', '-d', blocking]);
      await cleanupPersistedTurnDiffTreeRefs(single, SINGLE_WS, worktreeId);
    }
  });

  it('keeps tree and path validation messages', async () => {
    const { startTree, endTree } = fixture.turn;
    for (const request of [
      { filePath: 'edit.txt', startTree: 'HEAD', endTree },
      { filePath: 'edit.txt', startTree, endTree: endTree.toUpperCase() },
      { filePath: 'edit.txt', startTree: startTree.slice(0, 39), endTree },
      { filePath: '../edit.txt', startTree, endTree },
    ])
      expect(
        await turnFileDiff({
          projectId: SINGLE_WS,
          worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          ...request,
        }),
      ).toMatchSnapshot(
        JSON.stringify({
          ...request,
          startTree: request.startTree.length,
          endTree: request.endTree === endTree ? 'end' : request.endTree.length,
        }),
      );
  });
});

it('reads a healthy worktree when a peer row cannot be decoded', async () => {
  const listPath = getWorkspaceWorktreesFilePath(SINGLE_WS);
  const original = await readFile(listPath, 'utf8');
  const { worktrees } = await readWorkspaceWorktreesUnlocked(SINGLE_WS);
  const request = {
    projectId: SINGLE_WS,
    worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
  };
  const expected = await changedFilesResult(request);
  expect(expected.uncommitted.length).toBeGreaterThan(0);
  try {
    await writeFile(
      listPath,
      JSON.stringify({ version: 2, worktrees: [...worktrees, { uuid: 99 }] }),
    );
    const partial = await readWorkspaceWorktreesUnlocked(SINGLE_WS);
    expect(partial.authority).toBe('partial');
    expect(await changedFilesResult(request)).toEqual(expected);
  } finally {
    await writeFile(listPath, original);
  }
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
    /** Diff calls, for one member repository when `repoId` is given. */
    const diffCalls = (spy: jest.SpyInstance, repoId?: string): number =>
      spy.mock.calls.filter(
        ([name, params]: unknown[]) =>
          name === 'worker.git.diff.get' &&
          (repoId === undefined ||
            (typeof params === 'object' &&
              params !== null &&
              Reflect.get(params, 'repoId') === repoId)),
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
    // The production inputs on win32, which the host platform cannot select.
    const windowsRoute = (): DaemonGitRoute =>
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
            platform: 'win32',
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
    });

    afterAll(async () => {
      lifetime.disposeAll();
      await routed?.shutdown();
      await client?.close();
      await daemon?.stop('test');
    });

    it.each([
      [SINGLE_WS, WORKTREE],
      [MANY_WS, WORKTREE],
      [UNBORN_WS, WORKTREE],
      [POSIX_WS, WORKTREE],
      [CONFLICT_WS, WORKTREE],
      [NO_ORIGIN_WS, WORKTREE],
      [NO_ORIGIN_WS, GONE_BASE_WORKTREE],
      [MULTI_WS, WORKTREE],
    ])(
      'answers %s/%s as in process, from the daemon',
      async (projectId, worktreeName) => {
        const request = {
          projectId,
          worktreeId: diffGoldenWorktreeUuid(projectId, worktreeName),
        };
        const expected = await inProcess(request);
        expect(expected).toHaveProperty('result');
        const asked = jest.spyOn(connected(), 'query');
        record.mockClear();
        try {
          expect(await changedFiles(request, event)).toEqual(expected);
          const diffs = diffCalls(asked);
          expect(diffs).toBeGreaterThan(0);
          expect(record.mock.calls).toEqual(
            Array.from({ length: diffs }, () => ['served']),
          );
        } finally {
          asked.mockRestore();
        }
        expect(noteFallback).not.toHaveBeenCalled();
      },
    );

    it('cancels, with no daemon call, when the document navigates before the request reaches the route', async () => {
      // A document of its own, so retiring it leaves the shared event alone.
      const sender = new FakeSender(1);
      const asked = jest.spyOn(connected(), 'query');
      try {
        const pending = changedFiles(
          {
            projectId: SINGLE_WS,
            worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          },
          { sender },
        );
        // The handler is still in its own discovery awaits.
        sender.emit('did-navigate');
        const outcome = await pending;
        expect(diffCalls(asked)).toBe(0);
        expect('error' in outcome && String(outcome.error.message)).toContain(
          'The request was cancelled.',
        );
      } finally {
        asked.mockRestore();
      }
    });

    it('cancels a multi-repo list, with no daemon call, when the document navigates before the request reaches the route', async () => {
      const sender = new FakeSender(1);
      const asked = jest.spyOn(connected(), 'query');
      try {
        const pending = changedFiles(
          { projectId: MULTI_WS, worktreeId: diffGoldenWorktreeUuid(MULTI_WS) },
          { sender },
        );
        sender.emit('did-navigate');
        const outcome = await pending;
        expect(diffCalls(asked)).toBe(0);
        expect('error' in outcome && String(outcome.error.message)).toContain(
          'The request was cancelled.',
        );
      } finally {
        asked.mockRestore();
      }
    });

    it('keeps a registered code-review chat on an eligible checkout in process', async () => {
      const scope = `${SINGLE_WS}--review`;
      await registerCodeReviewTarget(scope, {
        projectId: SINGLE_WS,
        worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
      });
      const request = {
        projectId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: scope,
      };
      const expected = await inProcess(request);
      // The borrowed checkout's own lists, not an empty answer.
      expect(
        'result' in expected &&
          isChangedFilesResponse(expected.result) &&
          expected.result.uncommitted.length > 0,
      ).toBe(true);
      const asked = jest.spyOn(connected(), 'query');
      try {
        expect(await changedFiles(request, event)).toEqual(expected);
        expect(diffCalls(asked)).toBe(0);
      } finally {
        asked.mockRestore();
      }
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
      const unchanged = (): Promise<() => Promise<void>> =>
        Promise.resolve(() => Promise.resolve());
      // The optional fourth entry: the one member that must stay in process.
      const cases: ReadonlyArray<
        readonly [string, unknown, () => Promise<() => Promise<void>>, string?]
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
        [
          'a cowork workspace',
          single,
          () => {
            registerWorkspaceTypes(new Map([...types, [SINGLE_WS, 'cowork']]));
            return Promise.resolve(() => {
              registerWorkspaceTypes(types);
              return Promise.resolve();
            });
          },
        ],
        [
          'the standalone chat',
          { projectId: STANDALONE_CHAT_PROJECT_ID, worktreeId: SINGLE_WS },
          unchanged,
        ],
        [
          'an app-managed scope',
          { projectId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId: WORKTREE },
          unchanged,
        ],
      ];
      const asked = jest.spyOn(connected(), 'query');
      try {
        for (const [label, request, setup, member] of cases) {
          const restore = await setup();
          try {
            asked.mockClear();
            const expected = await inProcess(request);
            expect([label, await changedFiles(request, event)]).toEqual([
              label,
              expected,
            ]);
            expect([label, diffCalls(asked, member)]).toEqual([label, 0]);
          } finally {
            await restore();
          }
        }
        // Windows keeps the in-process read until CAN-4732.
        asked.mockClear();
        const windows = registerActivityGoldenHandlers(windowsRoute());
        try {
          expect(await changedFiles(single, event)).toEqual(
            await inProcess(single),
          );
          expect(diffCalls(asked)).toBe(0);
        } finally {
          await windows.shutdown();
        }
      } finally {
        asked.mockRestore();
      }
    });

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
      queried: number;
      recorded: unknown[][];
    }> => {
      const query = jest.fn(() =>
        Promise.reject(
          new CanopyOperationError({
            kind: 'invalid_argument',
            message: 'Refused.',
            retry: { kind: 'never' },
          }),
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
        const outcome = await changedFiles(
          {
            projectId: SINGLE_WS,
            worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
          },
          event,
        );
        return {
          outcome,
          queried: query.mock.calls.length,
          recorded: Array.from(record.mock.calls, (call: unknown[]) => [
            ...call,
          ]),
        };
      } finally {
        await attached.shutdown();
      }
    };

    // After the daemon was tried, a navigation during main's own read stops
    // its Git processes, not just the reply, for every fallback trigger.
    it.each([
      [
        'too_large',
        new CanopyOperationError({
          kind: 'resource_exhausted',
          message: 'The comparison is too large for one result.',
          retry: { kind: 'after_refresh', resource: 'repository' },
        }),
      ],
      [
        'object_missing',
        new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'worker.git.diff.objectMissing',
          message: 'A read needs an object this repository does not have.',
          retry: { kind: 'never' },
        }),
      ],
      ['host_unavailable', null],
    ])(
      'stops the in-process Git reads after a %s fallback when the document navigates',
      async (reason, refusal) => {
        const sender = new FakeSender(1);
        const reads: Promise<string>[] = [];
        const signals: AbortSignal[] = [];
        const original = desktopWorkerGitDiffHost.reads.bind(
          desktopWorkerGitDiffHost,
        );
        const spy = jest
          .spyOn(desktopWorkerGitDiffHost, 'reads')
          .mockImplementation((repoPath, context) => {
            signals.push(context.signal);
            const reader = original(repoPath, context);
            return {
              ...reader,
              read: (read): Promise<string> => {
                // The document leaves while main's Git is being launched.
                sender.emit('did-navigate');
                const running = reader.read(read);
                reads.push(running);
                return running;
              },
            };
          });
        const attached = registerActivityGoldenHandlers(
          createDesktopDaemonGitRoute({
            ...host,
            ...(refusal === null
              ? {
                  hostContext: (): Promise<{ authorityId: string }> =>
                    Promise.reject(new Error('No background service.')),
                }
              : {
                  connections: (): {
                    get: () => Promise<{ client: DaemonGitQueryClient }>;
                  } => ({
                    get: (): Promise<{ client: DaemonGitQueryClient }> =>
                      Promise.resolve({
                        client: {
                          signal: new AbortController().signal,
                          query: () => Promise.reject(refusal),
                        },
                      }),
                  }),
                }),
          }),
        );
        record.mockClear();
        try {
          const outcome = await changedFiles(
            {
              projectId: SINGLE_WS,
              worktreeId: diffGoldenWorktreeUuid(SINGLE_WS),
            },
            { sender },
          );
          expect('error' in outcome && String(outcome.error.message)).toContain(
            'The request was cancelled.',
          );
          const settled = await Promise.allSettled(reads);
          // Telemetry is recorded after the current task.
          await new Promise((resolve) => setImmediate(resolve));
          expect(record.mock.calls).toContainEqual([reason]);
          expect(settled.length).toBeGreaterThan(0);
          expect(settled.map(({ status }) => status)).toEqual(
            settled.map(() => 'rejected'),
          );
          expect(signals.every(({ aborted }) => aborted)).toBe(true);
        } finally {
          spy.mockRestore();
          await attached.shutdown();
        }
      },
    );

    it("keeps this build's daemon refusing the revision typed", async () => {
      const { outcome, queried, recorded } = await fromRefusingDaemon(
        getDesktopInstrumentationConfig().appVersion ?? '',
      );
      expect(outcome).toHaveProperty('error');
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
      const { outcome, queried, recorded } =
        await fromRefusingDaemon(rootVersion);
      expect(outcome).toEqual(expected);
      expect(queried).toBeGreaterThan(0);
      expect(recorded).toContainEqual(['version_skew']);
    });
  },
);
