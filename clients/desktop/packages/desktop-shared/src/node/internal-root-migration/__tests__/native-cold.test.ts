import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createPlatformEndpointServices,
  type NativeColdProcess,
} from '@canopy/core-platform';
import {
  observeLinuxColdProcess,
  parseWindowsColdObservation,
} from '@canopy/core-platform/internal-root-cold';
import canopy from '../../../../../../brands/canopy/brand.json';
import unstoppable from '../../../../../../brands/unstoppable-code/brand.json';
import { desktopW5Durability } from '../../w5-commit-log/durability';
import {
  assertInternalRootNativeCold,
  assertInternalRootNativeDaemonStopped,
  internalRootColdHost,
  readInternalRootManagedPids,
} from '../native-cold';
import { createInternalRootRelocationRepairs } from '../repairs';

let mockRealpath: ((file: string) => string) | undefined;
let mockLinuxPolicy = false;
let mockWindowsPolicy:
  | {
      readonly denied: string;
      readonly calls: string[];
      readonly blockedAncestors?: readonly string[];
      readonly errorCode?: string;
      readonly scriptPath?: string;
    }
  | undefined;
jest.mock('node:fs/promises', () => {
  const fs = jest.requireActual<typeof FileSystem>('node:fs/promises');
  return {
    ...fs,
    realpath: async (file: string): Promise<string> => {
      if (mockRealpath) return mockRealpath(file);
      if (mockWindowsPolicy) {
        mockWindowsPolicy.calls.push(file);
        if (
          file === mockWindowsPolicy.denied ||
          mockWindowsPolicy.blockedAncestors?.includes(file)
        )
          throw Object.assign(new Error('fixture realpath denied'), {
            code: mockWindowsPolicy.errorCode ?? 'EPERM',
          });
        return file === process.argv[1]
          ? (mockWindowsPolicy.scriptPath ?? 'C:\\maintenance\\policy-fixture')
          : file;
      }
      if (process.platform === 'win32') {
        if (file.startsWith('/')) return file;
        if (mockLinuxPolicy && file === process.argv[1])
          return '/maintenance/policy-fixture';
      }
      return fs.realpath(file);
    },
  };
});

const { platform } = process;
const brands = [canopy, unstoppable];
const SELF = 99;
const PID = 42;
const mounts = '10 0 8:1 / / rw - ext4 /dev/sda1 rw\n';
const node = { linux: '/usr/bin/node', win32: 'C:\\runtime\\node.exe' };
type Row = Partial<NativeColdProcess>;

const entry = (fields: Row = {}): NativeColdProcess => ({
  pid: PID,
  scope: 'same-user',
  parentPid: 1,
  startIdentity: `linux:v1:${PID}:boot:123`,
  executable: node.linux,
  paths: [],
  comm: 'fixture',
  linuxMountInfo: mounts,
  ...fields,
});

const failed = (code: string): Error =>
  Object.assign(new Error(`fixture ${code}`), { code });

let directory = '';
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'cold-')));
});
afterEach(async () => {
  jest.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

async function judge(
  os: 'linux' | 'win32',
  rows: readonly NativeColdProcess[],
  options: {
    roots?: readonly string[];
    pids?: readonly number[];
    realpath?: (file: string) => string;
  } = {},
): Promise<string> {
  const script = process.argv[1];
  mockRealpath = (file): string => {
    if (file === script)
      return os === 'linux' ? '/maintenance/run' : 'C:\\maintenance\\run';
    return options.realpath ? options.realpath(file) : file;
  };
  try {
    await assertInternalRootNativeCold({
      os,
      rows,
      roots: options.roots ?? [os === 'linux' ? '/target' : 'C:\\affected'],
      brands,
      managedPids: new Set(options.pids),
      selfPid: SELF,
    });
    return 'cold';
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return 'reason' in error ? String(error.reason) : error.message;
  } finally {
    mockRealpath = undefined;
  }
}

const linux = (
  fields: Row,
  roots?: readonly string[],
  pids?: readonly number[],
): Promise<string> => {
  const other = entry(fields);
  const { linuxMountInfo } = other;
  return judge('linux', [entry({ pid: SELF, linuxMountInfo }), other], {
    roots,
    pids,
  });
};
const ownWindows = entry({ pid: SELF, executable: node.win32 });
const windows = (
  fields: Row,
  realpathOf?: (file: string) => string,
  roots?: readonly string[],
): Promise<string> =>
  judge('win32', [ownWindows, entry({ executable: node.win32, ...fields })], {
    realpath: realpathOf,
    roots,
  });
const wide = (value: string): string =>
  Array.from(value, (char) =>
    char.charCodeAt(0).toString(16).padStart(4, '0'),
  ).join('');
const observed = (lines: string): readonly NativeColdProcess[] =>
  parseWindowsColdObservation(
    `canopy-cold-v1\nowner-is-user\n${lines}\ncomplete 1\n`,
  );

const PRODUCTS = [
  'canopy-desktop',
  'unstoppable-code-desktop',
  'canopy',
  'unstoppable-code',
  'canopyd',
  'unstoppable-coded',
  'Canopy Helper (Renderer)',
  'Unstoppable Code Helper',
  'canopy-file-broker',
  'canopy-dictate',
  'canopy-process-identity',
];
const INCOMPLETE = 'Crash helper installation identity is incomplete';

describe('the move is refused while the product runs', () => {
  it.each(PRODUCTS)('as %s, whoever started it', async (product) => {
    for (const fields of [
      { executable: `/bin/${product}` },
      { executable: `/bin/${product} (deleted)` },
      {
        executable: `/bin/${product}`,
        scope: 'linux-user-manager' as const,
      },
      {
        executable: `/snap/${product}`,
        linuxExecutableRoot: '/proc/42/task/42/root',
        linuxPrivateMountUse: { roots: ['/target'], affected: false },
      },
    ])
      expect(await linux(fields)).toBe('writer-active');
    const image = `C:\\app\\${product.toUpperCase()}.exe`;
    for (const scope of ['same-user', 'foreign', 'exited'] as const)
      expect(await windows({ executable: image, scope })).toBe('writer-active');
    for (const lines of [
      `a ${PID}\ne ${wide(`${product}.exe`)}\nend`,
      `exited ${PID} ${wide(`\\Device\\HarddiskVolume3\\${product}.exe`)}`,
      `x ${PID} owner-rights-denied\ne ${wide(image)}\nend`,
    ])
      expect(await judge('win32', [ownWindows, ...observed(lines)])).toBe(
        'writer-active',
      );
  });

  it.each(['chrome_crashpad_handler', 'crashpad_handler'])(
    "as %s, unless it is another app's",
    async (helper) => {
      const at = (folder: string, entries?: string[]): Promise<string> =>
        linux({
          executable: `${folder}/${helper}`,
          executableDirectoryEntries: entries,
        });
      for (const product of ['Canopy', 'Canopy (Internal)', 'Canopy (RC)'])
        expect(await at(`/opt/${product}`)).toBe('writer-active');
      for (const product of [...PRODUCTS.slice(0, 6), 'Canopy (Internal)'])
        expect(
          await at('/home/user/Downloads/app', [helper, product, 'other']),
        ).toBe('writer-active');
      const others = [helper, 'unrelated-app'];
      expect(await at('/opt/unrelated-app', others)).toBe('cold');
      expect(await at('/unknown')).toContain(INCOMPLETE);
      expect(
        await linux({
          executable: `/opt/unrelated-app/${helper} (deleted)`,
          executableDirectoryEntries: others,
        }),
      ).toContain(INCOMPLETE);
      expect(
        await windows({ executable: `${helper}.exe`, scope: 'foreign' }),
      ).toBe(INCOMPLETE);
    },
  );

  it('as a child process it recorded, even if the number was reused', async () => {
    expect(await linux({}, undefined, [PID])).toBe('writer-active');
    expect(await linux({}, undefined, [1])).toBe('cold');
    const root = { scope: 'linux-root-principal' as const, executable: null };
    expect(await linux(root)).toBe('cold');
    expect(await linux(root, undefined, [PID])).toBe('writer-active');
    const gone = { scope: 'exited' as const, executable: null };
    expect(await linux(gone, undefined, [PID])).toBe('cold');
  });
});

describe('the move is refused while a process uses the folder', () => {
  const mounted = (
    source: string,
    point: string,
    device = '8:1',
    id = '20 10',
  ): string => `${id} ${device} ${source} ${point} rw - ext4 /dev/sdx rw\n`;
  const nested =
    mounted('/', '/affected/nested', '8:2') +
    mounted('/', '/external', '8:2', '21 10');
  const layered =
    mounted('/', '/affected/nested', '8:2') +
    mounted('/', '/affected', '8:3', '30 10') +
    mounted('/', '/external', '8:3', '31 10') +
    mounted('/', '/hidden-alias', '8:2', '32 10') +
    mounted('/', '/unrelated', '8:4', '33 10');
  const covered =
    mounted('/affected', '/alias') +
    mounted('/', '/alias/nested', '8:2', '21 20');

  it.each([
    ['/affected', '/affected/database', ''],
    ['/affected', '/alias/database', mounted('/affected', '/alias')],
    ['/affected', '/alias/affected/database', mounted('/', '/alias')],
    ['/alias', '/affected/database', mounted('/affected', '/alias')],
    [
      '/alias/subtree',
      '/affected/subtree/database',
      mounted('/affected', '/alias'),
    ],
    ['/affected', '/alias', mounted('/affected/database', '/alias')],
    ['/affected', '/affected/nested/database', nested],
    ['/affected', '/external/database', nested],
    ['/affected/nested', '/external/nested/database', layered],
  ])('%s through %s on Linux', async (root, file, extra) => {
    const linuxMountInfo = mounts + extra;
    expect(await linux({ linuxMountInfo, paths: [file] }, [root])).toBe(
      'writer-active',
    );
    expect(await linux({ linuxMountInfo, executable: file }, [root])).toBe(
      'writer-active',
    );
  });

  it.each([
    ['/affected-sibling/database', ''],
    ['/hidden-alias/database', layered],
    ['/unrelated/database', layered],
    ['/alias-sibling/database', covered],
    ['/alias/nested/database', covered],
  ])('but not for %s, which lies elsewhere', async (file, extra) => {
    const linuxMountInfo = mounts + extra;
    expect(await linux({ linuxMountInfo, paths: [file] }, ['/affected'])).toBe(
      'cold',
    );
  });

  it.each([
    ['/missing/database', '20 0 8:1 / /usr rw - ext4 /dev/sda1 rw\n'],
    ['/alias/database', 'malformed\n'],
    ['/alias/database (deleted)', mounts],
    ['/alias/escaped\\012name', mounts],
    ['/alias/database', ''],
    ['/alias/database', mounts + mounted('/bad\\777root', '/alias')],
    [
      '/unused',
      mounts +
        mounted('/', '/affected/nested', '8:2', '20 21') +
        mounted('/', '/affected/nested', '8:3', '21 20'),
    ],
  ])('or when %s cannot be placed on Linux', async (file, linuxMountInfo) => {
    expect(await linux({ linuxMountInfo, paths: [file] }, ['/affected'])).toBe(
      'cold-proof-unavailable',
    );
  });

  it('or when processes disagree about the mounts', async () => {
    for (const linuxMountInfo of [
      undefined,
      mounts + mounted('/affected', '/alias'),
    ])
      expect(
        await judge('linux', [entry({ pid: SELF }), entry({ linuxMountInfo })]),
      ).toBe('cold-proof-unavailable');
  });

  it('or a private mount of it, judged only by evidence about this folder', async () => {
    const use = (roots: string[], affected: boolean): Promise<string> =>
      linux({
        executable: '/target/private-executable',
        linuxExecutableRoot: '/proc/42/task/42/root',
        linuxPrivateMountUse: { roots, affected },
      });
    expect(await use(['/target'], true)).toBe('writer-active');
    expect(await use(['/target'], false)).toBe('cold');
    expect(await use(['/other'], false)).toBe('cold-proof-unavailable');
    expect(await linux({ linuxExecutableRoot: '/proc/42/root' })).toBe(
      'cold-proof-unavailable',
    );
  });

  it('through a link, or through a folder that is not there yet', async () => {
    const rows = [entry({ pid: SELF }), entry({ paths: ['/target/new/file'] })];
    const through = (file: string): string => {
      if (file === '/link') return '/target';
      if (file.startsWith('/link/')) throw failed('ENOENT');
      return file;
    };
    for (const root of ['/link', '/link/new'])
      expect(
        await judge('linux', rows, { roots: [root], realpath: through }),
      ).toBe('writer-active');
  });

  it.each([
    ['C:\\affected\\database', 'writer-active'],
    ['\\\\?\\C:\\AFFECTED\\database', 'writer-active'],
    ['C:\\affected-sibling\\database', 'cold'],
  ])('%s on Windows', async (file, outcome) => {
    expect(await windows({ paths: [file] })).toBe(outcome);
    expect(await windows({ executable: file })).toBe(outcome);
  });

  it('or a Windows file it may not open, unless that is clearly elsewhere', async () => {
    const check = (
      file: string,
      root: string,
      blocked: string[] = [],
      code = 'EPERM',
    ): Promise<string> =>
      windows(
        { paths: [file] },
        (path) => {
          if (path === file || blocked.includes(path)) throw failed(code);
          return path;
        },
        [root],
      );
    const refused = 'cold-proof-unavailable';
    const file = 'C:\\unrelated\\FontCache.dat';
    const root = 'C:\\affected';
    expect(await check(`${root}\\FontCache.dat`, root)).toBe(refused);
    expect(
      await check('C:\\AFFECTED\\other\\FontCache.dat', 'c:\\affected\\data', [
        'C:\\AFFECTED\\other',
      ]),
    ).toBe(refused);
    expect(await check(file, root, ['C:\\unrelated'])).toBe(refused);
    expect(await check(file, root, [], 'EIO')).toBe(refused);
    expect(await check(file, root)).toBe('cold');
    const calls: string[] = [];
    for (const scope of ['foreign', 'exited'] as const)
      expect(
        await windows({ scope, paths: [file] }, (path) => {
          calls.push(path);
          return path;
        }),
      ).toBe('cold');
    expect(calls).not.toContain(file);
  });

  it.each([
    ['probe.exe', undefined, undefined, 'cold'],
    ['C:\\outside\\probe.exe', 'C:\\blocked\\file', 'EPERM', 'cold'],
    ['probe.exe', 'C:\\blocked\\file', 'EIO', 'cold'],
    ['probe.exe', 'C:\\affected\\file', undefined, 'writer-active'],
    ['crashpad_handler.exe', undefined, undefined, INCOMPLETE],
  ])(
    'or by a Windows process that started late: %s using %s (%s)',
    async (image, file, code, outcome) => {
      const rows = observed(
        `a ${PID}\ne ${wide(image)}\n${file ? `f ${wide(file)}\n` : ''}end`,
      );
      expect(
        await judge('win32', [ownWindows, ...rows], {
          realpath: (path) => {
            if (code && path === file) throw failed(code);
            return path;
          },
        }),
      ).toBe(outcome);
    },
  );
});

describe('btrfs subvolumes, where a mapped file may have several names', () => {
  const btrfs = (id: string, source: string, point: string): string =>
    `${id} 8:1 ${source} ${point} rw - btrfs /dev/sda1 rw\n`;
  const observe = (
    linuxMountInfo: string,
    files: readonly string[],
  ): Promise<NativeColdProcess> => {
    const unexpected = (file: string): Promise<never> =>
      Promise.reject(new Error(`Unexpected read ${file}`));
    const answer = <T>(
      file: string,
      answers: Readonly<Record<string, T>>,
    ): Promise<T> => {
      const key = Object.keys(answers).find((end) => file.endsWith(end));
      return key === undefined
        ? unexpected(file)
        : Promise.resolve(answers[key]);
    };
    return observeLinuxColdProcess(PID, {
      pin: unexpected,
      entry: unexpected,
      identity: (file) =>
        Promise.resolve({
          dev: file === '/other/database' ? 43n : 42n,
          ino: 256n,
        }),
      text: (file) =>
        answer(file, {
          '/mountinfo': linuxMountInfo,
          '/boot_id': '01234567-0123-0123-0123-0123456789ab\n',
          '/stat': `42 (node) S 1 ${Array(17).fill('0').join(' ')} 123 0\n`,
          '/status': 'Uid:\t1000\t1000\t1000\t1000\n',
          '/maps': files
            .map(
              (mapped, index) =>
                `${index + 1}000-${index + 2}000 r--p 00000000 08:01 256 ${mapped}\n`,
            )
            .join(''),
        }),
      list: (file) => answer(file, { '/task': [String(PID)], '/fd': [] }),
      link: (file) =>
        answer(file, {
          '/ns/mnt': 'mnt:[123]',
          '/ns/user': 'user:[123]',
          '/ns/pid': 'pid:[123]',
          '/root': '/',
          '/exe': node.linux,
          '/cwd': '/unrelated',
        }),
    });
  };
  const top = btrfs('10 0', '/@', '/');
  const target = btrfs('50 10', '/@/affected', '/affected');
  const alias = btrfs('20 10', '/@/affected', '/alias');
  const inner = btrfs('20 10', '/@/affected', '/alias/nested');
  const over = btrfs('21 10', '/@other', '/alias');

  it.each([
    [
      'two mapped files',
      top + alias + btrfs('21 10', '/@other', '/other'),
      ['/alias/database', '/other/database'],
      ['/affected', '/alias', '/other'],
    ],
    [
      'a mount stacked on another',
      top + alias + btrfs('21 20', '/@other', '/alias') + target,
      ['/alias/database'],
      ['/affected'],
    ],
    [
      'two mounts at one place',
      top + alias + over + target,
      ['/alias/database'],
      ['/affected'],
    ],
    [
      'a mount below a stacked one',
      top +
        alias +
        btrfs('21 20', '/@other', '/alias') +
        btrfs('30 21', '/@third', '/alias/nested') +
        target,
      ['/alias/nested/database'],
      ['/affected'],
    ],
    [
      'a replaced root',
      btrfs('10 0', '/@/affected', '/') +
        btrfs('21 10', '/@other', '/') +
        btrfs('50 21', '/@/affected', '/affected'),
      ['/alias/database'],
      ['/affected'],
    ],
    [
      'a hidden mount',
      top + inner + over + target,
      ['/alias/nested/database'],
      ['/affected'],
    ],
    [
      'a hidden mount listed last',
      top + over + inner + target,
      ['/alias/nested/database'],
      ['/affected'],
    ],
    [
      'a covered folder',
      top + over + btrfs('50 10', '/@/alias', '/affected'),
      ['/alias/database'],
      ['/affected'],
    ],
    [
      'separate root and home',
      btrfs('10 0', '/root', '/') + btrfs('20 10', '/srv', '/srv'),
      ['/srv/mike/.local/lib/module.so'],
      ['/srv/mike/.local'],
    ],
  ])('finds every folder used through %s', async (_case, info, files, used) => {
    const process_ = await observe(info, files);
    expect(process_.paths).toEqual(['/unrelated', ...files]);
    for (const root of used)
      expect(await linux(process_, [root])).toBe('writer-active');
    for (const root of ['/unused', '/srv/mike/.canopy'])
      expect(await linux(process_, [root])).toBe('cold');
  });
});

it('proves nothing from missing or contradictory evidence', async () => {
  const evidence = 'Incomplete trusted cold evidence';
  const own = entry({ pid: SELF });
  for (const rows of [[], [entry()], [own, entry(), entry()]])
    expect(await judge('linux', rows)).toBe(evidence);
  expect(await judge('linux', [own], { roots: [] })).toBe(evidence);
  await expect(
    assertInternalRootNativeCold({
      os: 'linux',
      rows: [own],
      roots: ['/target'],
      brands: [],
      managedPids: new Set(),
      selfPid: SELF,
    }),
  ).rejects.toThrow(evidence);
  for (const fields of [
    { executable: node.linux },
    { executable: null, paths: ['/target/database'] },
  ])
    expect(await linux({ ...fields, scope: 'exited' })).toBe(
      'Unexpected exited process scope',
    );
  const windowsScope = 'Unexpected Windows process scope';
  for (const executable of [null, node.linux])
    expect(await linux({ scope: 'post-t', executable })).toBe(windowsScope);
  for (const scope of ['post-t', 'exited'] as const)
    expect(await windows({ scope, executable: null })).toBe(windowsScope);
  expect(await windows({ scope: 'linux-root-principal' })).toBe(
    'Unexpected Linux process scope',
  );
});

it('reads the recorded child processes of every owner, and refuses a damaged record', async () => {
  const put = (name: string, value: string): Promise<void> =>
    writeFile(join(directory, name), value);
  const claude = 'claude-process-pids.json';
  const codex = 'codex-app-server-pids.json';
  const child = (pid: unknown, executable = 'fixture'): object => ({
    pid,
    executable,
    startedAtMs: 1,
  });
  const read = (): Promise<ReadonlySet<number>> =>
    readInternalRootManagedPids([directory]);
  expect(await read()).toEqual(new Set());
  await put(claude, JSON.stringify({ version: 1, processes: [child(42)] }));
  await put(codex, '{"version":1,"pids":[43]}');
  expect(await read()).toEqual(new Set([42, 43]));
  const owned = (...lists: object[][]): string =>
    JSON.stringify({
      version: 2,
      owners: Object.fromEntries(
        lists.map((processes, index) => [`owner${index}`, { processes }]),
      ),
    });
  await put(claude, owned([child(42)], [child(44)]));
  await put(
    codex,
    '{"version":2,"owners":{"a":{"pids":[43]},"b":{"pids":[]}}}',
  );
  expect(await read()).toEqual(new Set([42, 43, 44]));
  for (const damaged of [
    '{',
    '{"version":3,"processes":[]}',
    '{"version":1,"processes":[{"pid":"42"}]}',
    '{"version":2}',
    '{"version":2,"owners":[]}',
    '{"version":2,"owners":{"a":{"processes":{}}}}',
    owned([child('42')]),
    owned([child(1)]),
    owned([child(42, '')]),
  ]) {
    await put(claude, damaged);
    await expect(read()).rejects.toThrow();
  }
});

it('uses the Windows helper that ships with each install, and refuses without one', async () => {
  const repository = { kind: 'repository', root: 'C:\\repo' } as const;
  const target = { x64: 'win32-x64', arm64: 'win32-arm64' }[
    String(process.arch)
  ];
  if (target)
    expect(internalRootColdHost('win32', repository)).toMatchObject({
      windowsProcessPath: `C:\\repo\\.cache\\bin\\${target}\\canopy-process-identity.exe`,
    });
  else
    expect(() => internalRootColdHost('win32', repository)).toThrow(
      'Unsupported Windows architecture',
    );
  const desktop = internalRootColdHost('win32', {
    kind: 'desktop',
    resources: 'C:\\app\\resources',
  });
  expect(desktop.windowsProcessPath).toBe(
    'C:\\app\\resources\\bin\\canopy-process-identity.exe',
  );
  expect(
    internalRootColdHost('win32', {
      kind: 'cli',
      executable: 'C:\\cli\\canopy.exe',
    }).windowsProcessPath,
  ).toBe('C:\\cli\\canopy-process-identity.exe');
  expect(
    internalRootColdHost('linux', { kind: 'repository', root: '/repo' })
      .windowsProcessPath,
  ).toBeUndefined();
  const missing = internalRootColdHost('win32', {
    kind: 'desktop',
    resources: String.raw`C:\missing-cold-helper-fixture`,
  });
  const incomplete: unknown = expect.stringContaining(
    'Windows process inspection is incomplete:',
  );
  await expect(missing.observe()).rejects.toMatchObject({
    reason: 'cold-proof-unavailable',
    message: incomplete,
  });
});

(platform === 'win32' ? describe.skip : describe)(
  'the outside Git files that must not be in use',
  () => {
    const JOURNAL = '12345678-1234-4234-8234-123456789abc';
    const createdAt = '2026-11-01T00:00:00.000Z';
    const index = {
      version: 1,
      workspaces: [
        { id: 'fixture', name: 'Fixture', type: 'single-repo', color: 'blue' },
      ],
    };
    const put = async (
      file: string,
      value: string | Buffer | object,
    ): Promise<void> => {
      const path = join(directory, file);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        typeof value === 'string' || Buffer.isBuffer(value)
          ? value
          : JSON.stringify(value),
      );
    };
    const manifest = 'old/workspaces/fixture/workspace.json';
    const list = 'old/workspaces/fixture/worktrees.json';
    const journal = `old/w5/destructive-lifecycles/${JOURNAL}.json`;
    const admin = (name: string): string => `repository/.git/worktrees/${name}`;
    const link = async (name: string, checkout: string): Promise<void> => {
      await put(
        `${checkout}/.git`,
        `gitdir: ${join(directory, admin(name))}\n`,
      );
      await put(
        `${admin(name)}/gitdir`,
        `${join(directory, checkout, '.git')}\n`,
      );
      await put(`${admin(name)}/commondir`, '../..\n');
    };
    const filesOf = (...names: string[]): string[] =>
      names.flatMap((name) =>
        ['commondir', 'gitdir'].map((file) =>
          join(directory, admin(name), file),
        ),
      );
    const discover = async (
      options: { abandonArchives?: string[]; abandonCheckouts?: string[] } = {},
    ): Promise<{ files: string[]; partial: boolean }> => {
      const warning = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      const source = join(directory, 'old');
      const files = await createInternalRootRelocationRepairs({
        durability: desktopW5Durability,
        filesystemHost: {},
        ...options,
      }).coldExternalFiles?.({
        identity: {
          brandId: 'canopy',
          brandDisplayName: 'Canopy',
          build: 'internal',
          source,
          destination: join(directory, 'new'),
          historicalSecure: join(directory, 'secure'),
          coordination: join(directory, 'coordination'),
        },
        transactionId: 'fixture',
        workingRoot: source,
        externalFiles: [],
        inventory: {
          sourceIdentity: 'fixture',
          destinationIdentity: null,
          fingerprint: 'fixture',
          files: 0,
          bytes: 0,
          historicalSecure: false,
          nestedSecure: false,
          stableOwned: false,
        },
      });
      const partial = warning.mock.calls
        .flat()
        .join('')
        .includes('lower bound');
      warning.mockRestore();
      return { files: [...(files ?? [])].sort(), partial };
    };

    beforeEach(async () => {
      await put('old/workspaces/index.json', index);
      await put(manifest, {
        version: 1,
        repoPath: join(directory, 'old/kept'),
      });
      await link('kept', 'old/kept');
    });

    it.each([
      ['in its folder', 'old/workspaces/fixture/worktrees/crow', 'left out'],
      [
        'set aside',
        'old/workspaces/fixture/worktrees/.crow.archive-quarantine',
        'left out',
      ],
      ['that the app made elsewhere', 'old/elsewhere', 'left out'],
      ['at a path the app never made', 'old/elsewhere', 'kept'],
    ])(
      'leave out an archive the person gave up on %s',
      async (label, checkout, outcome) => {
        await link('crow', checkout);
        const checkoutPath = join(directory, checkout);
        const made = label.includes('app made') && {
          creation: {
            checkouts: [
              { repositoryPath: join(directory, 'repository'), checkoutPath },
            ],
          },
        };
        await put(list, {
          version: 1,
          worktrees: [
            {
              id: 'crow',
              branchName: 'crow',
              createdAt,
              ...(made || { path: checkoutPath }),
            },
          ],
        });
        await put(journal, {
          version: 1,
          operationId: JOURNAL,
          operation: 'worktree-archive',
          workspaceId: 'fixture',
          worktreeId: 'crow',
          createdAt,
          directoryIdentity: null,
          state: 'recovery-required',
          steps: [],
          ownedPaths: [],
        });
        const everything = { files: filesOf('crow', 'kept'), partial: false };
        const kept = { files: filesOf('kept'), partial: false };
        const abandonArchives = ['fixture/crow'];
        expect(await discover()).toEqual(everything);
        expect(await discover({ abandonArchives })).toEqual(
          outcome === 'kept' ? everything : kept,
        );
        await put(outcome === 'kept' ? list : journal, '{');
        expect(await discover({ abandonArchives })).toEqual({
          files: [],
          partial: true,
        });
      },
    );

    it('leave out a broken checkout only when told to, and say when something is missing', async () => {
      await put('old/broken/.git', Buffer.from([0, 255, 0, 128]));
      const files = filesOf('kept');
      expect(await discover()).toEqual({ files, partial: true });
      const abandonCheckouts = [join(directory, 'old/broken')];
      expect(await discover({ abandonCheckouts })).toEqual({
        files,
        partial: false,
      });
      await put(`${admin('damaged')}/gitdir`, Buffer.from([0, 255]));
      expect(await discover({ abandonCheckouts })).toEqual({
        files,
        partial: true,
      });
    });

    it.each<[string, () => Promise<unknown>, boolean]>([
      [
        'a worktree made outside',
        (): Promise<void> =>
          put(list, {
            version: 1,
            worktrees: [
              {
                id: 'external',
                branchName: 'external',
                createdAt,
                creation: {
                  checkouts: [
                    {
                      repositoryPath: '/repository',
                      checkoutPath: '/external',
                    },
                  ],
                },
              },
            ],
          }),
        false,
      ],
      ['a malformed task list', (): Promise<void> => put(list, '{'), true],
      [
        'an incomplete task',
        (): Promise<void> =>
          put(list, { version: 1, worktrees: [{ id: 'unknown' }] }),
        true,
      ],
      [
        'a folder in place of the task list',
        (): Promise<void> => mkdir(join(directory, list)),
        true,
      ],
      ['a malformed project', (): Promise<void> => put(manifest, '{'), true],
      [
        'a leftover folder of a removed project',
        async (): Promise<void> => {
          await put('old/workspaces/gone/workspace.json', '{');
          await put(
            'old/workspaces/gone/.git/commondir',
            Buffer.from([0, 255]),
          );
        },
        false,
      ],
    ])(
      'say whether the list is partial with %s',
      async (_case, add, partial) => {
        await add();
        expect(await discover()).toEqual({ files: filesOf('kept'), partial });
      },
    );
  },
);

const row = (executable: string, pid = 42): NativeColdProcess => ({
  pid,
  scope: 'same-user',
  parentPid: 1,
  startIdentity: `linux:v1:${pid}:boot:123`,
  executable,
  paths: [],
  comm: 'fixture',
  linuxMountInfo: mounts,
});
const self = row('/usr/bin/node', 99);
const prove = (
  rows: readonly NativeColdProcess[],
  roots: readonly string[],
  managedPids: ReadonlySet<number> = new Set(),
): Promise<void> => {
  mockLinuxPolicy = true;
  return assertInternalRootNativeCold({
    os: 'linux',
    rows: [
      { ...self, linuxMountInfo: rows[0]?.linuxMountInfo ?? mounts },
      ...rows,
    ],
    roots,
    brands,
    managedPids,
    selfPid: 99,
  }).finally(() => {
    mockLinuxPolicy = false;
  });
};
if (process.platform === 'win32') {
  it('refuses Windows product images in live, excluded, foreign and exited rows', async () => {
    {
      for (const executable of [
        'Canopy.exe',
        'UNSTOPPABLE-CODE.EXE',
        'canopyd.exe',
        'unstoppable-coded.exe',
        'Canopy Helper (Renderer).exe',
      ]) {
        await expect(
          assertInternalRootNativeCold({
            os: 'win32',
            rows: [
              { ...self, executable: 'C:\\Node\\node.exe' },
              row(`C:\\app\\${executable}`),
            ],
            roots: ['C:\\unused'],
            brands,
            managedPids: new Set(),
            selfPid: 99,
          }),
        ).rejects.toMatchObject({ reason: 'writer-active' });
      }
    }
    {
      for (const image of ['Canopy.exe', 'canopy-file-broker.exe']) {
        const calls: string[] = [];
        mockWindowsPolicy = { denied: 'C:\\unrelated\\FontCache.dat', calls };
        try {
          await expect(
            assertInternalRootNativeCold({
              os: 'win32',
              rows: [
                { ...self, executable: 'C:\\runtime\\node.exe' },
                {
                  ...row('C:\\runtime\\git.exe'),
                  paths: ['C:\\unrelated\\FontCache.dat'],
                },
                { ...row(`C:\\product\\${image}`, 43), scope: 'foreign' },
              ],
              roots: ['C:\\affected'],
              brands,
              managedPids: new Set(),
              selfPid: 99,
            }),
          ).rejects.toMatchObject({ reason: 'writer-active' });
          expect(calls).toEqual([]);
        } finally {
          mockWindowsPolicy = undefined;
        }
      }
    }
    {
      for (const scope of ['foreign', 'exited'] as const) {
        const denied =
          'C:\\Windows\\ServiceProfiles\\LocalService\\AppData\\Local\\FontCache.dat';
        const calls: string[] = [];
        mockWindowsPolicy = { denied, calls };
        try {
          await expect(
            assertInternalRootNativeCold({
              os: 'win32',
              rows: [
                { ...self, executable: 'C:\\runtime\\node.exe' },
                { ...row('C:\\Windows\\service.exe'), scope, paths: [denied] },
              ],
              roots: ['C:\\affected'],
              brands,
              managedPids: new Set(),
              selfPid: 99,
            }),
          ).resolves.toBeUndefined();
          expect(calls).not.toContain(denied);
          expect(calls).not.toContain('C:\\Windows\\service.exe');
        } finally {
          mockWindowsPolicy = undefined;
        }
      }
    }
    {
      for (const [image, file, outcome] of [
        ['probe.exe', undefined, undefined],
        ['C:\\outside\\probe.exe', 'C:\\blocked\\file', 'EPERM'],
        ['probe.exe', 'C:\\blocked\\file', 'EIO'],
        ['probe.exe', 'C:\\affected\\file', 'writer-active'],
        ['Canopy.exe', undefined, 'writer-active'],
        ['canopy.exe', undefined, 'writer-active'],
        ['canopyd.exe', undefined, 'writer-active'],
        ['Canopy Helper (Renderer).exe', undefined, 'writer-active'],
        ['canopy-process-identity.exe', undefined, 'writer-active'],
        ['canopy-file-broker.exe', undefined, 'writer-active'],
        ['canopy-dictate.exe', undefined, 'writer-active'],
        ['crashpad_handler.exe', undefined, 'ambiguous-image'],
      ] as const) {
        const denied =
          outcome === 'writer-active'
            ? 'C:\\never-denied'
            : (file ?? 'C:\\blocked\\file');
        mockWindowsPolicy = {
          denied,
          calls: [],
          errorCode: outcome === 'EIO' ? 'EIO' : 'EPERM',
        };
        try {
          const encode = (value: string): string =>
            Array.from(value, (char) =>
              char.charCodeAt(0).toString(16).padStart(4, '0'),
            ).join('');
          const late = parseWindowsColdObservation(
            `canopy-cold-v1\nowner-is-user\na 42\ne ${encode(image)}\n${file ? `f ${encode(file)}\n` : ''}end\ncomplete 1\n`,
          );
          const result = assertInternalRootNativeCold({
            os: 'win32',
            rows: [{ ...self, executable: 'C:\\runtime\\node.exe' }, ...late],
            roots: ['C:\\affected'],
            brands,
            managedPids: new Set(),
            selfPid: 99,
          });
          if (outcome === 'writer-active') {
            await expect(result).rejects.toMatchObject({
              reason: 'writer-active',
            });
          } else if (outcome === 'ambiguous-image')
            await expect(result).rejects.toThrow('installation identity');
          else await expect(result).resolves.toBeUndefined();
        } finally {
          mockWindowsPolicy = undefined;
        }
      }
    }
    {
      for (const name of ['probe.exe', 'Canopy.exe']) {
        const encoded = `\\Device\\HarddiskVolume3\\${name}`
          .split('')
          .map((character) =>
            character.charCodeAt(0).toString(16).padStart(4, '0'),
          )
          .join('');
        const rows = parseWindowsColdObservation(
          `canopy-cold-v1\nowner-is-user\nexited 42 ${encoded}\ncomplete 1\n`,
        );
        const proof = assertInternalRootNativeCold({
          os: 'win32',
          rows: [{ ...self, executable: process.execPath }, ...rows],
          roots: ['C:\\unused'],
          brands,
          managedPids: new Set([42]),
          selfPid: 99,
        });
        if (name === 'Canopy.exe')
          await expect(proof).rejects.toMatchObject({
            reason: 'writer-active',
          });
        else await expect(proof).resolves.toBeUndefined();
      }
    }
    {
      const image = 'C:\\protected\\Canopy.exe';
      const encoded = image
        .split('')
        .map((character) =>
          character.charCodeAt(0).toString(16).padStart(4, '0'),
        )
        .join('');
      const rows = parseWindowsColdObservation(
        `canopy-cold-v1\nowner-is-user\nx 42 owner-rights-denied\ne ${encoded}\nend\ncomplete 1\n`,
      );
      await expect(
        assertInternalRootNativeCold({
          os: 'win32',
          rows: [{ ...self, executable: process.execPath }, ...rows],
          roots: ['C:\\not-an-installation'],
          brands,
          managedPids: new Set(),
          selfPid: 99,
        }),
      ).rejects.toMatchObject({ reason: 'writer-active' });
    }
    {
      await expect(
        assertInternalRootNativeCold({
          os: 'win32',
          rows: [
            { ...self, executable: process.execPath },
            { ...row('chrome_crashpad_handler.exe'), scope: 'foreign' },
          ],
          roots: ['C:\\not-an-installation'],
          brands,
          managedPids: new Set(),
          selfPid: 99,
        }),
      ).rejects.toThrow('Crash helper installation identity is incomplete');
    }
  });
}
if (process.platform === 'linux') {
  it.each(['chrome_crashpad_handler', 'crashpad_handler'])(
    'classifies a standalone native %s by its actual installation',
    async (helper) => {
      const root = await mkdtemp(join(tmpdir(), 'cold-archive-'));
      const directory = join(root, 'canopy-desktop-1.0.0-x64', 'app');
      try {
        await mkdir(directory, { recursive: true });
        await copyFile(process.execPath, join(directory, 'canopy-desktop'));
        const executable = join(directory, helper);
        await copyFile(process.execPath, executable);
        await copyFile(process.execPath, join(directory, 'unrelated-app'));
        const child = spawn(
          executable,
          [
            '-e',
            "process.on('message',()=>process.exit(0));process.send('ready')",
          ],
          { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
        );
        try {
          await once(child, 'message', { signal: AbortSignal.timeout(5000) });
          const pid = child.pid;
          if (!pid) throw new Error('No archive helper PID');
          const observed = await observeLinuxColdProcess(pid);
          expect(observed.executable).toBe(await realpath(executable));
          await expect(
            prove([observed], [join(root, 'unaffected')]),
          ).rejects.toMatchObject({ reason: 'writer-active' });
          await rm(join(directory, 'canopy-desktop'));
          await expect(
            prove(
              [await observeLinuxColdProcess(pid)],
              [join(root, 'unaffected')],
            ),
          ).resolves.toBeUndefined();
          await rm(executable);
          await expect(observeLinuxColdProcess(pid)).rejects.toMatchObject({
            code: 'inspection-incomplete',
            pid,
          });
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            const closed = once(child, 'close');
            child.kill();
            await closed;
          }
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
}
if (process.platform === 'linux' || process.platform === 'win32') {
  const os = process.platform;
  it('probes the native socket/pipe directly without a descriptor and refuses an accepting daemon', async () => {
    const root = await mkdtemp(
      join(os === 'linux' ? '/tmp' : await realpath(tmpdir()), 'cold-ep-'),
    );
    const endpoints = createPlatformEndpointServices(os);
    const address = endpoints.address({ dataRoot: root, endpointName: 'core' });
    const server = createServer((socket) => socket.destroy());
    try {
      if (os === 'linux')
        await import('node:fs/promises').then((fs) =>
          fs.mkdir(join(root, 'runtime')),
        );
      await expect(
        assertInternalRootNativeDaemonStopped(root, os),
      ).resolves.toBeUndefined();
      server.listen(address.path);
      await once(server, 'listening');
      await expect(
        assertInternalRootNativeDaemonStopped(root, os),
      ).rejects.toMatchObject({ reason: 'writer-active' });
    } finally {
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      await rm(root, { recursive: true, force: true });
    }
  });
  it('canonical affected file/cwd evidence includes process locks and external Git metadata', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cold-use-'));
    try {
      const data = join(root, 'data');
      const locks = join(data, 'runtime', 'locks');
      const externalGit = join(root, 'external git metadata');
      await mkdir(locks, { recursive: true });
      await mkdir(externalGit);
      const lock = join(locks, 'process.db');
      const head = join(externalGit, 'HEAD');
      await writeFile(lock, 'opaque lock database');
      await writeFile(head, 'ref: refs/heads/fixture');
      const nativeSelf = { ...self, executable: process.execPath };
      for (const file of [data, lock, head, externalGit]) {
        await expect(
          assertInternalRootNativeCold({
            os,
            rows: [nativeSelf, { ...row(process.execPath), paths: [file] }],
            roots: [data, externalGit],
            brands,
            managedPids: new Set(),
            selfPid: 99,
          }),
        ).rejects.toMatchObject({ reason: 'writer-active' });
      }
      await expect(
        assertInternalRootNativeCold({
          os,
          rows: [
            nativeSelf,
            { ...row(process.execPath), paths: [join(root, 'unrelated')] },
          ],
          roots: [data, externalGit],
          brands,
          managedPids: new Set(),
          selfPid: 99,
        }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
