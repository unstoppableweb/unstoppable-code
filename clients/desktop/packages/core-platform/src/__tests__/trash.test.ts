import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  PlatformExecutionOutcome,
  PlatformExecutionOutput,
  PlatformExecutionProcessServices,
  PlatformExecutionRequest,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { createExecutionProcessServices } from '../supervision/execution-process';
import { createNativeTrashServices } from '../trash';
import { darwinTrashAttempt } from '../trash/darwin';
import { runTrashHelper } from '../trash/helper';
import { linuxTrashBackend, parseLinuxTrashReport } from '../trash/linux';
import {
  createTrashServices,
  type TrashAttempt,
  type TrashAttempter,
  type TrashIdentity,
} from '../trash/trash';
import { windowsTrashBackend } from '../trash/windows';
import type { PlatformTrashServices } from '@canopy/core-runtime';
import type { TrashHelperReport } from '../trash/helper';

const posixIt = process.platform === 'win32' ? it.skip : it;
const ENTRY = '/work/tree/file.txt';
const SAME: TrashIdentity = { dev: 1n, ino: 2n };
const OTHER: TrashIdentity = { dev: 1n, ino: 3n };
const DENIED = new Error('EACCES /work');

const settle = <T>(value: T | Error): Promise<T> =>
  value instanceof Error ? Promise.reject(value) : Promise.resolve(value);

function trash(
  attempt: TrashAttempt | Error,
  before: TrashIdentity | null | Error = SAME,
  after: TrashIdentity | null | Error = null,
  os: PlatformOperatingSystem = 'linux',
): {
  trashItem: PlatformTrashServices['trashItem'];
  moves: jest.Mock<Promise<TrashAttempt>, [string]>;
  open: jest.Mock<TrashAttempter | string, []>;
  inspect: jest.Mock<Promise<TrashIdentity | null>, [string]>;
} {
  const moves = jest.fn<Promise<TrashAttempt>, [string]>(() => settle(attempt));
  const open = jest.fn<TrashAttempter | string, []>(() => moves);
  const inspect = jest
    .fn<Promise<TrashIdentity | null>, [string]>()
    .mockImplementationOnce(() => settle(before))
    .mockImplementationOnce(() => settle(after));
  const services = createTrashServices(os, open, inspect);
  return {
    trashItem: (entry) => services.trashItem(entry),
    moves,
    open,
    inspect,
  };
}

describe('moving an entry to the trash', () => {
  const moved: TrashAttempt = { kind: 'moved' };
  const refused = (code: 'failed' | 'unavailable'): TrashAttempt => ({
    kind: 'refused',
    code,
    reason: 'No.',
  });
  const unfinished: TrashAttempt = { kind: 'unfinished', reason: 'Ended.' };

  it.each([null, OTHER])(
    'succeeds when the move is reported and the entry left (%#)',
    async (after) => {
      const { trashItem, moves } = trash(moved, SAME, after);
      await expect(trashItem(ENTRY)).resolves.toBeUndefined();
      expect(moves.mock.calls).toEqual([[ENTRY]]);
    },
  );

  it.each<[TrashAttempt | Error, TrashIdentity | null | Error, string, string]>(
    [
      [moved, SAME, 'failed', 'but the entry is still in place.'],
      [refused('failed'), SAME, 'failed', 'No.'],
      [refused('unavailable'), SAME, 'unavailable', 'No.'],
      [unfinished, SAME, 'failed', 'Ended. The entry is still in place.'],
      [DENIED, SAME, 'failed', 'a report. The entry is still in place.'],
      ...[refused('failed'), unfinished].flatMap((attempt) =>
        [null, OTHER, DENIED].map(
          (after): [TrashAttempt, typeof after, string, string] => [
            attempt,
            after,
            'unconfirmed',
            'The entry is no longer at its path.',
          ],
        ),
      ),
    ],
  )(
    'never claims a move it cannot confirm (%#)',
    async (...[attempt, after, code, message]) => {
      const error: unknown = await trash(attempt, SAME, after)
        .trashItem(ENTRY)
        .catch((caught: unknown) => caught);
      const text: unknown = expect.stringContaining(message);
      expect(error).toMatchObject({
        name: 'PlatformTrashError',
        code,
        message: text,
      });
      expect(String(error)).not.toContain('/work');
    },
  );

  it.each<[PlatformOperatingSystem, string]>([
    ['linux', 'relative/file'],
    ['linux', ''],
    ['linux', '/work/a\0b'],
    ['linux', '/work/../file'],
    ['linux', '/work//file'],
    ['linux', '/work/link/'],
    ['darwin', '/work/\ud800'],
    ['win32', 'C:/work/file'],
    ['win32', 'C:\\work\\..\\file'],
    ['win32', 'C:\\work\\'],
    ['win32', '\\work\\file'],
    ['win32', '\\\\?\\C:\\work\\file'],
    ['win32', '\\\\.\\C:\\work\\file'],
  ])('on %s touches nothing for the path %j', async (os, entry) => {
    const { trashItem, open, inspect } = trash(moved, SAME, null, os);
    await expect(trashItem(entry)).rejects.toMatchObject({
      code: 'failed',
      message: 'Trash needs a normalized absolute path.',
    });
    expect([open.mock.calls, inspect.mock.calls]).toEqual([[], []]);
  });

  it.each<[PlatformOperatingSystem, string]>([
    ['darwin', '/Users/a/b c/\ud83d\ude00\\'],
    ['linux', '/work/a\\/b\\..'],
    ['win32', 'C:\\work\\file.txt'],
    ['win32', '\\\\server\\share\\file.txt'],
  ])('on %s accepts the path %j as it is', async (os, entry) => {
    const { trashItem, moves } = trash(moved, SAME, null, os);
    await trashItem(entry);
    expect(moves.mock.calls).toEqual([[entry]]);
  });

  it('moves nothing without a backend or a readable entry', async () => {
    for (const before of [null, DENIED]) {
      const unreadable = trash(moved, before);
      await expect(unreadable.trashItem(ENTRY)).rejects.toMatchObject({
        code: 'failed',
        message: "The entry couldn't be read; nothing was moved.",
      });
      expect(unreadable.moves).not.toHaveBeenCalled();
    }
    const missing = trash(moved);
    missing.open.mockReturnValueOnce('No trash here.');
    await expect(missing.trashItem(ENTRY)).rejects.toMatchObject({
      code: 'unavailable',
      message: 'No trash here.',
    });
    missing.open.mockImplementationOnce(() => {
      throw DENIED;
    });
    await expect(missing.trashItem(ENTRY)).rejects.toMatchObject({
      code: 'unavailable',
      message: "The trash backend couldn't start; nothing was moved.",
    });
    expect(missing.inspect).not.toHaveBeenCalled();
  });

  posixIt('treats a link as the link, not as its target', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'trash-link-'));
    const [target, link] = [path.join(root, 'target'), path.join(root, 'link')];
    const moving = (entry: string): PlatformTrashServices =>
      createTrashServices(
        'linux',
        () => async (): Promise<{ readonly kind: 'moved' }> => {
          await rename(entry, path.join(root, 'elsewhere'));
          return moved;
        },
      );
    try {
      await writeFile(target, 'kept');
      await symlink(target, link);
      await expect(moving(target).trashItem(link)).rejects.toMatchObject({
        code: 'failed',
      });
      await expect(moving(link).trashItem(link)).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function helper(
  stdout: string[],
  outcome: Partial<PlatformExecutionOutcome> = {},
): PlatformExecutionProcessServices & { requests: PlatformExecutionRequest[] } {
  const requests: PlatformExecutionRequest[] = [];
  const output = (chunks: string[]): PlatformExecutionOutput => ({
    read: () => {
      const chunk = chunks.shift();
      return Promise.resolve(chunk === undefined ? null : Buffer.from(chunk));
    },
    acknowledge: () => undefined,
    discard: () => undefined,
  });
  return {
    requests,
    start: (request) => {
      requests.push(request);
      return Promise.resolve({
        pid: 1,
        stdin: null,
        stdout: output([...stdout]),
        stderr: output([]),
        outcome: Promise.resolve({
          kind: 'exited',
          code: 0,
          signal: null,
          output: 'complete',
          ...outcome,
        }),
        terminate: () => Promise.resolve(),
      });
    },
    shutdown: () => Promise.resolve(),
  };
}

const ENDINGS: Partial<PlatformExecutionOutcome>[] = [
  { kind: 'crashed', code: null, signal: 'SIGSEGV' },
  { kind: 'lost' },
  { output: 'discarded' },
];

posixIt(
  'reads a trash helper to its end, and stops one that hangs or floods',
  async () => {
    const processes = createExecutionProcessServices({
      os: process.platform === 'darwin' ? 'darwin' : 'linux',
    });
    const shell = (
      script: string,
      timeoutMs: number,
      executable = '/bin/sh',
    ): Promise<TrashHelperReport> =>
      runTrashHelper(
        processes,
        {
          executable,
          args: ['-c', script],
          environment: { PATH: '/usr/bin:/bin' },
        },
        { timeoutMs, outputBytes: 64 },
      );
    const started = Date.now();
    try {
      await expect(
        shell('printf ok; pwd >&2; exit 4', 10_000),
      ).resolves.toEqual({
        kind: 'exited',
        code: 4,
        stdout: 'ok',
        stderr: '/\n',
      });
      for (const run of [
        shell('sleep 30', 100),
        shell('while :; do echo flood; done', 30_000),
        shell('', 10_000, '/missing/helper'),
      ])
        await expect(run).resolves.toEqual({ kind: 'unfinished' });
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      await processes.shutdown();
    }
  },
);

describe('macOS', () => {
  const entry = '/Users/a/it\'s "quoted" é -x.txt';

  it('passes the entry to a fixed script as data', async () => {
    const processes = helper(['moved %2FUsers%2Fa', '%2F.Trash%2Fx\n']);
    await expect(darwinTrashAttempt(processes, entry)).resolves.toEqual({
      kind: 'moved',
      location: '/Users/a/.Trash/x',
    });
    expect(processes.requests).toEqual([
      expect.objectContaining({
        executable: '/usr/bin/osascript',
        environment: { LC_ALL: 'C' },
        args: [
          '-l',
          'JavaScript',
          '-e',
          expect.not.stringContaining('quoted'),
          encodeURIComponent(entry),
        ],
      }),
    ]);
  });

  const failed = { kind: 'refused', code: 'failed' };
  const unfinished = { kind: 'unfinished' };
  it.each<[string, object]>([
    ['refused 3328 NSCocoaErrorDomain\n', { ...failed, code: 'unavailable' }],
    ['refused 4 NSCocoaErrorDomain\n', failed],
    ['refused 3328 NSPOSIXErrorDomain\n', failed],
    ['moved \n', { kind: 'moved' }],
    ['moved relative\n', unfinished],
    ['moved %E0%A4%A\n', unfinished],
    ['moved /a\nmoved /b\n', unfinished],
    ['', unfinished],
  ])('reads %j', async (stdout, expected) => {
    await expect(
      darwinTrashAttempt(helper([stdout]), entry),
    ).resolves.toMatchObject(expected);
  });

  it.each([{ code: 1 }, ...ENDINGS])(
    'believes no report from a helper that ended with %j',
    async (outcome) => {
      await expect(
        darwinTrashAttempt(helper(['moved %2Fx\n'], outcome), entry),
      ).resolves.toMatchObject(unfinished);
    },
  );
});

describe('Linux', () => {
  it('runs the gio it finds with nothing but the trash location variables', async () => {
    const present = new Set<string>();
    const processes = helper([]);
    let host: Record<string, string> = {
      HOME: '/home/a',
      XDG_DATA_HOME: '/home/a/.data',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
      PATH: '/opt/evil',
      LD_PRELOAD: '/tmp/x.so',
    };
    const backend = linuxTrashBackend({
      exists: (file) => present.has(file),
      processes: () => processes,
      environment: () => host,
    });
    expect(backend()).toBe('Trash needs gio, which is missing.');
    present.add('/bin/gio');
    const attempt = backend();
    if (typeof attempt === 'string') throw new Error(attempt);
    await expect(attempt('/home/a/f')).resolves.toEqual({ kind: 'moved' });
    host = { HOME: '', XDG_DATA_HOME: 'a\0b' };
    await attempt('/home/a/f');
    const fixed = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIO_USE_VFS: 'local' };
    const command = { executable: '/bin/gio', args: ['trash', '/home/a/f'] };
    expect(processes.requests).toMatchObject([command, command]);
    expect(processes.requests.map((request) => request.environment)).toEqual([
      { ...fixed, HOME: '/home/a', XDG_DATA_HOME: '/home/a/.data' },
      fixed,
    ]);
  });

  it.each([
    ['Unable to find or create trash directory for /mnt/x', 'unavailable'],
    ['Trashing on system internal mounts is not supported', 'unavailable'],
    ['Unable to trash /f across filesystem boundaries', 'unavailable'],
    ['Unable to trash file /not supported/f: Permission denied', 'failed'],
    ['', 'failed'],
  ])('reads the refusal %j as %s', (stderr, code) => {
    expect(
      parseLinuxTrashReport(1, `gio: ${stderr}\n`, '/not supported/f'),
    ).toMatchObject({ kind: 'refused', code });
  });

  it.each([{ code: null }, ...ENDINGS])(
    'claims no move from a gio that ended with %j',
    async (outcome) => {
      const attempt = linuxTrashBackend({
        exists: () => true,
        processes: () => helper([], outcome),
        environment: () => ({}),
      })();
      if (typeof attempt === 'string') throw new Error(attempt);
      await expect(attempt('/f')).resolves.toMatchObject({
        kind: 'unfinished',
      });
    },
  );
});

describe('Windows', () => {
  it.each<[unknown, object]>([
    ['recycled', { kind: 'moved' }],
    ['refused', { kind: 'refused', code: 'unavailable' }],
    ['failed', { kind: 'refused', code: 'failed' }],
    ['deleted', { kind: 'unfinished' }],
    [undefined, { kind: 'unfinished' }],
  ])('reads %j', async (...[result, expected]) => {
    const recycle = jest.fn<Promise<unknown>, [string]>(() =>
      Promise.resolve(result),
    );
    const attempt = windowsTrashBackend(() => recycle)();
    if (typeof attempt === 'string') throw new Error(attempt);
    await expect(attempt('C:\\a')).resolves.toMatchObject(expected);
    expect(recycle).toHaveBeenCalledWith('C:\\a');
  });

  it('stays unavailable without its addon', async () => {
    const load = jest.fn((): never => {
      throw new Error('no addon');
    });
    const backend = windowsTrashBackend(load);
    const message = 'Recycle Bin support is not staged on this host.';
    expect([backend(), backend()]).toEqual([message, message]);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(
      createNativeTrashServices('win32').trashItem('C:\\work\\file.txt'),
    ).rejects.toMatchObject({ code: 'unavailable', message });
  });
});
