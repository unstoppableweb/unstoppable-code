import { toAppError } from '@canopy/protocol/app-errors';
import { chmodSync, constants as fsConstants, readFileSync } from 'node:fs';
import * as childProcess from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { getEventListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

// CAN-8378: a passthrough, so the cancel rows can see and stub Git's helper
// listing. The promisify hook is kept, so promisified callers are unchanged.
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

import { registerActivityGoldenHandlers } from './helpers/activity-golden-registration';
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
  cloneRepoWithLiveProgress,
  cloneRepoWithProgress,
  gitChangeSetReads,
  materializeGitCommitRaw,
} from '../lib/git';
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
  /** Starts a read blocked by the hook, then runs `body` once the hook is up. */
  async function whileHookRuns(
    body: (run: {
      controller: AbortController;
      reading: Promise<string>;
      hookPid: number;
    }) => Promise<void>,
    hook: Hook = {},
  ): Promise<void> {
    const scratch = await mkdtemp(join(tmpdir(), 'git-cancel-hook-'));
    const pidFile = join(scratch, 'hook.pid');
    const repo = await checkout({ ...hook, pidFile });
    const controller = new AbortController();
    const reading = gitChangeSetReads(repo, controller.signal).read(nameStatus);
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
