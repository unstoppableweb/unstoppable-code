import type * as Runtime from '@canopy/core-runtime';
import { createSupervisionServices } from '../supervision';
import { createBootRelation } from '../supervision/boot-relation';
import { createProcessIdentifier } from '../supervision/identify';
import { createProcessInspector } from '../supervision/inspect';
import {
  NODE_SUPERVISION,
  type SupervisionOperations,
} from '../supervision/shared';

type Os = Runtime.PlatformOperatingSystem;
const PID = 4242;
const BOOT_PATH = '/proc/sys/kernel/random/boot_id';
const STAT_PATH = `/proc/${PID}/stat`;
const BOOT = '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0\n';
const OTHER_BOOT = '11111111-1111-1111-1111-111111111111\n';
const fail = (code: string | number): Error =>
  Object.assign(new Error(String(code)), { code });
const stat = (
  comm = 'node',
  state = 'S',
  start = '987654',
  pid = PID,
): string => `${pid} (${comm}) ${state} ${'1 '.repeat(18)}${start} 7\n`;
const PS = `${PID} Ss   Thu Oct  8 06:23:26 2026   \n`;
const TICKS = '134359142061234560';
const receipt = (ticks = TICKS, pid = PID): string =>
  `canopy-process-v1 ${pid} ${ticks}\n`;
const A = { state: 'absent' };
const anyReason: unknown = expect.any(String);
const U = { state: 'unverifiable', reason: anyReason };
const R = (startIdentity: string): Runtime.PlatformProcessInspection => ({
  state: 'running',
  startIdentity,
});
const LINUX_ID = `linux:v1:${PID}:${BOOT.trim().toLowerCase()}:987654`;
const WIN_ID = `win32:v1:${PID}:20261008062326123456`;

const settle = (value: string | Error): Promise<string> =>
  typeof value === 'string' ? Promise.resolve(value) : Promise.reject(value);

function inspector(
  os: Os,
  value: string | Error = os === 'linux' ? stat() : '',
  presence: (string | null)[] = [null],
  overrides: Partial<SupervisionOperations> = {},
): Runtime.PlatformSupervisionServices['inspectProcess'] {
  const answers = [...presence];
  return createProcessInspector(os, {
    kill: (): void => {
      const code = answers.length > 1 ? answers.shift() : answers[0];
      if (code) throw fail(code);
    },
    readText: (file) =>
      settle(
        file === BOOT_PATH ? BOOT : file === STAT_PATH ? value : fail('ENOENT'),
      ),
    run: () => settle(value),
    windowsProcess: () => settle(value),
    systemRoot: () => 'C:\\Windows',
    selfPid: PID,
    ...overrides,
  });
}

const GONE = [null, 'ESRCH'];
const absentReceipt = 'canopy-process-v1 absent\n';
it.each<[Os, string, string | Error, object, (string | null)[]?]>([
  ['linux', 'a name with brackets', stat(') (x'), R(LINUX_ID)],
  ['linux', 'a zombie', stat('node', 'Z'), A],
  ['linux', 'a dead process', stat('node', 'x'), A],
  ['linux', 'an unknown state', stat('node', 'Q'), U],
  ['linux', 'a hidden stat file', fail('ENOENT'), U, ['EPERM']],
  ['linux', 'a denied stat file', fail('EACCES'), U],
  ['linux', 'a stat file that went', fail('ENOENT'), A, GONE],
  ['linux', 'nonsense, then gone', 'junk', A, GONE],
  ['linux', 'another PID', stat('node', 'S', '9', 7), U],
  ['linux', 'a fractional start', stat('node', 'S', '1.5e3'), U],
  ['linux', 'a truncated row', `${PID} (node) S 1 2\n`, U],
  ['darwin', 'a running row', PS, R(`darwin:v1:${PID}:1791440606`)],
  ['darwin', 'a zombie', PS.replace('Ss', 'Z+'), A],
  ['darwin', 'a wrong weekday', PS.replace('Thu', 'Fri'), U],
  ['darwin', 'an impossible hour', PS.replace('06:23', '24:23'), U],
  ['darwin', 'a localized date', `${PID} S jeu.  8 oct. 06:23:26 2026`, U],
  ['darwin', 'another PID', PS.replace(`${PID}`, '7'), U],
  ['darwin', 'two rows', PS + PS, U],
  ['darwin', 'a failed query while alive', fail(1), U],
  ['darwin', 'a failed query, then gone', fail(1), A, GONE],
  ['darwin', 'nothing while alive', '', U],
  ['win32', 'a receipt', receipt(), R(WIN_ID)],
  ['win32', 'another PID', receipt(TICKS, 7), U],
  ['win32', 'a default time', receipt('9'), U],
  ['win32', 'an overflowing time', receipt('2650467744000000000'), U],
  ['win32', 'an unreadable time', receipt('wat'), U],
  ['win32', 'nothing', '', U],
  ['win32', 'an old receipt format', 'null', U, GONE],
  ['win32', 'two receipts', receipt() + receipt(), U],
  ['win32', 'an absent receipt while alive', absentReceipt, U],
  ['win32', 'an absent receipt it may not check', absentReceipt, U, ['EPERM']],
  ['win32', 'an absent receipt, then gone', absentReceipt, A, GONE],
  ['win32', 'a failed query, then gone', fail('EACCES'), U, GONE],
])('on %s judges %s', async (...[os, , value, expected, presence]) => {
  const inspect = inspector(os, value, presence);
  await expect(inspect({ pid: PID })).resolves.toEqual(expected);
});

describe.each(['linux', 'darwin', 'win32'] as const)('on %s', (os) => {
  it('refuses impossible PIDs, and asks nothing about a PID nobody has', async () => {
    const readText = jest.fn(() => settle(''));
    const query = { readText, run: readText, windowsProcess: readText };
    const gone = inspector(os, '', ['ESRCH'], query);
    const invalid = [0, 1, -5, 2.5, Number.NaN, Infinity];
    if (os === 'win32') invalid.push(2147483648, 4294967296);
    for (const pid of invalid)
      await expect(gone({ pid })).rejects.toThrow('PID');
    await expect(gone({ pid: PID })).resolves.toEqual(A);
    expect(readText).not.toHaveBeenCalled();
    await expect(inspector(os, '', ['EINVAL'])({ pid: PID })).resolves.toEqual(
      U,
    );
  });

  it('stops when cancelled before or during the query', async () => {
    const kill = jest.fn();
    await expect(
      inspector(os, '', [], { kill })({
        pid: PID,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
    expect(kill).not.toHaveBeenCalled();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const query = (): Promise<string> => {
      controller.abort(reason);
      return settle(stat());
    };
    const late = inspector(os, '', [null], {
      readText: query,
      run: query,
      windowsProcess: query,
    });
    await expect(late({ pid: PID, signal: controller.signal })).rejects.toBe(
      reason,
    );
  });
});

it('asks ps in a fixed language and time zone', async () => {
  const run = jest.fn<Promise<string>, unknown[]>(() => settle(PS));
  await inspector('darwin', PS, [null], { run })({ pid: PID });
  expect(run.mock.calls).toEqual([
    [
      '/bin/ps',
      ['-o', 'pid=,stat=,lstart=', '-p', `${PID}`],
      undefined,
      { LC_ALL: 'C', TZ: 'UTC0' },
    ],
  ]);
});

it('tells a reused Windows PID apart, up to the largest PID', async () => {
  const answers = [receipt('0'), receipt(), receipt('134359142061234570')];
  const inspect = inspector('win32', '', [null], {
    windowsProcess: () => settle(answers.shift() ?? receipt(TICKS, 2147483647)),
  });
  await expect(inspect({ pid: PID })).resolves.toEqual(U);
  await expect(inspect({ pid: PID })).resolves.toEqual(R(WIN_ID));
  await expect(inspect({ pid: PID })).resolves.toEqual(
    R(WIN_ID.replace(/6$/, '7')),
  );
  await expect(inspect({ pid: 2147483647 })).resolves.toEqual(
    R(WIN_ID.replace(`${PID}`, '2147483647')),
  );
});

describe('Linux reads that hang or fail', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    [BOOT_PATH, 'abort'],
    [BOOT_PATH, 'deadline'],
    [STAT_PATH, 'abort'],
    [STAT_PATH, 'deadline'],
  ])('%s ends on %s, and its late answer is ignored', async (path, stop) => {
    const controller = new AbortController();
    const reason = new Error('inspection cancelled');
    let finish: ((text: string) => void) | undefined;
    const inspect = inspector('linux', '', [null], {
      readText: (file) =>
        file === path && !finish
          ? new Promise((resolve) => (finish = resolve))
          : settle(file === BOOT_PATH ? BOOT : stat()),
    });
    const settled = jest.fn();
    void inspect({ pid: PID, signal: controller.signal }).then(
      settled,
      settled,
    );
    await jest.advanceTimersByTimeAsync(3999);
    expect(settled).not.toHaveBeenCalled();
    if (stop === 'abort') controller.abort(reason);
    await jest.advanceTimersByTimeAsync(1);
    expect(settled.mock.calls).toEqual([[stop === 'abort' ? reason : U]]);
    expect(jest.getTimerCount()).toBe(0);
    finish?.(path === BOOT_PATH ? OTHER_BOOT : stat('late', 'S', '1'));
    await expect(inspect({ pid: PID })).resolves.toEqual(R(LINUX_ID));
  });

  it('remembers a valid boot ID, never a failed or malformed one', async () => {
    const boots = [fail('EIO'), 'junk', BOOT, OTHER_BOOT];
    const inspect = inspector('linux', '', [null], {
      readText: (file) =>
        settle(file === BOOT_PATH ? (boots.shift() ?? '') : stat()),
    });
    for (const expected of [U, U, R(LINUX_ID), R(LINUX_ID)])
      await expect(inspect({ pid: PID })).resolves.toEqual(expected);
  });
});

describe('whether a process started before this boot', () => {
  const now = 1800000000000;
  const boot = now / 1000 - 3600;
  const relate = (
    os: Os,
    startIdentity: string,
    overrides: Partial<SupervisionOperations> = {},
    signal?: AbortSignal,
  ): Promise<string> =>
    createBootRelation(os, {
      ...NODE_SUPERVISION,
      now: () => now,
      uptimeSeconds: () => 3600,
      readText: () => settle(BOOT),
      ...overrides,
    })({ startIdentity, signal });

  it.each<[number | string, string]>([
    [boot - 61, 'before_boot'],
    [boot - 60, 'unknown'],
    [boot - 1, 'unknown'],
    [boot, 'this_boot'],
    [now / 1000, 'this_boot'],
    [now / 1000 + 1, 'unknown'],
    [0, 'unknown'],
    ['1.5', 'unknown'],
  ])('macOS judges the start time %s as %s', async (epoch, expected) => {
    expect(await relate('darwin', `darwin:v1:${PID}:${epoch}`)).toBe(expected);
    expect(await relate('darwin', `darwin:v2:${PID}:${epoch}`)).toBe('unknown');
    expect(await relate('darwin', `darwin:v1:0:${epoch}`)).toBe('unknown');
  });

  it.each<Partial<SupervisionOperations>>([
    { now: undefined },
    { uptimeSeconds: undefined },
    { now: (): number => NaN },
    { now: (): number => Infinity },
    { now: (): number => 0 },
    { uptimeSeconds: (): number => -1 },
    { uptimeSeconds: (): number => Infinity },
  ])('macOS decides nothing from an implausible clock (%#)', async (clock) => {
    expect(await relate('darwin', `darwin:v1:${PID}:${boot - 61}`, clock)).toBe(
      'unknown',
    );
  });

  it.each<[Os, string, string | Error, string]>([
    ['linux', LINUX_ID, BOOT, 'this_boot'],
    ['linux', LINUX_ID, OTHER_BOOT, 'before_boot'],
    ['linux', LINUX_ID, 'bad', 'unknown'],
    ['linux', LINUX_ID, BOOT + BOOT, 'unknown'],
    ['linux', LINUX_ID, fail('EACCES'), 'unknown'],
    ['linux', 'linux:v1:1:invalid:9', BOOT, 'unknown'],
    ['linux', LINUX_ID.replace(`${PID}`, '1'), OTHER_BOOT, 'unknown'],
    ['win32', LINUX_ID, BOOT, 'unknown'],
  ])('%s compares %s with boot %p: %s', async (os, id, raw, expected) => {
    expect(await relate(os, id, { readText: () => settle(raw) })).toBe(
      expected,
    );
  });

  it.each(['linux', 'darwin'] as const)(
    '%s stops when cancelled, whatever it read',
    async (os) => {
      const id = os === 'linux' ? LINUX_ID : `darwin:v1:${PID}:${boot}`;
      await expect(relate(os, id, {}, AbortSignal.abort())).rejects.toThrow();
      const controller = new AbortController();
      const reason = new Error('cancelled');
      const cancel = <T>(value: T): T => {
        controller.abort(reason);
        return value;
      };
      await expect(
        relate(
          os,
          id,
          { readText: () => settle(cancel(BOOT)), now: () => cancel(NaN) },
          controller.signal,
        ),
      ).rejects.toBe(reason);
    },
  );
});

it.each<[Os, boolean, object]>([
  ['linux', true, A],
  ['darwin', true, A],
  ['linux', false, U],
  ['darwin', false, U],
])(
  'on %s identifying a process whose file is unreadable (exits meanwhile: %s)',
  async (...[os, exits, expected]) => {
    let inspections = 0;
    const row = (alive: string, dead: string): Promise<string> =>
      settle(exits && inspections++ > 0 ? dead : alive);
    const ops: SupervisionOperations = {
      kill: (): void => undefined,
      readText: (file) =>
        file === BOOT_PATH
          ? settle(BOOT)
          : file === STAT_PATH
            ? row(stat(), stat('node', 'Z'))
            : settle(fail('ENOENT')),
      readLink: () => settle(fail('ENOENT')),
      run: (_file, args) =>
        args.includes('pid=,stat=,lstart=')
          ? row(PS, PS.replace('Ss', 'Z+'))
          : settle(args.includes('pgid=') ? '4300\n' : ''),
      systemRoot: () => '/',
      selfPid: 1000,
    };
    const identify = createProcessIdentifier(
      os,
      ops,
      createProcessInspector(os, ops),
    );
    await expect(identify?.({ pid: PID })).resolves.toEqual(expected);
  },
);

it('ends a Windows process only by the identity it was inspected with', async () => {
  const windowsTerminate = jest.fn<Promise<string>, [number, ...unknown[]]>(
    (pid) => settle(`canopy-terminate-v1 ${pid} terminated\n`),
  );
  const services = createSupervisionServices('win32', {
    kill: (): void => undefined,
    windowsProcess: () => settle(receipt()),
    windowsTerminate,
    systemRoot: () => 'C:\\Windows',
    selfPid: 1000,
  });
  await expect(services.inspectProcess({ pid: PID })).resolves.toEqual(
    R(WIN_ID),
  );
  await expect(
    services.terminateIdentifiedProcess?.({ pid: PID, startIdentity: WIN_ID }),
  ).resolves.toEqual({ state: 'terminated' });
  expect(windowsTerminate).toHaveBeenCalledWith(PID, TICKS, undefined);
  for (const without of [
    createSupervisionServices('linux', { windowsTerminate }),
    createSupervisionServices('darwin', { windowsTerminate }),
    createSupervisionServices('win32'),
  ])
    expect(without).not.toHaveProperty('terminateIdentifiedProcess');
});
