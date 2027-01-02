import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import syncFs, { promises as fs } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  assertBuildStorageStartup,
  assertDaemonSecureStorageReady,
} from '@canopy/core-runtime/node/build-storage-startup';
import {
  historicalSecureDataDir,
  resolveBuildStoragePaths,
} from '@canopy/core-runtime/node/secure-data-dir';
import canopy from '../../../../brands/canopy/brand.json';
import unstoppable from '../../../../brands/unstoppable-code/brand.json';
import {
  assertHostBuildStorageStartup,
  assertOwnedStorageDirectory,
  assertSecureStorageDaemonStopped,
  canonicalStoragePath,
  installInternalRootStartupReader,
  onInternalRootTrusteesAccepted,
  readInternalRootStartup,
  storagePathPresent,
} from '../build-storage-startup';
import { createPlatformEndpointServices } from '../endpoints';
import { hostPlatformOperatingSystem } from '../platform-services';
import { relocateSecureStorage } from '../secure-storage-relocation';
import { observeStoragePathSync } from '../storage-path-observation';

const windows = process.platform === 'win32';
const posixIt = windows ? it.skip : it;
const linkType = windows ? 'junction' : 'dir';
const SELF = 'S-1-5-21-1';
const acl = (path: string, change: object = {}): string =>
  JSON.stringify({
    user: SELF,
    owner: SELF,
    reparse: false,
    directory: !/\.(json|tmp)$/.test(path),
    dacl: true,
    aces: [{ type: 0, sid: SELF }],
    ...change,
  });

const homeKeys = ['HOME', 'USERPROFILE'] as const;
const priorHome = homeKeys.map((key) => process.env[key]);
let home = '';
beforeEach(async () => {
  const temporary = await fs.realpath(tmpdir());
  const short = windows || Buffer.byteLength(temporary) < 60;
  const parent = short ? temporary : await fs.realpath('/tmp');
  home = await fs.mkdtemp(join(parent, 'secure-move-'));
  for (const key of homeKeys) process.env[key] = home;
  installInternalRootStartupReader((options) =>
    readInternalRootStartup({ observation: observe(), ...options }),
  );
});
afterEach(async () => {
  jest.restoreAllMocks();
  installInternalRootStartupReader(readInternalRootStartup);
  homeKeys.forEach((key, index) => {
    const value = priorHome[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  await fs.rm(home, { recursive: true, force: true });
});

const observe = (
  os: PlatformOperatingSystem | null = hostPlatformOperatingSystem(),
  readWindowsAcl: (path: string) => string = acl,
): NonNullable<
  Parameters<typeof readInternalRootStartup>[0]['observation']
> => ({ os, getuid: () => process.getuid?.(), readWindowsAcl });

async function folder(name: string, file?: string): Promise<string> {
  const path = join(home, name);
  await fs.mkdir(path, { recursive: true, mode: 0o700 });
  if (file) await fs.writeFile(join(path, file), file, { mode: 0o600 });
  return path;
}

describe('moving secure storage into its build folder', () => {
  const old = (): string => join(home, '.canopy-rc-secure');
  const root = (): string => join(home, '.canopy-rc');
  const move = (
    assertCold = (): Promise<void> => Promise.resolve(),
  ): ReturnType<typeof relocateSecureStorage> =>
    relocateSecureStorage({ historical: old(), dataRoot: root(), assertCold });

  it.each(
    [canopy, unstoppable].flatMap((brand) =>
      (['stable', 'internal', 'rc', 'dev'] as const).map(
        (build) => [brand.id, build, brand] as const,
      ),
    ),
  )('%s %s keeps every file intact', async (_id, build, brand) => {
    const identity = { brandId: brand.id, build };
    const paths = resolveBuildStoragePaths({ home, brand, identity });
    const names = brand.storage.secureDataDirNames;
    const historical = historicalSecureDataDir(home, names, build);
    await fs.mkdir(join(historical, 'vault'), { recursive: true });
    const other = await folder('.other-build-secure', 'keep');
    const members = ['', '-wal', '-shm', '-journal'].map(
      (suffix) => `vault/vault.sqlite${suffix}`,
    );
    const saved = await Promise.all(
      ['github-pat.enc', ...members].map(async (name) => {
        const bytes = randomBytes(64);
        await fs.writeFile(join(historical, name), bytes, { mode: 0o600 });
        return { name, bytes, stat: await fs.stat(join(historical, name)) };
      }),
    );
    const again = (): ReturnType<typeof relocateSecureStorage> =>
      relocateSecureStorage({
        historical,
        dataRoot: paths.dataRoot,
        assertCold: () => Promise.resolve(),
      });
    expect([await again(), await again()]).toEqual(['moved', 'current']);
    for (const { name, bytes, stat } of saved) {
      const moved = join(paths.secureDataRoot, name);
      expect(await fs.readFile(moved)).toEqual(bytes);
      expect(await fs.stat(moved)).toMatchObject({
        mode: stat.mode,
        ino: stat.ino,
      });
    }
    expect(storagePathPresent(historical)).toBe(false);
    expect(await fs.readdir(other)).toEqual(['keep']);
  });

  it('does nothing without old storage, and may fill an empty new folder', async () => {
    expect(await move()).toBe('absent');
    expect(storagePathPresent(root())).toBe(false);
    await folder('.canopy-rc/secure-storage');
    await folder('.canopy-rc-secure', 'own');
    expect(await move()).toBe('moved');
    expect(await fs.readdir(join(root(), 'secure-storage'))).toEqual(['own']);
  });

  it('never merges two populated folders', async () => {
    const nested = await folder('.canopy-rc/secure-storage', 'own');
    await folder('.canopy-rc-secure', 'other');
    await expect(move()).rejects.toMatchObject({
      reason: 'secure-relocation-conflict',
    });
    expect(await fs.readdir(nested)).toEqual(['own']);
    expect(await fs.readdir(old())).toEqual(['other']);
  });

  it('waits until no other process uses the old folder', async () => {
    await folder('.canopy-rc-secure', 'own');
    const busy = (): Promise<void> => Promise.reject(new Error('in use'));
    await expect(move(busy)).rejects.toThrow('in use');
    expect(storagePathPresent(root())).toBe(false);
    expect(await fs.readdir(old())).toEqual(['own']);
  });

  const link = (name: string): Promise<void> =>
    fs.symlink(join(home, 'foreign'), join(home, name), linkType);
  const replace = async (name: string): Promise<void> => {
    await fs.rename(join(home, name), join(home, 'replaced'));
    await folder(name);
  };
  it.each<[string, () => Promise<unknown>, (() => Promise<void>) | null]>([
    ['the new root is a link', (): Promise<void> => link('.canopy-rc'), null],
    [
      'the new folder is a link',
      (): Promise<void> =>
        folder('.canopy-rc').then(() => link('.canopy-rc/secure-storage')),
      null,
    ],
    [
      'it holds a linked folder',
      (): Promise<void> => link('.canopy-rc-secure/vault'),
      null,
    ],
    [
      'it holds a hard link',
      (): Promise<void> =>
        fs.link(join(home, 'foreign/keep'), join(home, '.canopy-rc-secure/x')),
      null,
    ],
    [
      'the old folder is swapped during the check',
      (): Promise<void> => Promise.resolve(),
      (): Promise<void> => replace('.canopy-rc-secure'),
    ],
    [
      'the new root is swapped during the check',
      (): Promise<string> => folder('.canopy-rc'),
      (): Promise<void> => replace('.canopy-rc'),
    ],
    [
      'the new folder is swapped during the check',
      (): Promise<string> => folder('.canopy-rc/secure-storage'),
      (): Promise<void> => replace('.canopy-rc/secure-storage'),
    ],
    [
      'the new root is on another disk',
      (): Promise<void> => {
        const code = { code: 'EXDEV' };
        const failure = Object.assign(new Error('cross-device'), code);
        jest.spyOn(fs, 'rename').mockRejectedValueOnce(failure);
        return Promise.resolve();
      },
      null,
    ],
  ])('refuses to move when %s', async (_name, prepare, during) => {
    const foreign = await folder('foreign', 'keep');
    await folder('.canopy-rc-secure', 'own');
    await prepare();
    await expect(move(during ?? undefined)).rejects.toMatchObject({
      reason: 'secure-relocation-unsafe',
    });
    expect(await fs.readdir(foreign)).toEqual(['keep']);
    const kept = [old(), join(home, 'replaced')].filter(storagePathPresent);
    const names = await Promise.all(kept.map((path) => fs.readdir(path)));
    expect(names.flat()).toContain('own');
    expect(storagePathPresent(join(root(), 'secure-storage', 'own'))).toBe(
      false,
    );
  });

  it('refuses old storage that is a link, behind one or belongs elsewhere', async () => {
    const foreign = await folder('foreign', 'keep');
    await link('.canopy-rc-secure');
    const elsewhere = await folder('nested/secure', 'keep');
    for (const historical of [old(), elsewhere, root()])
      await expect(
        relocateSecureStorage({
          historical,
          dataRoot: root(),
          assertCold: () => Promise.resolve(),
        }),
      ).rejects.toMatchObject({ reason: 'secure-relocation-unsafe' });
    expect(await fs.readdir(foreign)).toEqual(['keep']);
    expect(await fs.readdir(elsewhere)).toEqual(['keep']);
    const alias = join(home, 'home-alias');
    await fs.symlink(home, alias, linkType);
    const own = await folder('.canopy-secure-dev', 'own');
    await expect(
      relocateSecureStorage({
        historical: join(alias, '.canopy-secure-dev'),
        dataRoot: join(alias, '.canopy-dev'),
        assertCold: () => Promise.resolve(),
      }),
    ).rejects.toMatchObject({ reason: 'secure-relocation-unsafe' });
    expect(await fs.readdir(own)).toEqual(['own']);
  });

  it('treats a daemon that answers as still running', async () => {
    const os = hostPlatformOperatingSystem();
    const request = { dataRoot: home, endpointName: 'core' };
    const { path } = createPlatformEndpointServices(os).address(request);
    await assertSecureStorageDaemonStopped(path);
    await folder('runtime');
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      await expect(
        assertSecureStorageDaemonStopped(path),
      ).rejects.toMatchObject({ reason: 'secure-relocation-unsafe' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('keeps the daemon from starting until old storage has moved', () => {
    const ready =
      (historicalPresent: boolean, nestedPresent: boolean) => (): void =>
        assertDaemonSecureStorageReady({ historicalPresent, nestedPresent });
    expect(ready(true, true)).toThrow('Both secure folders exist');
    expect(ready(true, false)).toThrow('must move before the daemon');
    expect(ready(false, true)).not.toThrow();
    expect(ready(false, false)).not.toThrow();
  });
});

describe('starting the internal build', () => {
  type Build = 'internal' | 'stable';
  function start(brandId: string, build: Build = 'internal'): unknown {
    try {
      assertHostBuildStorageStartup({ home, identity: { brandId, build } });
      return { reason: 'starts' };
    } catch (error) {
      return error;
    }
  }
  const both = (brandId: string): unknown[] =>
    (['internal', 'stable'] as const).map((build) =>
      String(Reflect.get(Object(start(brandId, build)), 'reason')).replace(
        'internal-migration-',
        '',
      ),
    );
  const id = 'unstoppable-code';

  it('installed builds name the problem and point to support', () => {
    const run =
      (internalState: 'required' | 'fresh', build: Build) => (): void =>
        assertBuildStorageStartup({ build, internalState });
    expect(run('required', 'internal')).toThrow('contact support');
    expect(run('required', 'internal')).not.toThrow('--apply');
    expect(run('fresh', 'internal')).not.toThrow();
    expect(run('required', 'stable')).not.toThrow();
  });

  it.each([
    ['canopy', '--brand=canopy --apply.'],
    [id, `--brand=${id} --apply --declare-internal`],
  ])('%s starts empty until there is data to migrate', async (brandId, how) => {
    expect(both(brandId)).toEqual(['starts', 'starts']);
    await folder(`.${brandId}-internal-secure`);
    const source = await folder(`.${brandId}`);
    expect(both(brandId)).toEqual(['starts', 'starts']);
    expect(await fs.readdir(source)).toEqual([]);
    expect(storagePathPresent(join(home, `.${brandId}-internal`))).toBe(false);
    await folder(`.${brandId}`, 'history');
    const independent = await folder(`.${brandId}-internal`, 'independent');
    expect(both(brandId)).toEqual(['required', 'starts']);
    const message: unknown = expect.stringContaining(how);
    expect(start(brandId)).toMatchObject({ message });
    expect(await fs.readdir(independent)).toEqual(['independent']);
    await fs.rm(join(home, `.${brandId}`), { recursive: true });
    const staging = `.${brandId}-internal.migration-staging`;
    const orphan = await folder(staging, 'keep');
    expect(both(brandId)).toEqual(['unsupported', 'unsupported']);
    await folder(`.${brandId}-internal-migration`, 'coordination.sqlite');
    expect(both(brandId)).toEqual(['unsupported', 'unsupported']);
    expect(await fs.readdir(orphan)).toEqual(['keep']);
  });

  it('never takes over secrets that the stable build owns', async () => {
    const historical = await folder(`.${id}-secure`, 'token.enc');
    expect(both(id)).toEqual(['starts', 'starts']);
    await relocateSecureStorage({
      historical,
      dataRoot: join(home, `.${id}`),
      assertCold: () => Promise.resolve(),
    });
    expect(both(id)).toEqual(['stable-owned', 'starts']);
    const message: unknown = Reflect.get(Object(start(id)), 'message');
    expect(message).toContain('assisted recovery');
    expect(message).toContain('--skip-migration');
    expect(message).not.toContain('--apply');
    const secure = join(home, `.${id}`, 'secure-storage');
    expect(await fs.readdir(secure)).toEqual(['token.enc']);
  });

  const report = 'cleanup-candidates.json';
  const staged = `${report}.12345678-1234-4234-8234-123456789abc.tmp`;
  const resize =
    (over: number) =>
    (path: string): Promise<void> =>
      fs.truncate(path, 16 * 1024 * 1024 + over);
  const share = (path: string): Promise<void> =>
    fs.link(path, join(home, 'alias'));
  it.each<[string, string, string, ((path: string) => Promise<void>) | null]>([
    ['a migration lock', 'coordination.sqlite', 'starts', null],
    ['a lock journal', 'coordination.sqlite-journal', 'starts', null],
    ['an unfinished report', staged, 'starts', null],
    ['a large report', staged, 'starts', resize(0)],
    ['an oversized report', staged, 'unsupported', resize(1)],
    ['a shared report', staged, 'unsupported', share],
    ['a misnamed report', `${staged}.other`, 'unsupported', null],
    ['a malformed report', report, 'unsupported', null],
    ['an unknown file', 'unexpected', 'unsupported', null],
  ])('with %s in the migration folder', async (_name, file, stable, change) => {
    await folder(`.${id}`, 'history');
    const path = join(await folder(`.${id}-internal-migration`, file), file);
    await change?.(path);
    const internal = stable === 'starts' ? 'required' : stable;
    expect(both(id)).toEqual([internal, stable]);
    expect(storagePathPresent(path)).toBe(true);
  });

  async function migrated(
    brand: typeof canopy | typeof unstoppable = unstoppable,
  ): Promise<{
    journal: Record<string, unknown> & {
      identity: Record<string, unknown>;
      inventory: Record<string, unknown>;
    };
    file: string;
    destination: string;
    published: (dev: bigint, ino: bigint) => object;
    save: (value: unknown) => Promise<void>;
  }> {
    const source = await folder(`.${brand.id}`, 'history');
    const destination = await folder(`.${brand.id}-internal`, 'data');
    const coordination = await folder(`.${brand.id}-internal-migration`);
    const root = await fs.lstat(destination, { bigint: true });
    const published = (dev: bigint, ino: bigint): object => {
      const inode = `${root.dev + dev}:${root.ino + ino}`;
      return { stagingIdentity: inode, publicationIdentity: inode };
    };
    const file = join(coordination, 'journal.json');
    const save = (value: unknown): Promise<void> =>
      fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
    const journal = {
      version: 7,
      transactionId: randomUUID(),
      identity: {
        brandId: brand.id,
        brandDisplayName: brand.displayName,
        build: 'internal',
        source,
        destination,
        coordination,
        historicalSecure: join(home, `.${brand.id}-internal-secure`),
      },
      phase: 'complete',
      internalDeclaration: true,
      inventory: {
        sourceIdentity: '1:2',
        destinationIdentity: null,
        fingerprint: 'a'.repeat(64),
        files: 1,
        bytes: 1,
        historicalSecure: true,
        nestedSecure: false,
        stableOwned: false,
      },
      externalFiles: [],
      externalSnapshots: [],
      stagingRoot: `${destination}.migration-staging`,
      ...published(0n, 0n),
      publicationFingerprint: 'b'.repeat(64),
      settledFingerprint: 'c'.repeat(64),
      secureRelocation: 'complete',
    };
    await save(journal);
    return { journal, file, destination, published, save };
  }

  it.each([canopy, unstoppable])(
    '$id starts from its own finished migration only',
    async (brand) => {
      const { destination } = await migrated(brand);
      expect(both(brand.id)).toEqual(['starts', 'starts']);
      await folder(`.${brand.id}/secure-storage`);
      expect(both(brand.id)).toEqual(['starts', 'starts']);
      await fs.rm(join(home, `.${brand.id}`), { recursive: true });
      expect(both(brand.id)).toEqual(['starts', 'starts']);
      await fs.rename(destination, `${destination}.preserved`);
      expect(both(brand.id)).toEqual(['incomplete', 'incomplete']);
      await folder(basename(destination));
      expect(both(brand.id)).toEqual(['incomplete', 'incomplete']);
    },
  );

  it('neither build starts during a migration', async () => {
    const { journal, save } = await migrated();
    const pending = { ...journal, secureRelocation: 'pending' };
    for (const change of [
      ...['prepared', 'source-settled', 'building', 'publishing'],
      ...['restoring-external', 'rebuilding', 'complete'],
    ].map((phase) => ({ phase }))) {
      await save({ ...pending, ...change });
      expect(both(id)).toEqual(['incomplete', 'incomplete']);
    }
    await save({ ...pending, version: 6 });
    expect(both(id)).toEqual(['incomplete', 'incomplete']);
    const source = join(home, 'elsewhere');
    const identity = { ...journal.identity, source };
    await save({ ...pending, identity });
    const message: unknown = expect.stringContaining('--source-dir');
    expect(start(id)).toMatchObject({ message });
  });

  it('refuses a migration record it cannot trust, and keeps it', async () => {
    const { journal, file, save } = await migrated();
    const { identity, inventory } = journal;
    const snapshot = { path: '/x', preimage: 'a'.repeat(64), mode: 0o1000 };
    const plan = { transition: null, gitPlan: {}, ownedPaths: [] };
    for (const record of [
      ...[null, []],
      ...[
        { version: 8 },
        { version: 6 },
        { unknown: true },
        { externalFiles: ['duplicate', 'duplicate'] },
        { transactionId: 'not-a-uuid' },
        { inventory: { ...inventory, files: 1.5 } },
        { identity: { ...identity, unknown: true } },
        { identity: { ...identity, destination: join(home, 'other') } },
        { externalSnapshots: [snapshot] },
        { repairPlan: { ...plan, workspaces: [] } },
      ].map((change) => ({ ...journal, ...change })),
    ]) {
      await save(record);
      expect(both(id)).toEqual(['unsupported', 'unsupported']);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual(record);
    }
    await save(journal);
    expect(both(id)).toEqual(['starts', 'starts']);
    await fs.link(file, join(home, 'alias'));
    expect(both(id)).toEqual(['unsupported', 'unsupported']);
  });

  posixIt('refuses migration files other people can reach', async () => {
    const { file } = await migrated();
    for (const path of [file, dirname(file)]) {
      const { mode } = await fs.stat(path);
      await fs.chmod(path, mode | 0o044);
      expect(start(id)).toMatchObject({
        reason: 'internal-migration-unsupported',
        privacy: 'broad_mode',
      });
      await fs.chmod(path, mode);
    }
    const uid = process.getuid?.() ?? 0;
    for (const other of [uid + 1, undefined, -1])
      expect(
        readInternalRootStartup({
          home,
          identity: { brandId: id, build: 'internal' },
          observation: { ...observe(), getuid: () => other },
        }),
      ).toBe('unsupported');
    expect(both(id)).toEqual(['starts', 'starts']);
  });

  const read = (
    os: PlatformOperatingSystem | null,
    change: (path: string) => object = () => ({}),
    onTrusteesAccepted?: (node: unknown) => void,
  ): string =>
    readInternalRootStartup({
      home,
      identity: { brandId: id, build: 'internal' },
      observation: observe(os, (path) => acl(path, change(path))),
      ...(onTrusteesAccepted && { onTrusteesAccepted }),
    });

  it('checks who can reach the folders on Windows, and reports shared access', async () => {
    const { file, destination } = await migrated();
    const accepted: unknown[] = [];
    const accept = (node: unknown): number => accepted.push(node);
    expect(read('win32', undefined, accept)).toBe('complete');
    expect(accepted).toEqual([]);
    const aces = [SELF, 'S-1-5-11'].map((sid) => ({ type: 0, sid }));
    const foreign = { aces, owner: 'S-1-5-21-2' };
    for (const [target, change] of [
      [dirname(file), foreign],
      [file, foreign],
      [file, { dacl: false }],
      [file, { reparse: true }],
    ] as const)
      expect(
        read('win32', (path) => (path === target ? change : { aces }), accept),
      ).toBe('unsupported');
    expect(
      read('win32', () => {
        throw new Error('unreadable');
      }),
    ).toBe('unsupported');
    expect(read('win32', (path) => (path === destination ? foreign : {}))).toBe(
      'incomplete',
    );
    expect(accepted).toEqual([]);
    const acceptance = {
      cause: 'accepted_foreign_trustee',
      trustees: ['S-1-5-11'],
    };
    const shared = [
      { path: dirname(file), role: 'internal_migration', acceptance },
      { path: file, role: 'internal_migration', acceptance },
      { path: destination, role: 'data_root', acceptance },
    ];
    expect(read('win32', () => ({ aces }), accept)).toBe('complete');
    expect(accepted).toEqual(shared);
    expect(read('win32', () => ({ aces }))).toBe('complete');
    const late: unknown[] = [];
    onInternalRootTrusteesAccepted((node) => late.push(node))();
    expect(late).toEqual(shared);
  });

  (windows ? it : it.skip)(
    'reads who can reach the folders from Windows itself',
    async () => {
      installInternalRootStartupReader(readInternalRootStartup);
      await folder(`.${id}`, 'history');
      const destination = await folder(`.${id}-internal`, 'independent');
      const coordination = await folder(`.${id}-internal-migration`);
      const system = process.env.SystemRoot;
      if (!system) throw new Error('Missing trusted Windows system directory');
      const sid = execFileSync(
        join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
        ],
        { encoding: 'utf8', windowsHide: true },
      ).trim();
      for (const path of [coordination, destination])
        for (const args of [
          [path, '/setowner', `*${sid}`],
          [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`],
        ])
          execFileSync(join(system, 'System32', 'icacls.exe'), args, {
            windowsHide: true,
          });
      expect(both(id)).toEqual(['required', 'starts']);
      const lock = join(coordination, 'coordination.sqlite');
      await fs.writeFile(lock, 'lock-only evidence', { mode: 0o600 });
      expect(both(id)).toEqual(['required', 'starts']);
    },
  );

  posixIt(
    'only macOS may renumber the disk under a finished folder',
    async () => {
      const { journal, published, save, file, destination } = await migrated();
      const systems = ['darwin', 'linux', 'win32'] as const;
      const states = (): string[] => systems.map((os) => read(os));
      await save({ ...journal, ...published(1n, 0n) });
      expect(states()).toEqual(['complete', 'incomplete', 'incomplete']);
      await save({ ...journal, ...published(1n, 1n) });
      expect(states()).toEqual(['incomplete', 'incomplete', 'incomplete']);

      await fs.rm(dirname(file), { recursive: true });
      const choice = join(home, `.${id}-internal-startup.json`);
      const record = {
        version: 1,
        choice: 'empty-internal',
        brandId: id,
        destination,
        principal: String(process.getuid?.()),
        ...published(0n, 0n),
      };
      const write = (change: object): Promise<void> =>
        fs.writeFile(choice, JSON.stringify({ ...record, ...change }), {
          mode: 0o600,
        });
      await write({});
      expect([read('darwin'), read('linux')]).toEqual(['fresh', 'fresh']);
      expect(read('win32')).toBe('unsupported');
      await write({ principal: SELF });
      expect(read('win32')).toBe('fresh');
      await write(published(1n, 0n));
      expect([read('darwin'), read('linux')]).toEqual(['fresh', 'unsupported']);
      for (const change of [
        { version: 2 },
        { choice: 'other' },
        { brandId: 'canopy' },
        { destination: home },
        { principal: '-1' },
        published(0n, 1n),
        ...[null, '', 'x', 'device:1', '1:0'].map((publicationIdentity) => ({
          publicationIdentity,
        })),
      ]) {
        await write(change);
        expect(read('darwin')).toBe('unsupported');
      }
      await write({});
      await fs.chmod(choice, 0o644);
      expect(read('darwin')).toBe('unsupported');
    },
  );
});

describe('storage paths', () => {
  it('follows links in the home path but never owns storage through one', async () => {
    const alias = join(home, 'home-alias');
    await fs.symlink(home, alias, linkType);
    for (const rest of [[], ['missing', 'nested']]) {
      const path = join(alias, ...rest);
      expect(canonicalStoragePath(path)).toBe(join(home, ...rest));
      expect(observeStoragePathSync(path).symbolicLinkComponents).toEqual([
        alias,
      ]);
      expect(() => assertOwnedStorageDirectory(path)).toThrow('alias');
    }
    const upper = join(dirname(home), basename(home).toUpperCase());
    const present = syncFs.existsSync(upper);
    expect(storagePathPresent(upper)).toBe(present);
    expect(canonicalStoragePath(join(upper, 'New'))).toBe(
      join(present ? home : upper, 'New'),
    );
  });

  it('never mistakes an unreadable path for a missing one', async () => {
    await folder('.', 'file');
    const file = join(home, 'file');
    expect([file, home, join(home, 'a', 'b')].map(storagePathPresent)).toEqual([
      true,
      true,
      false,
    ]);
    expect(() => assertOwnedStorageDirectory(file)).toThrow('unsupported');
    const loop = join(home, 'loop');
    await fs.symlink(loop, loop, linkType);
    const dangling = join(home, 'dangling');
    await fs.symlink(join(home, 'absent'), dangling, linkType);
    const blocked = join(home, 'blocked');
    const { lstatSync } = syncFs;
    jest.spyOn(syncFs, 'lstatSync').mockImplementation((path) => {
      if (path !== blocked) return lstatSync(path);
      throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
    });
    const device = windows ? ['C:relative', '\\rooted', '\\\\?\\C:\\x'] : [];
    for (const path of [
      ...[join(file, 'child'), join(file, 'child', 'nested')],
      ...[loop, dangling, join(dangling, 'nested'), blocked],
      ...['', '.', 'relative/path', `${home}\0`, ...device],
    ])
      expect(() => storagePathPresent(path)).toThrow();
  });

  it.each([
    ['darwin', 103],
    ['linux', 107],
  ] as const)('%s shortens a socket path that is too long', (os, limit) => {
    const address = (root: string, uid?: number): unknown =>
      createPlatformEndpointServices(os, { getuid: () => uid }).address({
        dataRoot: root,
        endpointName: 'core',
      });
    const sibling = '/runtime/.000000000000';
    for (const unit of ['a', 'é'])
      for (let length = 35; length < 110; length++) {
        const root = `/${unit.repeat(length)}`;
        const found = address(root, 501);
        const path = String(Reflect.get(Object(found), 'path'));
        const link = posix.dirname(path);
        expect(
          Buffer.byteLength(posix.join(link, basename(sibling))),
        ).toBeLessThanOrEqual(limit);
        if (Buffer.byteLength(root + sibling) <= limit) {
          expect(path).toBe(`${root}/runtime/core.sock`);
          expect(address(root)).toEqual(found);
        } else {
          expect(found).toMatchObject({
            path: posix.join(link, 'core.sock'),
            alias: { link, runtimeDirectory: `${root}/runtime` },
          });
          expect(() => address(root)).toThrow('Socket path too long');
        }
      }
  });
});
