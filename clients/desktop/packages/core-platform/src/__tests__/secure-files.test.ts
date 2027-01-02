import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type * as Runtime from '@canopy/core-runtime';
import {
  createSecureFileServices as create,
  type SecureFileServiceOptions,
} from '../secure-files';
import { errorCode } from '../secure-files/shared';
import type { SecureFileOperations } from '../secure-files/rename';

type Operations = NonNullable<SecureFileServiceOptions['operations']>;
const posixIt = process.platform === 'win32' ? it.skip : it;
const wait = { delay: (): Promise<void> => Promise.resolve() };
const retry = { attempts: 3, ...wait };
const RENAMED = { kind: 'renamed', sourceState: 'removed' };
const CHANGED = { ...RENAMED, sourceState: 'changed-or-absent' };
const MODES = ['replace', 'no-replace'] as const;
const fsError = (code: string): Error =>
  Object.assign(new Error(code), { code });
const fails = (code: string): jest.Mock<Promise<void>, []> =>
  jest.fn((): Promise<void> => Promise.reject(fsError(code)));
const codeOf = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => 'resolved',
    (e: unknown) => errorCode(e) ?? e,
  );

let dir = '';
let from = '';
let to = '';
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'secure-files-'));
  [from, to] = [path.join(dir, 'from'), path.join(dir, 'to')];
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

async function make(
  name: string,
  mode = 0o600,
  data: string | null = name,
): Promise<string> {
  const target = path.join(dir, name);
  await (data === null ? fs.mkdir(target) : fs.writeFile(target, data));
  await fs.chmod(target, mode);
  return target;
}
const modeOf = async (target: string): Promise<number> =>
  (await fs.stat(target)).mode & 0o7777;
const read = (target: string): Promise<string | null> =>
  fs.readFile(target, 'utf8').catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  });
const contents = (): Promise<(string | null)[]> =>
  Promise.all([read(from), read(to)]);

describe('private file permissions on POSIX', () => {
  const services = create(process.platform === 'darwin' ? 'darwin' : 'linux');
  const states = (
    requests: Partial<Runtime.PlatformPermissionRequest>[],
    own = services,
  ): Promise<string[]> =>
    Promise.all(
      requests.map(async (request) => {
        const result = await own.permissions({
          kind: 'file',
          mode: 'owner-only',
          action: 'verify',
          path: dir,
          ...request,
        });
        return result.state;
      }),
    );
  const insecure = (count: number): string[] =>
    Array<string>(count).fill('insecure');

  posixIt('accepts only exact owner modes', async () => {
    const [exe, kind] = [{ mode: 'owner-executable' }, 'directory'] as const;
    const foreignTrustees = 'accept';
    expect(services.permissionModel).toBe('posix-mode');
    expect(
      await states([
        { path: await make('a', 0o600) },
        { path: await make('b', 0o700), ...exe },
        { path: await make('c', 0o700, null), kind },
        { path: await make('d', 0o644), foreignTrustees },
        { path: await make('e', 0o600), ...exe },
        { path: await make('f', 0o4600) },
        { path: await make('g', 0o750, null), kind, foreignTrustees },
      ]),
    ).toEqual(['private', 'private', 'private', ...insecure(4)]);
  });

  posixIt('refuses links, wrong kinds and missing paths', async () => {
    const real = await make('real');
    const alias = path.join(dir, 'alias');
    await fs.symlink(real, alias);
    const linked = await make('linked', 0o644);
    await fs.link(linked, path.join(dir, 'second'));
    for (const action of ['verify', 'restrict'] as const)
      expect(
        await states([
          { path: alias, action },
          { path: linked, action },
          { path: dir, action },
          { path: real, action, kind: 'directory' },
          { path: '/dev/null', action },
          { path: path.join(dir, 'none'), action },
        ]),
      ).toEqual([...insecure(5), 'unverifiable']);
    expect([await modeOf(linked), await modeOf(real)]).toEqual([0o644, 0o600]);
  });

  posixIt('restricts owned nodes, never another or unknown owner', async () => {
    const [file, sub] = [await make('a', 0o4755), await make('b', 0o777, null)];
    const action = 'restrict';
    expect(
      await states([
        { path: file, action },
        { path: sub, action, kind: 'directory', foreignTrustees: 'accept' },
      ]),
    ).toEqual(['private', 'private']);
    expect([await modeOf(file), await modeOf(sub)]).toEqual([0o600, 0o700]);
    const loose = await make('c', 0o644);
    const { uid } = await fs.stat(loose);
    for (const [getuid, state] of [
      [(): number => uid + 1, 'insecure'],
      [(): undefined => undefined, 'unverifiable'],
    ] as const)
      expect(
        await states([{ path: loose, action }], create('linux', { getuid })),
      ).toEqual([state]);
    expect(await modeOf(loose)).toBe(0o644);
  });
});

describe('renaming a file', () => {
  const services = create('linux');

  it('replaces, or publishes without replacing on collision', async () => {
    await make('from', 0o600, 'new');
    await make('to');
    expect(await services.rename({ from, to, mode: 'replace' })).toEqual(
      RENAMED,
    );
    expect(await contents()).toEqual([null, 'new']);
    await make('from', 0o600, 'newer');
    expect(await services.rename({ from, to, mode: 'no-replace' })).toEqual({
      kind: 'exists',
    });
    expect(await contents()).toEqual(['newer', 'new']);
    await fs.unlink(to);
    expect(await services.rename({ from, to, mode: 'no-replace' })).toEqual(
      RENAMED,
    );
    expect(await contents()).toEqual([null, 'newer']);
    expect(
      await services.rename({ from: to, to, mode: 'replace' }),
    ).toMatchObject({ sourceState: 'retained' });
    expect(await read(to)).toBe('newer');
  });

  it.each(MODES)('takes only an unshared regular file to %s', async (mode) => {
    await make('from');
    const linked = path.join(dir, 'linked');
    await fs.link(from, linked);
    if (mode === 'replace') await make('to');
    const before = await contents();
    const requests = [
      { from, to },
      { from: dir, to },
    ];
    if (process.platform !== 'win32') {
      const alias = path.join(dir, 'alias');
      await fs.symlink(await make('real'), alias);
      requests.push({ from: alias, to });
    }
    for (const request of requests)
      expect(await codeOf(services.rename({ ...request, mode }))).toBe(
        'not_regular_file',
      );
    expect(await contents()).toEqual(before);
    if (mode === 'no-replace') return;
    const single = await make('single');
    expect(await codeOf(services.rename({ from: single, to: dir, mode }))).toBe(
      'not_regular_file',
    );
    expect(await read(single)).toBe('single');
  });

  it.each<[(typeof MODES)[number], string | null]>([
    ['replace', 'replacement'],
    ['replace', null],
    ['no-replace', 'replacement'],
  ])(
    'does not retry a locked %s once the source became %j',
    async (mode, now) => {
      await make('from');
      if (mode === 'replace') await make('to');
      const publish = jest.fn(async (): Promise<void> => {
        if (now === null) await fs.unlink(from);
        else await fs.rename(await make('replacement'), from);
        throw fsError('EBUSY');
      });
      const windows = create('win32', {
        operations: { rename: publish, link: publish },
        retry,
      });
      expect(await codeOf(windows.rename({ from, to, mode }))).toBe(
        'source_changed',
      );
      expect(publish).toHaveBeenCalledTimes(1);
      expect(await contents()).toEqual([now, mode === 'replace' ? 'to' : null]);
    },
  );

  const swapSource = async (): Promise<void> =>
    fs.rename(await make('replacement'), from);
  const thenBusy = (change: () => Promise<unknown>): Operations => ({
    unlink: jest.fn(fs.unlink).mockImplementationOnce(async () => {
      await change();
      throw fsError('EBUSY');
    }),
  });
  const afterLink = (change: () => Promise<unknown>): Operations => ({
    link: async (a, b) => {
      await fs.link(a, b);
      await change();
    },
  });
  it.each<
    [string, (typeof MODES)[number], () => Operations, object, string | null]
  >([
    [
      'recreated during a replace',
      'replace',
      (): Operations => ({
        rename: async (a, b): Promise<void> => {
          await fs.rename(a, b);
          await make('from', 0o600, 'replacement');
        },
      }),
      CHANGED,
      'replacement',
    ],
    [
      'gone after publication',
      'no-replace',
      (): Partial<SecureFileOperations> => afterLink(() => fs.unlink(from)),
      CHANGED,
      null,
    ],
    [
      'replaced after publication',
      'no-replace',
      (): Partial<SecureFileOperations> => afterLink(swapSource),
      CHANGED,
      'replacement',
    ],
    [
      'replaced during clean-up',
      'no-replace',
      (): Partial<SecureFileOperations> => thenBusy(swapSource),
      CHANGED,
      'replacement',
    ],
    [
      'locked throughout clean-up',
      'no-replace',
      (): Operations => ({ unlink: fails('EBUSY') }),
      { ...RENAMED, sourceState: 'retained' },
      'from',
    ],
    [
      'locked for a moment',
      'no-replace',
      (): Partial<SecureFileOperations> => thenBusy(() => Promise.resolve()),
      RENAMED,
      null,
    ],
  ])(
    'reports a source %s and never deletes another file',
    async (...[, mode, operations, expected, left]) => {
      await make('from');
      const own = create('win32', { operations: operations(), retry });
      expect(await own.rename({ from, to, mode })).toEqual(expected);
      expect(await contents()).toEqual([left, 'from']);
    },
  );

  (process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it)(
    'reports unknown when source identity cannot be read after failed clean-up',
    async () => {
      await make('from');
      const own = create('linux', {
        operations: thenBusy(() => fs.chmod(dir, 0)),
      });
      try {
        expect(await own.rename({ from, to, mode: 'no-replace' })).toEqual({
          ...RENAMED,
          sourceState: 'unknown',
        });
      } finally {
        await fs.chmod(dir, 0o700);
      }
      expect(await contents()).toEqual(['from', 'from']);
    },
  );

  it.each(['source', 'target'])(
    'preserves a %s swapped while publishing',
    async (swapped) => {
      await make('from');
      const link = async (a: string, b: string): Promise<void> => {
        if (swapped === 'target') await fs.link(a, b);
        await fs.rename(
          await make('replacement'),
          swapped === 'source' ? a : b,
        );
        if (swapped === 'source') await fs.link(a, b);
      };
      const own = create('linux', { operations: { link } });
      expect(await codeOf(own.rename({ from, to, mode: 'no-replace' }))).toBe(
        'source_changed',
      );
      expect(await contents()).toEqual(
        swapped === 'source' ? ['replacement', null] : ['from', 'replacement'],
      );
    },
  );

  it.each([
    ['linux', 'EPERM'],
    ['linux', 'ENOTSUP'],
    ['win32', 'EXDEV'],
  ] as const)(
    'on %s fails closed when hard links report %s',
    async (os, code) => {
      await make('from');
      const link = fails(code);
      const own = create(os, { operations: { link }, retry: wait });
      expect(await codeOf(own.rename({ from, to, mode: 'no-replace' }))).toBe(
        'hard_links_unsupported',
      );
      expect(link).toHaveBeenCalledTimes(1);
      expect(await contents()).toEqual(['from', null]);
    },
  );

  it('retries Windows lock errors within a bounded budget only', async () => {
    await make('from');
    await make('to');
    for (const [os, code, calls] of [
      ['win32', 'EPERM', 10],
      ['win32', 'EXDEV', 1],
      ['darwin', 'EBUSY', 1],
    ] as const) {
      const rename = fails(code);
      const stuck = create(os, { operations: { rename }, retry: wait });
      expect(await codeOf(stuck.rename({ from, to, mode: 'replace' }))).toBe(
        code,
      );
      expect(rename).toHaveBeenCalledTimes(calls);
    }
    expect(await contents()).toEqual(['from', 'to']);
    const rename = jest
      .fn(fs.rename)
      .mockRejectedValueOnce(fsError('EBUSY'))
      .mockRejectedValueOnce(fsError('EACCES'));
    const windows = create('win32', { operations: { rename }, retry });
    await windows.rename({ from, to, mode: 'replace' });
    expect(await contents()).toEqual([null, 'from']);
  });
});

describe('flushing a directory', () => {
  posixIt('flushes a real directory and reports a missing one', async () => {
    const services = create('linux');
    expect(await services.syncDirectory(dir)).toBe('flushed');
    const missing = services.syncDirectory(path.join(dir, 'none'));
    expect(await codeOf(missing)).toBe('ENOENT');
  });

  const windowsIt = process.platform === 'win32' ? it : it.skip;
  windowsIt('flushes a real Windows directory read-write', async () => {
    const services = create('win32');
    await make('child');
    await fs.rename(path.join(dir, 'child'), path.join(dir, 'renamed'));
    expect(await services.syncDirectory(dir)).toBe('flushed');
    const missing = services.syncDirectory(path.join(dir, 'none'));
    expect(await codeOf(missing)).toBe('ENOENT');
  });

  it.each(['darwin', 'win32'] as const)(
    'reports a failed flush on %s and closes the directory',
    async (os) => {
      const close = jest.fn(() => Promise.resolve());
      const openDirectory = (): Promise<{
        sync(): Promise<void>;
        close(): Promise<void>;
      }> => Promise.resolve({ sync: fails('EIO'), close });
      const services = create(os, { operations: { openDirectory } });
      const failure = { name: 'DirectoryFlushError', stage: 'flush' };
      await expect(services.syncDirectory(dir)).rejects.toMatchObject({
        ...failure,
        code: 'EIO',
      });
      expect(close).toHaveBeenCalledTimes(1);
      close.mockRejectedValueOnce(fsError('EBADF'));
      expect(await codeOf(services.syncDirectory(dir))).toBe('EIO');
    },
  );
});
