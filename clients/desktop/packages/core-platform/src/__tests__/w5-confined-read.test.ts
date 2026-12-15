import type { ConfinedFsCalls } from '../supervision/owned-child';
import {
  createW5ConfinedFileReader,
  isConfinedComponent,
  isConfinedRequest,
  windowsW5ConfinedFileReader,
} from '../w5-confined-read';
import {
  asyncW5ConfinedFileReader,
  type ConfinedDirectoryListing,
  type ConfinedFileRead,
  type WindowsConfinedFs,
  createWindowsConfinedFs,
  windowsConfinedFs,
} from '../windows-confined-fs';

// The TS half of Windows W5 capture confinement (CAN-5202): what the addon's
// results may say, and when no reader exists. The native walk itself is
// exercised on Windows by w5-confined-read.windows.test.ts.

const IO = { state: 'unreadable', reason: 'io' };

describe('createW5ConfinedFileReader', () => {
  it.each<readonly [string, unknown, unknown]>([
    ['absent', { state: 'absent' }, { state: 'absent' }],
    ['too-large', { state: 'too-large' }, { state: 'too-large' }],
    ...(['root-unavailable', 'root-changed'] as const).map(
      (state) => [state, { state }, { state }] as const,
    ),
    ...(['unsafe-path', 'not-file', 'io'] as const).map(
      (reason) =>
        [
          `unreadable ${reason}`,
          { state: 'unreadable', reason },
          { state: 'unreadable', reason },
        ] as const,
    ),
    ['an unknown reason', { state: 'unreadable', reason: 'denied' }, IO],
    ['an unknown state', { state: 'present-ish' }, IO],
    ['present without bytes', { state: 'present' }, IO],
    ['present with text', { state: 'present', bytes: 'secret' }, IO],
    [
      'present beyond the allowed bytes',
      { state: 'present', bytes: Buffer.alloc(5) },
      IO,
    ],
    ['null', null, IO],
    ['a string', 'present', IO],
  ])('reads %s', async (_name, native, expected) => {
    const reader = createW5ConfinedFileReader(() => native);
    await expect(reader.read('C:\\root', ['index.json'], 4)).resolves.toEqual(
      expected,
    );
  });

  it('passes bytes within the bound through and the request as a fresh array', async () => {
    const bytes = Buffer.from('four');
    const calls: unknown[][] = [];
    const reader = createW5ConfinedFileReader((...args) => {
      calls.push(args);
      return { state: 'present', bytes };
    });
    const components = Object.freeze(['alpha', 'workspace.json']);
    await expect(reader.read('C:\\root', components, 4)).resolves.toEqual({
      state: 'present',
      bytes,
    });
    expect(calls).toEqual([['C:\\root', ['alpha', 'workspace.json'], 4]]);
    expect(calls[0]?.[1]).not.toBe(components);
  });

  it('reads a throwing addon call as io', async () => {
    const reader = createW5ConfinedFileReader(() => {
      throw Object.assign(new Error('invalid'), {
        code: 'ERR_CONFINED_READ_ARGUMENT',
      });
    });
    await expect(reader.read('C:\\root', ['index.json'], 4)).resolves.toEqual(
      IO,
    );
  });
});

// The names and path bound confined_read_win.c accepts (CAN-9905): any Win32
// name, Unicode included, at any depth within the NT path limit, but never
// one the addon would refuse or Win32 would re-interpret. A refused request
// reads as io without reaching the addon.
const REFUSED_NAMES = [
  '',
  '.',
  '..',
  'a\\b',
  'a/b',
  'a\0b',
  'a\u0001b',
  'a\u001fb',
  'index.json:stream',
  'index.json::$DATA',
  'C:',
  'a*b',
  'a?b',
  'a"b',
  'a<b',
  'a>b',
  'a|b',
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
];
const ACCEPTED_NAMES = [
  'index.json',
  '.gitignore',
  'Résumé final.json',
  'café',
  '日本語のファイル.txt',
  'emoji-\u{1f600}.md',
  ' leading space',
  'a b',
  'name..ext',
  'CONSOLE',
  'con-1',
  'nul_x',
  'COM10',
  'LPTX',
  'CONIN',
  'x'.repeat(255),
];

describe('confined request names', () => {
  it.each(REFUSED_NAMES)('refuses %j', (name) => {
    expect(isConfinedComponent(name)).toBe(false);
    expect(isConfinedRequest('C:\\root', ['alpha', name])).toBe(false);
  });

  it.each(ACCEPTED_NAMES)('accepts %j', (name) => {
    expect(isConfinedComponent(name)).toBe(true);
    expect(isConfinedRequest('C:\\root', ['alpha', name])).toBe(true);
  });

  it('bounds the whole path by the NT limit, not a component count', () => {
    const deep = Array.from({ length: 64 }, (_, at) => `level-${at}`);
    expect(isConfinedRequest('C:\\root', deep)).toBe(true);
    // 6 prefix + root + (name + separator) per component must stay < 32767.
    const root = 'C:\\root';
    const name = 'x'.repeat(254);
    const fits = Math.floor((32_766 - 6 - root.length) / 255);
    const within = Array.from({ length: fits }, () => name);
    expect(isConfinedRequest(root, within)).toBe(true);
    expect(isConfinedRequest(root, [...within, name])).toBe(false);
    expect(isConfinedRequest(root, [7])).toBe(false);
  });

  it('passes deep and Unicode paths to the addon and refuses the rest without calling it', async () => {
    const seen: unknown[][] = [];
    const bytes = Buffer.from('ok');
    const reader = createW5ConfinedFileReader((...args) => {
      seen.push(args);
      return { state: 'present', bytes };
    });
    const deep = [
      'a',
      'b',
      'c',
      'd',
      'e',
      'Résumé final',
      '日本語',
      'workspace.json',
    ];
    await expect(reader.read('C:\\root', deep, 4)).resolves.toEqual({
      state: 'present',
      bytes,
    });
    for (const name of REFUSED_NAMES)
      await expect(
        reader.read('C:\\root', ['alpha', name], 4),
      ).resolves.toEqual(IO);
    await expect(reader.read('C:\\root', [], 4)).resolves.toEqual(IO);
    expect(seen).toEqual([['C:\\root', deep, 4]]);
  });

  it('reads a malformed root or components as io, never a synchronous throw', async () => {
    const addon = jest.fn(() => ({ state: 'absent' }));
    const reader = createW5ConfinedFileReader(addon);
    const fs = createWindowsConfinedFs({
      list: () => Promise.resolve({ state: 'absent' }),
      read: () => Promise.resolve({ state: 'absent' }),
    });
    const root = 7 as unknown as string;
    const components = null as unknown as readonly string[];
    await expect(reader.read(root, ['index.json'], 4)).resolves.toEqual(IO);
    await expect(reader.read('C:\\root', components, 4)).resolves.toEqual(IO);
    await expect(fs.listDirectory(root, [], 4)).resolves.toEqual(IO);
    await expect(fs.readFile('C:\\root', components, 4)).resolves.toEqual(IO);
    expect(addon).not.toHaveBeenCalled();
  });

  it('refuses the same requests on the asynchronous calls without calling the addon', async () => {
    const seen: unknown[][] = [];
    const fs = createWindowsConfinedFs({
      list: (...args) => {
        seen.push(['list', ...args]);
        return Promise.resolve({ state: 'absent' });
      },
      read: (...args) => {
        seen.push(['read', ...args]);
        return Promise.resolve({ state: 'absent' });
      },
    });
    const deep = ['a', 'b', 'c', 'd', 'e', 'café', 'with space'];
    await expect(fs.listDirectory('C:\\root', deep, 4)).resolves.toEqual({
      state: 'absent',
    });
    await expect(fs.readFile('C:\\root', deep, 4)).resolves.toEqual({
      state: 'absent',
    });
    // The root itself may be listed, never read.
    await expect(fs.listDirectory('C:\\root', [], 4)).resolves.toEqual({
      state: 'absent',
    });
    await expect(fs.readFile('C:\\root', [], 4)).resolves.toEqual(IO);
    for (const name of REFUSED_NAMES) {
      await expect(
        fs.listDirectory('C:\\root', ['alpha', name], 4),
      ).resolves.toEqual(IO);
      await expect(
        fs.readFile('C:\\root', ['alpha', name], 4),
      ).resolves.toEqual(IO);
    }
    expect(seen).toEqual([
      ['list', 'C:\\root', deep, 4],
      ['read', 'C:\\root', deep, 4],
      ['list', 'C:\\root', [], 4],
    ]);
  });
});

// The Windows owned-child addon's other calls, which every load requires.
const OWNED_CHILD = Object.fromEntries(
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
);

describe('windowsW5ConfinedFileReader', () => {
  it.each([
    ['darwin', 'C:\\app\\resources\\cli\\core-owned-child.node'],
    ['linux', '/app/core-owned-child.node'],
    [null, 'C:\\app\\resources\\cli\\core-owned-child.node'],
    ['win32', undefined],
    ['win32', 'core-owned-child.node'],
    ['win32', '\\resources\\cli\\core-owned-child.node'],
    ['win32', '\\\\?\\C:\\app\\core-owned-child.node'],
  ] as const)(
    'has no reader on %s with addon %p, without loading anything',
    (os, nativePath) => {
      const dlopen = jest.spyOn(process, 'dlopen');
      try {
        expect(windowsW5ConfinedFileReader(os, nativePath)()).toBeNull();
        expect(dlopen).not.toHaveBeenCalled();
      } finally {
        dlopen.mockRestore();
      }
    },
  );

  it('loads the addon once and reports no reader when it fails to load', () => {
    const dlopen = jest.spyOn(process, 'dlopen').mockImplementation(() => {
      throw new Error('missing');
    });
    try {
      const source = windowsW5ConfinedFileReader(
        'win32',
        'C:\\missing\\core-owned-child.node',
      );
      expect(source()).toBeNull();
      expect(source()).toBeNull();
      expect(dlopen).toHaveBeenCalledTimes(1);
    } finally {
      dlopen.mockRestore();
    }
  });

  it('reports no reader for an addon without readConfinedFile', () => {
    const dlopen = jest
      .spyOn(process, 'dlopen')
      .mockImplementation((module: object) => {
        Reflect.set(module, 'exports', {
          ...OWNED_CHILD,
          setExecutionState: () => true,
        });
      });
    try {
      expect(
        windowsW5ConfinedFileReader(
          'win32',
          'C:\\app\\resources\\cli\\core-owned-child.node',
        )(),
      ).toBeNull();
    } finally {
      dlopen.mockRestore();
    }
  });

  it('reports no reader for an addon that is not the owned-child addon', () => {
    const dlopen = jest
      .spyOn(process, 'dlopen')
      .mockImplementation((module: object) => {
        Reflect.set(module, 'exports', {
          readConfinedFile: () => ({ state: 'absent' }),
        });
      });
    try {
      expect(
        windowsW5ConfinedFileReader(
          'win32',
          'C:\\app\\resources\\cli\\core-owned-child.node',
        )(),
      ).toBeNull();
    } finally {
      dlopen.mockRestore();
    }
  });

  it('calls the loaded addon with its own exports as the receiver', async () => {
    const native = {
      ...OWNED_CHILD,
      readConfinedFile(this: unknown, ...args: unknown[]): unknown {
        return this === native && args.length === 3
          ? { state: 'absent' }
          : { state: 'wrong' };
      },
    };
    const dlopen = jest
      .spyOn(process, 'dlopen')
      .mockImplementation((module: object) => {
        Reflect.set(module, 'exports', native);
      });
    try {
      const source = windowsW5ConfinedFileReader(
        'win32',
        '\\\\server\\share\\cli\\core-owned-child.node',
      );
      const reader = source();
      expect(reader).not.toBeNull();
      expect(source()).toBe(reader);
      await expect(
        reader?.read('C:\\root', ['index.json'], 1),
      ).resolves.toEqual({ state: 'absent' });
    } finally {
      dlopen.mockRestore();
    }
  });
});

// CAN-9905: the asynchronous listing and read the worktree residue report
// uses on Windows. The native walk is exercised by
// w5-confined-read.windows.test.ts.
describe('createWindowsConfinedFs', () => {
  const calls = (
    list: ConfinedFsCalls['list'],
    read: ConfinedFsCalls['read'] = () => Promise.resolve({ state: 'absent' }),
  ): ConfinedFsCalls => ({ list, read });
  const entry = (name: string, kind = 'file', size = 0): unknown => ({
    name,
    kind,
    size,
  });
  // The listed handle's identity and the one its name binds to afterwards.
  const bound = {
    identity: Buffer.from('dir-1'),
    boundIdentity: Buffer.from('dir-1'),
  };

  it('is unavailable on every call without the addon', async () => {
    const fs = createWindowsConfinedFs(null);
    expect(fs.available).toBe(false);
    await expect(fs.listDirectory('C:\\root', [], 4)).resolves.toEqual({
      state: 'unavailable',
    });
    await expect(fs.readFile('C:\\root', ['a'], 4)).resolves.toEqual({
      state: 'unavailable',
    });
  });

  it.each<readonly [string, unknown, unknown]>([
    [
      'a listing within the limit',
      {
        ...bound,
        state: 'listed',
        entries: [
          entry('alpha', 'directory'),
          entry('index.json', 'file', 6),
          entry('link', 'reparse'),
        ],
        truncated: true,
      },
      {
        state: 'listed',
        entries: [
          { name: 'alpha', kind: 'directory', size: 0 },
          { name: 'index.json', kind: 'file', size: 6 },
          { name: 'link', kind: 'reparse', size: 0 },
        ],
        truncated: true,
      },
    ],
    [
      'an empty listing',
      { ...bound, state: 'listed', entries: [], truncated: false },
      { state: 'listed', entries: [], truncated: false },
    ],
    ...(['absent', 'root-unavailable', 'root-changed'] as const).map(
      (state) => [state, { state }, { state }] as const,
    ),
    ...(['unsafe-path', 'not-directory', 'io'] as const).map(
      (reason) =>
        [
          `unreadable ${reason}`,
          { state: 'unreadable', reason },
          { state: 'unreadable', reason },
        ] as const,
    ),
    ['an unknown reason', { state: 'unreadable', reason: 'not-file' }, 'io'],
    ['an unknown state', { state: 'present' }, 'io'],
    [
      'more entries than the limit',
      {
        ...bound,
        state: 'listed',
        entries: [entry('a'), entry('b'), entry('c'), entry('d'), entry('e')],
        truncated: false,
      },
      'io',
    ],
    ['no truncation flag', { ...bound, state: 'listed', entries: [] }, 'io'],
    [
      'entries that are not an array',
      { ...bound, state: 'listed', entries: {}, truncated: false },
      'io',
    ],
    ...[
      entry(''),
      entry('.'),
      entry('..'),
      entry('a\\b'),
      entry('a/b'),
      entry('a\0b'),
      entry('x'.repeat(256)),
      entry('a', 'symlink'),
      entry('a', 'file', -1),
      entry('a', 'file', 1.5),
      entry('a', 'file', Number.MAX_SAFE_INTEGER + 1),
      { name: 7, kind: 'file', size: 0 },
      null,
    ].map(
      (bad) =>
        [
          `an entry ${JSON.stringify(bad)}`,
          {
            ...bound,
            state: 'listed',
            entries: [entry('ok'), bad],
            truncated: false,
          },
          'io',
        ] as const,
    ),
    ['null', null, 'io'],
  ])('lists %s', async (_name, native, expected) => {
    const fs = createWindowsConfinedFs(calls(() => Promise.resolve(native)));
    expect(fs.available).toBe(true);
    await expect(fs.listDirectory('C:\\root', ['alpha'], 4)).resolves.toEqual(
      expected === 'io' ? { state: 'unreadable', reason: 'io' } : expected,
    );
  });

  it('reads a rejected or throwing call as io', async () => {
    const rejected = createWindowsConfinedFs({
      list: () => Promise.reject(new Error('cancelled')),
      read: () => Promise.reject(new Error('cancelled')),
    });
    const throwing = createWindowsConfinedFs({
      list: () => {
        throw Object.assign(new Error('invalid'), {
          code: 'ERR_CONFINED_LIST_ARGUMENT',
        });
      },
      read: () => {
        throw Object.assign(new Error('invalid'), {
          code: 'ERR_CONFINED_READ_ARGUMENT',
        });
      },
    });
    for (const fs of [rejected, throwing]) {
      await expect(fs.listDirectory('C:\\root', ['alpha'], 4)).resolves.toEqual(
        {
          state: 'unreadable',
          reason: 'io',
        },
      );
      await expect(fs.readFile('C:\\root', ['alpha'], 4)).resolves.toEqual({
        state: 'unreadable',
        reason: 'io',
      });
    }
  });

  it('checks reads as the synchronous reader does, including the byte bound', async () => {
    const bytes = Buffer.from('four');
    const fs = createWindowsConfinedFs(
      calls(
        () => Promise.resolve(null),
        () => Promise.resolve({ state: 'present', bytes }),
      ),
    );
    await expect(fs.readFile('C:\\root', ['a'], 4)).resolves.toEqual({
      state: 'present',
      bytes,
    });
    await expect(fs.readFile('C:\\root', ['a'], 3)).resolves.toEqual({
      state: 'unreadable',
      reason: 'io',
    });
  });

  it('passes each request as a fresh array', async () => {
    const seen: unknown[][] = [];
    const fs = createWindowsConfinedFs({
      list: (...args) => {
        seen.push(args);
        return Promise.resolve({ state: 'absent' });
      },
      read: (...args) => {
        seen.push(args);
        return Promise.resolve({ state: 'absent' });
      },
    });
    const components = Object.freeze(['alpha', 'beta']);
    await fs.listDirectory('C:\\root', components, 9);
    await fs.readFile('C:\\root', components, 8);
    expect(seen).toEqual([
      ['C:\\root', ['alpha', 'beta'], 9],
      ['C:\\root', ['alpha', 'beta'], 8],
    ]);
    expect(seen[0]?.[1]).not.toBe(components);
    expect(seen[1]?.[1]).not.toBe(components);
  });
});

describe('a listing taken while its directory is swapped (CAN-9905)', () => {
  // A fake addon over an in-memory tree, shaped as listConfinedDirectory
  // runs: it opens the directory by name, then `between` runs (the swap
  // seam, where the Windows race lands), then it enumerates the directory it
  // opened (never the name) and reports that handle's identity, taken before
  // enumeration, beside the identity the name binds to afterwards.
  interface Directory {
    readonly id: string;
    readonly names: readonly string[];
  }
  type Tree = Map<string, Directory>;
  const real: Directory = { id: 'real', names: ['workspace.json'] };
  const tree = (alpha: Directory): Tree =>
    new Map([
      ['', { id: 'root', names: ['alpha'] }],
      ['alpha', alpha],
    ]);
  const swapped = (
    state: Tree,
    between: (tree: Tree) => void,
  ): WindowsConfinedFs =>
    createWindowsConfinedFs({
      list: (_root, components) => {
        const key = components.join('/');
        const opened = state.get(key);
        if (!opened) return Promise.resolve({ state: 'absent' });
        between(state);
        const bound = state.get(key);
        return Promise.resolve({
          state: 'listed',
          entries: opened.names.map((name) => ({
            name,
            kind: 'file',
            size: 6,
          })),
          truncated: false,
          identity: Buffer.from(opened.id),
          boundIdentity: Buffer.from(bound?.id ?? ''),
        });
      },
      read: () => Promise.resolve({ state: 'absent' }),
    });
  const UNSAFE = { state: 'unreadable', reason: 'unsafe-path' };

  it('refuses the empty directory a junction swap leaves behind, once its name binds elsewhere', async () => {
    // Node makes a junction as an empty directory it then turns into a
    // reparse point; the listing opened that directory, the racer's
    // exclusive open failed against it, and the racer removed it and put
    // the real directory back while it was enumerated.
    const fs = swapped(tree({ id: 'transient', names: [] }), (state) => {
      state.set('alpha', real);
    });
    await expect(fs.listDirectory('C:\\root', ['alpha'], 16)).resolves.toEqual(
      UNSAFE,
    );
  });

  it('refuses a listed directory whose name became a junction mid-listing', async () => {
    const fs = swapped(tree(real), (state) => {
      state.set('alpha', { id: 'junction', names: ['outside-only'] });
    });
    await expect(fs.listDirectory('C:\\root', ['alpha'], 16)).resolves.toEqual(
      UNSAFE,
    );
  });

  it('refuses a listed directory whose name was removed and made again mid-listing', async () => {
    // A name that no longer opens at all is refused by the addon itself.
    const fs = swapped(tree(real), (state) => {
      state.set('alpha', { id: 'recreated', names: [] });
    });
    await expect(fs.listDirectory('C:\\root', ['alpha'], 16)).resolves.toEqual(
      UNSAFE,
    );
  });

  it('reads a swapped root as root-changed', async () => {
    const fs = swapped(tree(real), (state) => {
      state.set('', { id: 'decoy', names: ['decoy-only'] });
    });
    await expect(fs.listDirectory('C:\\root', [], 16)).resolves.toEqual({
      state: 'root-changed',
    });
  });

  it('lists a directory whose name still binds to the handle it enumerated', async () => {
    const fs = swapped(tree(real), () => undefined);
    await expect(fs.listDirectory('C:\\root', ['alpha'], 16)).resolves.toEqual({
      state: 'listed',
      entries: [{ name: 'workspace.json', kind: 'file', size: 6 }],
      truncated: false,
    });
  });

  it.each<readonly [string, Record<string, unknown>]>([
    ['no identities', {}],
    ['no bound identity', { identity: Buffer.from('a') }],
    ['no handle identity', { boundIdentity: Buffer.from('a') }],
    [
      'empty identities',
      { identity: Buffer.alloc(0), boundIdentity: Buffer.alloc(0) },
    ],
    ['string identities', { identity: 'a', boundIdentity: 'a' }],
  ])('reads a listing with %s as io', async (_name, identities) => {
    const fs = createWindowsConfinedFs({
      list: () =>
        Promise.resolve({
          state: 'listed',
          entries: [],
          truncated: false,
          ...identities,
        }),
      read: () => Promise.resolve({ state: 'absent' }),
    });
    await expect(fs.listDirectory('C:\\root', ['alpha'], 16)).resolves.toEqual(
      IO,
    );
  });
});

describe('windowsConfinedFs', () => {
  const withAddon = (exports: unknown): jest.SpyInstance =>
    jest.spyOn(process, 'dlopen').mockImplementation((module: object) => {
      Reflect.set(module, 'exports', exports);
    });

  it.each([
    ['darwin', 'C:\\app\\resources\\cli\\core-owned-child.node'],
    ['linux', '/app/core-owned-child.node'],
    [null, 'C:\\app\\resources\\cli\\core-owned-child.node'],
    ['win32', undefined],
    ['win32', 'core-owned-child.node'],
  ] as const)(
    'is unavailable on %s with addon %p, without loading anything',
    async (os, nativePath) => {
      const dlopen = jest.spyOn(process, 'dlopen');
      try {
        const fs = windowsConfinedFs(os, nativePath)();
        expect(fs.available).toBe(false);
        await expect(fs.listDirectory('C:\\root', [], 1)).resolves.toEqual({
          state: 'unavailable',
        });
        expect(dlopen).not.toHaveBeenCalled();
      } finally {
        dlopen.mockRestore();
      }
    },
  );

  it('loads once and is unavailable when the addon fails to load', () => {
    const dlopen = jest.spyOn(process, 'dlopen').mockImplementation(() => {
      throw new Error('missing');
    });
    try {
      const source = windowsConfinedFs(
        'win32',
        'C:\\missing\\core-owned-child.node',
      );
      expect(source().available).toBe(false);
      expect(source().available).toBe(false);
      expect(dlopen).toHaveBeenCalledTimes(1);
    } finally {
      dlopen.mockRestore();
    }
  });

  it.each([
    ['only the synchronous read', { readConfinedFile: (): null => null }],
    [
      'no listing',
      { readConfinedFileAsync: (): Promise<null> => Promise.resolve(null) },
    ],
    [
      'no asynchronous read',
      { listConfinedDirectory: (): Promise<null> => Promise.resolve(null) },
    ],
  ])('is unavailable for an addon with %s', (_name, calls) => {
    const dlopen = withAddon({
      ...OWNED_CHILD,
      setExecutionState: () => true,
      ...calls,
    });
    try {
      expect(
        windowsConfinedFs(
          'win32',
          'C:\\app\\resources\\cli\\core-owned-child.node',
        )().available,
      ).toBe(false);
    } finally {
      dlopen.mockRestore();
    }
  });

  it('is unavailable for an addon that is not the owned-child addon', () => {
    const dlopen = withAddon({
      listConfinedDirectory: () => Promise.resolve({ state: 'absent' }),
      readConfinedFileAsync: () => Promise.resolve({ state: 'absent' }),
    });
    try {
      expect(
        windowsConfinedFs(
          'win32',
          'C:\\app\\resources\\cli\\core-owned-child.node',
        )().available,
      ).toBe(false);
    } finally {
      dlopen.mockRestore();
    }
  });

  it('calls the loaded addon with its own exports as the receiver', async () => {
    const native = {
      ...OWNED_CHILD,
      listConfinedDirectory(this: unknown, ...args: unknown[]): unknown {
        return Promise.resolve(
          this === native && args.length === 3
            ? {
                state: 'listed',
                entries: [],
                truncated: false,
                identity: Buffer.from('root'),
                boundIdentity: Buffer.from('root'),
              }
            : { state: 'wrong' },
        );
      },
      readConfinedFileAsync(this: unknown, ...args: unknown[]): unknown {
        return Promise.resolve(
          this === native && args.length === 3
            ? { state: 'absent' }
            : { state: 'wrong' },
        );
      },
    };
    const dlopen = withAddon(native);
    try {
      const source = windowsConfinedFs(
        'win32',
        '\\\\server\\share\\cli\\core-owned-child.node',
      );
      const fs = source();
      expect(fs.available).toBe(true);
      expect(source()).toBe(fs);
      await expect(fs.listDirectory('C:\\root', [], 1)).resolves.toEqual({
        state: 'listed',
        entries: [],
        truncated: false,
      });
      await expect(fs.readFile('C:\\root', ['a'], 1)).resolves.toEqual({
        state: 'absent',
      });
    } finally {
      dlopen.mockRestore();
    }
  });
});

describe('asyncW5ConfinedFileReader', () => {
  it('is null while the calls are unavailable', () => {
    const source = asyncW5ConfinedFileReader(() =>
      createWindowsConfinedFs(null),
    );
    expect(source()).toBeNull();
  });

  it('reads through the asynchronous call, which stays pending off the caller thread', async () => {
    const bytes = Buffer.from('four');
    let release: (value: unknown) => void = () => undefined;
    const seen: unknown[][] = [];
    const fs = createWindowsConfinedFs({
      list: () => Promise.resolve({ state: 'absent' }),
      read: (...args) => {
        seen.push(args);
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });
    const source = asyncW5ConfinedFileReader(() => fs);
    const reader = source();
    if (reader === null) throw new Error('expected a reader');
    expect(source()).toBe(reader);
    let settled = false;
    const read = reader.read('C:\\root', ['a', 'b'], 4).then((value) => {
      settled = true;
      return value;
    });
    // The call is not made synchronously and the read stays pending while
    // the caller's own timers keep running.
    expect(seen).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen).toEqual([['C:\\root', ['a', 'b'], 4]]);
    expect(settled).toBe(false);
    release({ state: 'present', bytes });
    await expect(read).resolves.toEqual({ state: 'present', bytes });
  });

  it('reads an unavailable or failing call as io', async () => {
    const unavailable = asyncW5ConfinedFileReader(() => ({
      available: true,
      listDirectory: (): Promise<ConfinedDirectoryListing> =>
        Promise.resolve({ state: 'unavailable' }),
      readFile: (): Promise<ConfinedFileRead> =>
        Promise.resolve({ state: 'unavailable' }),
      readWindow: (): ReturnType<WindowsConfinedFs['readWindow']> =>
        Promise.resolve({ state: 'unavailable' }),
    }))();
    if (unavailable === null) throw new Error('expected a reader');
    await expect(unavailable.read('C:\\root', ['a'], 4)).resolves.toEqual(IO);
    const rejected = asyncW5ConfinedFileReader(() =>
      createWindowsConfinedFs({
        list: () => Promise.reject(new Error('cancelled')),
        read: () => Promise.reject(new Error('cancelled')),
      }),
    )();
    if (rejected === null) throw new Error('expected a reader');
    await expect(rejected.read('C:\\root', ['a'], 4)).resolves.toEqual(IO);
  });
});
