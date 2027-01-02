import {
  createW5ConfinedFileReader,
  windowsW5ConfinedFileReader,
} from '../w5-confined-read';
import {
  asyncW5ConfinedFileReader,
  createWindowsConfinedFs,
  windowsConfinedFs,
} from '../windows-confined-fs';

const ROOT = 'C:\\root';
const IO = { state: 'unreadable', reason: 'io' };
const UNAVAILABLE = { state: 'unavailable' };

interface Loose {
  read(...args: unknown[]): Promise<unknown>;
  list(...args: unknown[]): Promise<unknown>;
}

function confined(answer: () => unknown): {
  sent: unknown[][];
  read: (...args: unknown[]) => Promise<unknown>;
  list: (...args: unknown[]) => Promise<unknown>;
} {
  const sent: unknown[][] = [];
  const call =
    (kind: string) =>
    (...args: unknown[]): unknown => {
      sent.push([kind, ...args]);
      return answer();
    };
  const later =
    (kind: string) =>
    (...args: unknown[]): Promise<unknown> =>
      Promise.resolve(call(kind)(...args));
  const fs = createWindowsConfinedFs({
    list: later('list'),
    read: later('read'),
  });
  const now: Pick<Loose, 'read'> = createW5ConfinedFileReader(call('read'));
  const soon: Pick<Loose, 'read'> | null = asyncW5ConfinedFileReader(
    () => fs,
  )();
  const loose: {
    readFile: Loose['read'];
    listDirectory: Loose['list'];
  } = fs;
  return {
    sent,
    list: loose.listDirectory,
    read: async (...args) => {
      const direct = await now.read(...args);
      expect(await loose.readFile(...args)).toEqual(direct);
      expect(await soon?.read(...args)).toEqual(direct);
      return direct;
    },
  };
}

const fail = (reason: string): object => ({ state: 'unreadable', reason });
const four = { state: 'present', bytes: Buffer.from('four') };
const entry = (name: unknown, kind = 'file', size = 0): object => ({
  name,
  kind,
  size,
});
const id = Buffer.from('folder');
const listed = {
  state: 'listed',
  entries: [
    entry('alpha', 'directory'),
    entry('index.json', 'file', 6),
    entry('link', 'reparse'),
  ],
  truncated: true,
};
const listing = (changes: object = {}): object => ({
  ...listed,
  identity: id,
  boundIdentity: id,
  ...changes,
});
const reads = ['unsafe-path', 'not-file', 'io'].map(fail);
const lists = ['unsafe-path', 'not-directory', 'io'].map(fail);
const states = ['absent', 'root-unavailable', 'root-changed'].map((state) => ({
  state,
}));

describe('reading inside a workspace folder on Windows', () => {
  it('passes on what the addon found', async () => {
    for (const answer of [four, { state: 'too-large' }, ...states, ...reads])
      expect(await confined(() => answer).read(ROOT, ['a'], 4)).toEqual(answer);
    const empty = { state: 'listed', entries: [], truncated: false };
    for (const answer of [...states, ...lists])
      expect(await confined(() => answer).list(ROOT, ['a'], 4)).toEqual(answer);
    for (const answer of [listed, empty])
      expect(
        await confined(() => listing(answer)).list(ROOT, ['a'], 4),
      ).toEqual(answer);
  });

  const broken = (): never => {
    throw new Error('C:\\private');
  };
  it('reads anything it cannot trust as unreadable', async () => {
    for (const answer of [
      { state: 'unreadable', reason: 'denied' },
      { state: 'present-ish' },
      { state: 'present' },
      { state: 'present', bytes: 'secret' },
      { state: 'present', bytes: Buffer.alloc(5) },
      null,
      'present',
    ])
      expect(await confined(() => answer).read(ROOT, ['a'], 4)).toEqual(IO);
    expect(await confined(broken).read(ROOT, ['a'], 4)).toEqual(IO);
    expect(await confined(broken).list(ROOT, ['a'], 4)).toEqual(IO);
    for (const answer of [
      { state: 'unreadable', reason: 'not-file' },
      { state: 'present' },
      null,
      listing({ entries: Array.from('abcde', (name) => entry(name)) }),
      listing({ entries: {} }),
      listing({ truncated: undefined }),
      ...['', '.', '..', 'a\\b', 'a/b', 'a\0b', 'x'.repeat(256), 7].map(
        (name) => listing({ entries: [entry('ok'), entry(name)] }),
      ),
      ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((size) =>
        listing({ entries: [entry('a', 'file', size)] }),
      ),
      listing({ entries: [entry('a', 'symlink')] }),
      listing({ entries: [null] }),
      listing({ identity: undefined }),
      listing({ boundIdentity: undefined }),
      listing({ identity: Buffer.alloc(0), boundIdentity: Buffer.alloc(0) }),
      listing({ identity: 'a', boundIdentity: 'a' }),
    ])
      expect(await confined(() => answer).list(ROOT, ['a'], 4)).toEqual(IO);
  });

  it('refuses a listing whose folder was swapped while it was read', async () => {
    const swapped = confined(() =>
      listing({ entries: [], boundIdentity: Buffer.from('junction') }),
    );
    expect(await swapped.list(ROOT, ['alpha'], 4)).toEqual(fail('unsafe-path'));
    expect(await swapped.list(ROOT, [], 4)).toEqual({ state: 'root-changed' });
  });

  it('never asks for a name that could leave the folder or open a device', async () => {
    const { read, list, sent } = confined(() => ({ state: 'absent' }));
    for (const name of [
      '',
      '.',
      '..',
      ...Array.from('\\/\0\u0001\u001f:*?"<>|', (char) => `a${char}b`),
      'index.json::$DATA',
      'C:',
      'name.',
      'name ',
      'name. ',
      'x'.repeat(256),
      'CON',
      'con',
      'Prn',
      'AUX',
      'nul',
      'NUL.txt',
      'nul.tar.gz',
      'AUX .json',
      'COM0',
      'com1',
      'COM9.log',
      'LPT1',
      'lpt9.txt',
      'COM\u00b9',
      'LPT\u00b2.txt',
      'CONIN$',
      'conout$.x',
      7,
    ]) {
      expect([name, await read(ROOT, ['alpha', name], 4)]).toEqual([name, IO]);
      expect([name, await list(ROOT, ['alpha', name], 4)]).toEqual([name, IO]);
    }
    for (const [root, components] of [
      [7, ['a']],
      [ROOT, null],
      [ROOT, Array.from({ length: 129 }, () => 'x'.repeat(254))],
    ]) {
      expect(await read(root, components, 4)).toEqual(IO);
      expect(await list(root, components, 4)).toEqual(IO);
    }
    expect(await read(ROOT, [], 4)).toEqual(IO);
    expect(sent).toEqual([]);
  });

  it('asks for ordinary, deep and international names as given', async () => {
    const { read, list, sent } = confined(() => ({ state: 'absent' }));
    for (const components of [
      [
        '.gitignore',
        'Résumé final.json',
        '日本語のファイル.txt',
        'emoji-\u{1f600}.md',
        ' leading space',
        'name..ext',
        'CONSOLE',
        'con-1',
        'nul_x',
        'COM10',
        'LPTX',
        'CONIN',
        'x'.repeat(255),
      ],
      Array.from({ length: 128 }, () => 'x'.repeat(254)),
    ]) {
      sent.length = 0;
      expect(await read(ROOT, components, 4)).toEqual({ state: 'absent' });
      expect(await list(ROOT, components, 4)).toEqual({ state: 'absent' });
      const asked = [ROOT, components, 4];
      expect(sent).toEqual([
        ['read', ...asked],
        ['read', ...asked],
        ['read', ...asked],
        ['list', ...asked],
      ]);
    }
    expect(await list(ROOT, [], 4)).toEqual({ state: 'absent' });
  });

  it('leaves the caller free while a slow read runs', async () => {
    const answer = Promise.withResolvers<unknown>();
    const fs = createWindowsConfinedFs({
      list: () => Promise.resolve(null),
      read: () => answer.promise,
    });
    const read = asyncW5ConfinedFileReader(() => fs)()?.read(ROOT, ['a'], 4);
    const waiting = new Promise((resolve) => setImmediate(resolve, 'waiting'));
    expect(await Promise.race([read, waiting])).toBe('waiting');
    answer.resolve(four);
    expect(await read).toEqual(four);
  });
});

describe('the addon that reads inside a folder', () => {
  const ownedChild = {
    ...Object.fromEntries(
      [
        'spawn',
        'observe',
        'stopGroup',
        'members',
        'release',
        'commit',
        'rollbackSync',
        'rollbackUndelivered',
      ].map((name) => [name, (): null => null]),
    ),
    setExecutionState: (): boolean => true,
  };
  const LOCAL = 'C:\\app\\resources\\cli\\core-owned-child.node';
  let dlopen: jest.SpyInstance;
  const install = (exports?: object): void => {
    dlopen = jest
      .spyOn(process, 'dlopen')
      .mockImplementation((module: object) => {
        if (!exports) throw new Error('missing');
        Reflect.set(module, 'exports', exports);
      });
  };
  afterEach(() => dlopen.mockRestore());

  it.each([
    ['darwin', LOCAL],
    ['linux', '/app/core-owned-child.node'],
    [null, LOCAL],
    ['win32', undefined],
    ['win32', 'core-owned-child.node'],
    ['win32', '\\resources\\cli\\core-owned-child.node'],
    ['win32', '\\\\?\\C:\\app\\core-owned-child.node'],
  ] as const)('is not loaded on %s from %p', async (os, file) => {
    install();
    expect(windowsW5ConfinedFileReader(os, file)()).toBeNull();
    const fs = windowsConfinedFs(os, file)();
    expect(fs.available).toBe(false);
    expect(await fs.listDirectory(ROOT, [], 1)).toEqual(UNAVAILABLE);
    expect(await fs.readFile(ROOT, ['a'], 1)).toEqual(UNAVAILABLE);
    expect(asyncW5ConfinedFileReader(() => fs)()).toBeNull();
    expect(dlopen).not.toHaveBeenCalled();
  });

  const calls = {
    readConfinedFile: (): null => null,
    readConfinedFileAsync: (): Promise<null> => Promise.resolve(null),
    listConfinedDirectory: (): Promise<null> => Promise.resolve(null),
  };
  it.each<[string, object | undefined]>([
    ['is missing', undefined],
    ['is another addon', calls],
    ['is an older build', ownedChild],
  ])('offers nothing when it %s, and is not tried twice', (_case, exports) => {
    install(exports);
    const read = windowsW5ConfinedFileReader('win32', LOCAL);
    const fs = windowsConfinedFs('win32', LOCAL);
    expect([read(), read()]).toEqual([null, null]);
    expect([fs().available, fs().available]).toEqual([false, false]);
    expect(dlopen).toHaveBeenCalledTimes(2);
  });

  it.each(['readConfinedFileAsync', 'listConfinedDirectory'] as const)(
    'offers no folder access without %s',
    (missing) => {
      install({ ...ownedChild, ...calls, [missing]: undefined });
      expect(windowsConfinedFs('win32', LOCAL)().available).toBe(false);
    },
  );

  it('is called as its own object, also from a network folder', async () => {
    const answer = (self: unknown, args: unknown[], value: object): object =>
      self === native && args.length === 3 ? value : { state: 'wrong' };
    const native = {
      ...ownedChild,
      readConfinedFile(...args: unknown[]): object {
        return answer(this, args, four);
      },
      readConfinedFileAsync(...args: unknown[]): Promise<object> {
        return Promise.resolve(answer(this, args, four));
      },
      listConfinedDirectory(...args: unknown[]): Promise<object> {
        return Promise.resolve(answer(this, args, listing()));
      },
    };
    install(native);
    const file = '\\\\server\\share\\cli\\core-owned-child.node';
    const reader = windowsW5ConfinedFileReader('win32', file)();
    expect(await reader?.read(ROOT, ['a'], 4)).toEqual(four);
    const fs = windowsConfinedFs('win32', file)();
    expect(await fs.readFile(ROOT, ['a'], 4)).toEqual(four);
    expect(await fs.listDirectory(ROOT, [], 4)).toEqual(listed);
  });
});
