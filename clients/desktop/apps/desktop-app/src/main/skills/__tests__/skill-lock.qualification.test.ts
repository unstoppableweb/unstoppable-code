import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import type * as AtomicFile from '@canopy/execution-engine/node/lib/atomic-file';
import { z } from 'zod';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type * as SkillMutations from '@canopy/core-runtime/node/catalog/skill-store/skill-mutations';
import type * as SkillStore from '@canopy/core-runtime/node/catalog/skill-store/skill-service';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain';
import type { DaemonWorkspaceContextHeld } from '@canopy/core-runtime/node/workspace/daemon-workspace-context';
import {
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  InstalledItemUninstallCommittedSchema,
  type InstalledItemHostRequestBody,
  type InstalledItemUninstallCommitted,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { InstalledItemUninstallPreferences } from '../../../../../core-daemon/src/installed-item-uninstall';
import { getDataDir } from '../../lib/paths';
import type * as HostedFeatures from '../../local-only/hosted-features';
import type * as LockFile from '../lock-file';
import { getSkillDir, getSourceDir, getSourceMetadataPath } from '../paths';
import type * as SkillService from '../skill-service';
import type * as InProcessSkillWriteRoute from './in-process-skill-write-route';

jest.setTimeout(30_000);

jest.mock('../../lib/daemon-skill-write-route', () => ({
  ...jest
    .requireActual<typeof InProcessSkillWriteRoute>(
      './in-process-skill-write-route',
    )
    .inProcessSkillWriteRouteModule(),
}));
jest.mock(
  '@canopy/core-runtime/node/catalog/skill-store/skill-mutations',
  () => {
    const actual = jest.requireActual<typeof SkillMutations>(
      '@canopy/core-runtime/node/catalog/skill-store/skill-mutations',
    );
    actual.claimSkillStoreMaintenance();
    return actual;
  },
);
const mockDownload = jest.fn<Promise<Buffer>, [url: string]>();
const mockBeforeTree = jest.fn();
const mockDiscovered = ['x', 'y'];
jest.mock('../skill-discovery', () => ({
  getGitHubToken: (): Promise<null> => Promise.resolve(null),
  fetchGitHubTree: async (): Promise<unknown> => {
    await mockBeforeTree();
    return {
      tree: mockDiscovered.map((name) => ({
        path: `skills/${name}/SKILL.md`,
        type: 'blob',
        sha: `b-${name}`,
      })),
      resolvedBranch: 'main',
      treeSha: 'root',
    };
  },
  discoverSkillsFromGitHub: (): Promise<unknown> =>
    Promise.resolve({
      skills: mockDiscovered.map((name) => ({
        name,
        description: `${name} skill`,
        sourcePath: `skills/${name}`,
      })),
      resolvedBranch: 'main',
      hasMarketplace: false,
    }),
}));
jest.mock('../../lib/http', () => ({
  httpsGetBuffer: (url: string): Promise<Buffer> => mockDownload(url),
  httpsGet: (): Promise<string> => Promise.reject(new Error('offline')),
}));
jest.mock('../../feature-flags', () => ({
  getFeatureFlagService: (): { isEnabled: () => boolean } => ({
    isEnabled: (): boolean => false,
  }),
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordSessionDiagnostic: (): void => undefined,
  }),
  peekObservabilityService: (): null => null,
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: jest.fn(),
  logMainProcessError: jest.fn(),
  logMainProcessInfo: jest.fn(),
}));

const SOURCE = 'github:o:r';
const OTHER = 'github:p:q';
const idOf = (name: string, source = SOURCE): string => `${source}/${name}`;
const skillsDir = (): string => join(getDataDir(), 'skills');
const lockPath = (): string => join(skillsDir(), 'skills-lock.json');
const statusPath = (): string => join(skillsDir(), 'update-status.json');
const read = (file: string): string => fs.readFileSync(file, 'utf8');
const readJson = (file: string): unknown => JSON.parse(read(file));
const offline = (): Promise<never> => Promise.reject(new Error('offline'));
const realFs = jest.requireActual<typeof fs>('node:fs');
const realFsp = jest.requireActual<typeof FsPromises>('node:fs/promises');

const entry = (
  name: string,
  source = 'o/r',
): Parameters<typeof LockFile.addLockEntry>[2] => ({
  sourceId: `github:${source.replace('/', ':')}`,
  source,
  sourceType: 'github',
  sourceUrl: `https://github.com/${source}`,
  skillPath: `skills/${name}`,
  skillFolderHash: `hash-${name}`,
  installedAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
});
const skillText = (name: string): string =>
  `---\nname: ${name}\ndescription: ${name} skill\n---\nBody\n`;
const download = (name: string): Promise<Buffer> =>
  Promise.resolve(Buffer.from(skillText(name)));
function writeSkill(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, 'SKILL.md'), skillText(name));
}
const flatDir = (name: string): string => join(skillsDir(), name);
const nestedDir = (name: string, source = SOURCE): string =>
  getSkillDir(source, name);
const hasSkill = (dir: string): boolean => fs.existsSync(join(dir, 'SKILL.md'));
function writeLock(value: unknown): string {
  fs.mkdirSync(skillsDir(), { recursive: true });
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  fs.writeFileSync(lockPath(), text);
  return text;
}
const writeV2 = (...names: string[]): string =>
  writeLock({
    version: 2,
    skills: Object.fromEntries(names.map((name) => [idOf(name), entry(name)])),
  });
function seedV1(skills: Record<string, string>): string {
  for (const name of Object.keys(skills)) writeSkill(flatDir(name), name);
  return writeLock({
    version: 1,
    skills: Object.fromEntries(
      Object.entries(skills).map(([name, source]) => {
        return [name, { ...entry(name, source), sourceId: undefined }];
      }),
    ),
  });
}
const storedLock = (): { version: unknown; skills: Record<string, unknown> } =>
  z
    .looseObject({
      version: z.unknown(),
      skills: z.record(z.string(), z.unknown()),
    })
    .parse(readJson(lockPath()));
const storedIds = (): string[] => Object.keys(storedLock().skills).sort();
const setAside = (kind: string): string[] =>
  fs
    .readdirSync(skillsDir())
    .filter((name) => name.startsWith(`skills-lock.json.${kind}`));
function thrownCode(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error instanceof Error && 'code' in error ? error.code : 'no code';
  }
  return 'did not throw';
}
function tree(): Record<string, string> {
  if (!fs.existsSync(skillsDir())) return {};
  return Object.fromEntries(
    fs
      .readdirSync(skillsDir(), { recursive: true })
      .map(String)
      .filter((name) => fs.statSync(join(skillsDir(), name)).isFile())
      .sort()
      .map((name) => [name, read(join(skillsDir(), name))]),
  );
}
const failure = (code: string): Error =>
  Object.assign(new Error('injected'), { code });

interface Started {
  service: typeof SkillService;
  store: typeof SkillStore;
  lock: typeof LockFile;
  mutations: typeof SkillMutations;
  atomic: typeof AtomicFile;
}
async function start(): Promise<Started> {
  jest.resetModules();
  return {
    service: await import('../skill-service'),
    store:
      await import('@canopy/core-runtime/node/catalog/skill-store/skill-service'),
    lock: await import('../lock-file'),
    mutations:
      await import('@canopy/core-runtime/node/catalog/skill-store/skill-mutations'),
    atomic: await import('@canopy/execution-engine/node/lib/atomic-file'),
  };
}
const addTo = (lock: typeof LockFile, name: string): void =>
  lock.addLockEntry(SOURCE, name, entry(name));
const listed = (lock: typeof LockFile): string[] =>
  Object.keys(lock.readLockFile().skills).sort();

const inheritedDirs = {
  CANOPY_DATA_DIR: process.env.CANOPY_DATA_DIR,
  CANOPY_SECURE_DATA_DIR: process.env.CANOPY_SECURE_DATA_DIR,
};
let ownedRoot = '';
beforeAll(() => {
  ownedRoot = fs.mkdtempSync(join(tmpdir(), 'skill-lock-'));
  process.env.CANOPY_DATA_DIR = join(ownedRoot, 'data');
  process.env.CANOPY_SECURE_DATA_DIR = join(ownedRoot, 'secure');
});
afterAll(() => {
  for (const [name, value] of Object.entries(inheritedDirs)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(ownedRoot, { recursive: true, force: true });
});
beforeEach(() => {
  expect(getDataDir()).toBe(join(ownedRoot, 'data'));
  fs.rmSync(skillsDir(), { recursive: true, force: true });
  mockDownload.mockReset().mockImplementation(offline);
  mockBeforeTree.mockReset();
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('the installed skills lock', () => {
  test('a damaged lock is copied aside before the next write', async () => {
    const damaged = writeLock('{ not json');
    const { lock } = await start();
    expect(listed(lock)).toEqual([]);
    addTo(lock, 'x');
    const [copy = ''] = setAside('damaged-');
    expect(read(join(skillsDir(), copy))).toBe(damaged);
    expect(listed(lock)).toEqual([idOf('x')]);
  });

  test.each([{ future: {} }, []])(
    'a lock saved by a newer version refuses every change and stays as it is (%j)',
    async (skills) => {
      writeSkill(nestedDir('x'), 'x');
      const newer = writeLock({ version: 3, skills });
      const { lock, service, store } = await start();
      expect(listed(lock)).toEqual([]);
      expect(thrownCode(() => addTo(lock, 'x'))).toBe('newer');
      expect(thrownCode(() => lock.removeLockEntry(SOURCE, 'x'))).toBe('newer');
      for (const result of [
        await store.updateSkill(SOURCE, 'x'),
        await service.installSkills('o/r', ['x']),
      ]) {
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/newer version/i);
      }
      expect(await service.removeSkillForContext(SOURCE, 'x')).toMatchObject({
        success: false,
      });
      expect(hasSkill(nestedDir('x'))).toBe(true);
      expect(read(lockPath())).toBe(newer);
      expect(setAside('damaged')).toEqual([]);
    },
  );

  test('one unreadable entry is skipped and carried through writes', async () => {
    writeSkill(nestedDir('x'), 'x');
    writeLock({ version: 2, skills: { bad: null, [idOf('x')]: entry('x') } });
    const { lock, service } = await start();
    expect(service.loadSkills().data?.map(({ name }) => name)).toEqual(['x']);
    addTo(lock, 'y');
    expect(storedLock().skills).toHaveProperty('bad', null);
    expect(storedIds()).toEqual(['bad', idOf('x'), idOf('y')]);
  });

  test('discovery offers a skill whose folder is missing and leaves the lock alone', async () => {
    const before = writeV2('x');
    const { service } = await start();
    service.loadSkills();
    const available = await service.fetchAvailable('o/r');
    expect(available.data?.skills.map(({ name }) => name)).toEqual(['x', 'y']);
    expect(read(lockPath())).toBe(before);
  });

  test.each<[string, (atomic: typeof AtomicFile) => void]>([
    ['is damaged', (): unknown => writeLock('{ not json')],
    ['comes from a newer version', (): unknown => writeLock({ version: 3 })],
    [
      'cannot be migrated',
      (): void => {
        seedV1({ x: 'o/r' });
        writeSkill(nestedDir('x'), 'conflict');
      },
    ],
    [
      'cannot be written',
      (atomic): void => {
        seedV1({ x: 'o/r' });
        jest
          .spyOn(atomic, 'writeFileAtomically')
          .mockRejectedValue(new Error('disk full'));
      },
    ],
  ])(
    'discovery and update checks fail instead of guessing when the lock %s',
    async (_case, arm) => {
      const { atomic, service, store } = await start();
      arm(atomic);
      const progress: string[] = [];
      expect(await service.fetchAvailable('o/r')).toMatchObject({
        success: false,
      });
      expect(
        await store.checkUpdates(({ status }) => progress.push(status)),
      ).toMatchObject({ success: false });
      expect(progress).toEqual(['running', 'error']);
      expect(fs.existsSync(statusPath())).toBe(false);
    },
  );

  test('campaigns treat a damaged lock as unknown unless a plugin is installed', async () => {
    writeLock('{ not json');
    let installed = false;
    jest.resetModules();
    jest.doMock('../../plugins/plugin-service', () => ({
      loadMarketplacesCacheOnly: (): Promise<unknown> =>
        Promise.resolve({
          success: true,
          data: {
            marketplaces: [
              { plugins: [{ globalInstallStatus: { claude: { installed } } }] },
            ],
          },
        }),
    }));
    try {
      const { hasInstalledCapability } =
        await import('../../notifications/campaigns/installed-capability');
      await expect(hasInstalledCapability()).rejects.toThrow(
        'Installed skills could not be read.',
      );
      installed = true;
      await expect(hasInstalledCapability()).resolves.toBe(true);
    } finally {
      jest.dontMock('../../plugins/plugin-service');
    }
  });
});

describe('installing and updating skills', () => {
  test('a batch install saves each skill durably before the next download', async () => {
    fs.mkdirSync(skillsDir(), { recursive: true });
    fs.writeFileSync(statusPath(), JSON.stringify({ [idOf('x')]: true }));
    const { atomic, service } = await start();
    const writes = jest.spyOn(atomic, 'writeFileAtomicallySync');
    let saved: string[] = [];
    mockDownload
      .mockImplementationOnce(() => download('x'))
      .mockImplementationOnce(() => {
        saved = storedIds();
        return offline();
      });
    expect((await service.installSkills('o/r', ['x', 'y'])).success).toBe(
      false,
    );
    expect(saved).toEqual([idOf('x')]);
    expect(storedIds()).toEqual([idOf('x')]);
    expect(readJson(statusPath())).toMatchObject({ [idOf('x')]: false });

    mockDownload.mockImplementation(() => download('y'));
    expect((await service.installSkills('o/r', ['y'])).success).toBe(true);
    expect(storedIds()).toEqual([idOf('x'), idOf('y')]);
    expect(writes).toHaveBeenCalledWith(
      lockPath(),
      expect.any(String),
      expect.objectContaining({ durable: true }),
    );
  });

  test('an install clears old staging folders but never one that may hold a previous copy', async () => {
    const staging = (name: string): string => join(getSourceDir(SOURCE), name);
    const [stale, kept, unknown] = [
      staging('.install-stale'),
      staging('.install-kept'),
      staging('.install-unknown'),
    ];
    fs.mkdirSync(join(stale, 'next'), { recursive: true });
    writeSkill(join(kept, 'previous'), 'old');
    writeSkill(join(unknown, 'previous'), 'old');
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    for (const dir of [stale, kept, unknown]) fs.utimesSync(dir, old, old);
    const lstat = realFsp.lstat;
    jest
      .spyOn(realFsp, 'lstat')
      .mockImplementation((target, options) =>
        target === join(unknown, 'previous')
          ? Promise.reject(failure('EACCES'))
          : lstat(target, options),
      );
    mockDownload.mockImplementation(() => download('x'));
    const { service } = await start();
    expect((await service.installSkills('o/r', ['x'])).success).toBe(true);
    expect(fs.existsSync(stale)).toBe(false);
    expect(hasSkill(join(kept, 'previous'))).toBe(true);
    expect(hasSkill(join(unknown, 'previous'))).toBe(true);
  });

  test.each<[string, string | undefined, (caller: AbortController) => void]>([
    ['cannot be downloaded', undefined, (): void => undefined],
    [
      'is cancelled while it downloads',
      'The skill update was cancelled.',
      (caller): void => {
        mockDownload.mockImplementation(() => {
          caller.abort();
          return download('new');
        });
      },
    ],
    [
      'finds a newer lock meanwhile',
      undefined,
      (): void => {
        mockDownload.mockImplementation(() => download('new'));
        mockBeforeTree.mockImplementation(() =>
          writeLock({ version: 3, skills: {} }),
        );
      },
    ],
  ])(
    'an update that %s keeps the installed skill',
    async (_case, error, arm) => {
      writeSkill(nestedDir('x'), 'x');
      const before = writeV2('x');
      const caller = new AbortController();
      const beforeCommit = jest.fn();
      const { store } = await start();
      arm(caller);
      const result = await store.updateSkill(SOURCE, 'x', {
        signal: caller.signal,
        beforeCommit,
      });
      expect(result.success).toBe(false);
      if (error) expect(result.error).toBe(error);
      expect(read(join(nestedDir('x'), 'SKILL.md'))).toBe(skillText('x'));
      expect([before, '{"version":3,"skills":{}}']).toContain(read(lockPath()));
      expect(
        fs
          .readdirSync(getSourceDir(SOURCE))
          .filter((name) => name.startsWith('.install-')),
      ).toEqual([]);
    },
  );

  test('an update cancelled after it commits still finishes', async () => {
    writeSkill(nestedDir('x'), 'x');
    writeV2('x');
    mockDownload.mockImplementation(() => download('new'));
    const caller = new AbortController();
    const { store } = await start();
    expect(
      await store.updateSkill(SOURCE, 'x', {
        signal: caller.signal,
        beforeCommit: () => caller.abort(),
      }),
    ).toEqual({ success: true, data: undefined });
    expect(read(join(nestedDir('x'), 'SKILL.md'))).toBe(skillText('new'));
    expect(storedLock().skills).toMatchObject({
      [idOf('x')]: { skillFolderHash: '' },
    });
  });

  test('a cancelled update check saves nothing, and a finished one commits before it saves', async () => {
    writeV2('x');
    fs.writeFileSync(statusPath(), '{"before":true}');
    const { store } = await start();
    const caller = new AbortController();
    const committed: string[] = [];
    const beforeCommit = (): void => {
      committed.push(read(statusPath()));
    };
    mockBeforeTree.mockImplementationOnce(() => caller.abort());
    expect(
      await store.checkUpdates(undefined, {
        signal: caller.signal,
        beforeCommit,
      }),
    ).toEqual({
      success: false,
      error: 'The skill update check was cancelled.',
    });
    expect([committed, read(statusPath())]).toEqual([[], '{"before":true}']);
    expect(
      await store.checkUpdates(undefined, {
        signal: new AbortController().signal,
        beforeCommit,
      }),
    ).toMatchObject({ success: true });
    expect(committed).toEqual(['{"before":true}']);
    expect(read(statusPath())).not.toBe('{"before":true}');
  });

  test('an update check never flags a skill that was updated while it ran', async () => {
    const base = { ...entry('x'), skillPath: '.' };
    writeLock({ version: 2, skills: { [idOf('x')]: base } });
    const { lock, store } = await start();
    expect(await store.checkUpdates()).toEqual({
      success: true,
      data: { [idOf('x')]: true },
    });
    mockBeforeTree.mockImplementationOnce(() => {
      lock.addLockEntry(SOURCE, 'x', { ...base, skillFolderHash: 'root' });
      fs.writeFileSync(statusPath(), '{}');
    });
    expect(await store.checkUpdates()).toEqual({ success: true, data: {} });
    expect(readJson(statusPath())).toEqual({});
  });

  test('an install that is cancelled or loses its lease writes no source file', async () => {
    const { store } = await start();
    const caller = new AbortController();
    const access = realFsp.access;
    jest.spyOn(realFsp, 'access').mockImplementation((target, mode) => {
      if (target === getSourceMetadataPath(SOURCE)) caller.abort();
      return access(target, mode);
    });
    const install = (
      signal: AbortSignal,
      beforeCommit: () => void,
    ): ReturnType<typeof store.installSkillsReporting> =>
      store.installSkillsReporting('o/r', ['x'], {
        keepExisting: true,
        signal,
        beforeCommit,
      });
    const committed = jest.fn();
    expect((await install(caller.signal, committed)).success).toBe(false);
    expect(caller.signal.aborted).toBe(true);
    expect(committed).not.toHaveBeenCalled();
    const lapsed = new Error('lease expired');
    await expect(
      install(new AbortController().signal, () => {
        throw lapsed;
      }),
    ).rejects.toBe(lapsed);
    expect(fs.existsSync(getSourceMetadataPath(SOURCE))).toBe(false);
  });

  test('installs and updates wait for a change already under way, and nested changes are refused', async () => {
    seedV1({ x: 'o/r' });
    mockDownload.mockImplementation((url) =>
      download(url.split('/').at(-2) ?? ''),
    );
    const { mutations, service, store } = await start();
    for (const change of [
      (): Promise<{ success: boolean }> => service.installSkills('o/r', ['x']),
      (): Promise<{ success: boolean }> => store.updateSkill(SOURCE, 'x'),
    ]) {
      const release = Promise.withResolvers<void>();
      let released = false;
      let early = false;
      mockBeforeTree.mockImplementation(() => {
        early ||= !released;
      });
      const held = mutations.runSkillMutation(() => release.promise);
      const changing = change();
      await new Promise((resolve) => setTimeout(resolve, 15));
      released = true;
      release.resolve();
      await held;
      expect([(await changing).success, early]).toEqual([true, false]);
      expect(read(join(nestedDir('x'), 'SKILL.md'))).toBe(skillText('x'));
    }
    expect(storedLock().version).toBe(2);
    expect(fs.existsSync(flatDir('x'))).toBe(false);
    await mutations.runSkillMutation(async () => {
      await expect(
        mutations.runSkillMutation(() => Promise.resolve()),
      ).rejects.toThrow(/nested/i);
    });
    expect(await mutations.runSkillMutation(() => Promise.resolve(1))).toBe(1);
  });

  test('a share link begun before a skill moved, restarted or fell out of the log is stale', async () => {
    jest.resetModules();
    const log = await import('../skill-link-log');
    const cursor = log.skillLinkCursor();
    jest.spyOn(Date, 'now').mockReturnValue(1_000);
    log.logSkillLinkMove(idOf('x'), null);
    const later = log.skillLinkCursor();
    expect(log.walkSkillLinkMoves(idOf('x'), later).live).toBe(true);
    for (let i = 0; i < 257; i += 1)
      log.logSkillLinkMove(idOf(`other-${i}`), idOf(`moved-${i}`));
    for (const [id, since] of [
      [idOf('x'), cursor],
      [idOf('x'), { epoch: 'before-restart', generation: 0 }],
      [idOf('x'), log.skillLinkGeneration() + 5],
      [idOf('untouched'), later],
    ] as const)
      expect(log.walkSkillLinkMoves(id, since).live).toBe(false);
  });
});

describe('migrating a version 1 lock', () => {
  const V1 = { a: 'o/r', b: 'p/q' };
  const MIGRATED = [idOf('a'), idOf('b', OTHER)];
  const metadata = (source = SOURCE): string => getSourceMetadataPath(source);
  const moveAhead = (name: string): void => {
    fs.mkdirSync(dirname(nestedDir(name)), { recursive: true });
    fs.renameSync(flatDir(name), nestedDir(name));
  };
  const failMove = (name: string, once = false): void => {
    const rename = realFs.renameSync;
    let failed = false;
    jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
      if (from === flatDir(name) && !(once && failed)) {
        failed = true;
        throw failure('EBUSY');
      }
      rename(from, to);
    });
  };
  test('moves every skill under its source, then removes its backup', async () => {
    const v1 = seedV1(V1);
    const { atomic, lock } = await start();
    const blocking = jest.spyOn(atomic, 'writeFileAtomicallySync');
    expect(listed(lock)).toEqual(MIGRATED);
    expect(blocking).not.toHaveBeenCalled();
    expect(read(lockPath())).toBe(v1);
    expect(listed(lock)).toEqual(MIGRATED);
    const { readSkillLockSnapshot } = await import('../skill-lock-snapshot');
    const snapshot = await readSkillLockSnapshot();
    expect(snapshot.state === 'ok' && [...snapshot.entries.keys()]).toEqual(
      MIGRATED,
    );
    await lock.skillLockMigrationSettled();
    expect(storedLock().version).toBe(2);
    expect(storedIds()).toEqual(MIGRATED);
    expect(hasSkill(nestedDir('a'))).toBe(true);
    expect(hasSkill(nestedDir('b', OTHER))).toBe(true);
    expect(fs.existsSync(flatDir('a'))).toBe(false);
    expect(readJson(metadata())).toMatchObject({
      type: 'github',
      sourceId: SOURCE,
      owner: 'o',
      repo: 'r',
    });
    expect(setAside('v1')).toEqual([]);
  });

  test.each<[string, (atomic: typeof AtomicFile) => void]>([
    [
      'after one folder moved',
      (): void => {
        fs.copyFileSync(lockPath(), `${lockPath()}.v1`);
        moveAhead('a');
      },
    ],
    [
      'part way through a source file',
      (): void => {
        moveAhead('a');
        fs.writeFileSync(metadata(), '{"ty');
      },
    ],
    ['by a folder that is in use', (): void => failMove('b')],
    [
      'before any file is saved',
      (atomic): void => {
        jest
          .spyOn(atomic, 'writeFileAtomically')
          .mockRejectedValue(failure('EIO'));
      },
    ],
    [
      'between two source files',
      (atomic): void => {
        const write = atomic.writeFileAtomically;
        jest
          .spyOn(atomic, 'writeFileAtomically')
          .mockImplementation((...args) =>
            String(args[0]) === metadata(OTHER)
              ? Promise.reject(failure('EIO'))
              : write(...args),
          );
      },
    ],
    [
      'before the new lock is saved',
      (atomic): void => {
        const write = atomic.writeFileAtomicallySync;
        jest
          .spyOn(atomic, 'writeFileAtomicallySync')
          .mockImplementation((...args) => {
            if (String(args[0]) === lockPath()) throw failure('EIO');
            write(...args);
          });
      },
    ],
  ])(
    'a migration interrupted %s resumes to the same result',
    async (_case, interrupt) => {
      seedV1(V1);
      const clean = await start();
      clean.lock.readLockFile();
      await clean.lock.skillLockMigrationSettled();
      const expected = tree();
      fs.rmSync(skillsDir(), { recursive: true, force: true });

      const v1 = seedV1(V1);
      const first = await start();
      interrupt(first.atomic);
      if (jest.isMockFunction(realFs.renameSync)) {
        expect(listed(first.lock)).toEqual([]);
        expect(thrownCode(() => addTo(first.lock, 'z'))).toBe(
          'migration-failed',
        );
      } else if (
        jest.isMockFunction(first.atomic.writeFileAtomically) ||
        jest.isMockFunction(first.atomic.writeFileAtomicallySync)
      ) {
        first.lock.readLockFile();
        await first.lock.skillLockMigrationSettled();
      }
      expect(read(lockPath())).toBe(v1);
      jest.restoreAllMocks();

      const { lock } = await start();
      expect(listed(lock)).toEqual(MIGRATED);
      await lock.skillLockMigrationSettled();
      expect(tree()).toEqual(expected);
    },
  );

  test('keeps the version 1 backup when a write may not have reached the disk', async () => {
    seedV1({ a: 'o/r' });
    const { atomic, lock } = await start();
    const { StorageOutcomeUnknownError } =
      await import('@canopy/core-runtime/storage');
    const write = atomic.writeFileAtomically;
    jest
      .spyOn(atomic, 'writeFileAtomically')
      .mockImplementation(async (...args) => {
        await write(...args);
        if (String(args[0]) === metadata())
          throw new StorageOutcomeUnknownError(
            'directory_flush',
            new Error('injected'),
          );
      });
    expect(listed(lock)).toEqual([idOf('a')]);
    await lock.skillLockMigrationSettled();
    expect(storedLock().version).toBe(2);
    expect(setAside('v1')).toHaveLength(1);
  });

  test.each(['b', 'source.json'])(
    'refuses to replace a skill already stored as %s and moves nothing',
    async (name) => {
      const v1 = seedV1({ a: 'o/r', [name]: 'o/r' });
      writeSkill(nestedDir(name), 'other');
      const { lock } = await start();
      expect(listed(lock)).toEqual([]);
      expect(thrownCode(() => addTo(lock, 'z'))).toBe('migration-conflict');
      expect(read(lockPath())).toBe(v1);
      expect(hasSkill(flatDir('a'))).toBe(true);
      expect(hasSkill(flatDir(name))).toBe(true);
      expect(read(join(nestedDir(name), 'SKILL.md'))).toBe(skillText('other'));
    },
  );

  test.each<[string, () => void]>([
    ['', (): void => undefined],
    [
      ' after an earlier try moved it',
      (): void => {
        fs.mkdirSync(getSourceDir(SOURCE), { recursive: true });
        fs.renameSync(flatDir('source.json'), nestedDir('source.json'));
      },
    ],
    [
      ' after an earlier try saved the source',
      (): void => {
        fs.mkdirSync(getSourceDir(SOURCE), { recursive: true });
        fs.writeFileSync(metadata(), '{"type":"github"}');
      },
    ],
  ])(
    'keeps a skill named source.json aside, skips unsafe names and migrates the rest%s',
    async (_case, earlier) => {
      seedV1({ a: 'o/r', gone: 'o/r', 'source.json': 'o/r' });
      fs.rmSync(flatDir('gone'), { recursive: true });
      const v1 = storedLock();
      writeLock({ ...v1, skills: { ...v1.skills, '..': v1.skills['a'] } });
      fs.writeFileSync(`${lockPath()}.v1`, '{"version":1,"skills":{}}');
      earlier();
      const { lock } = await start();
      expect(listed(lock)).toEqual([idOf('a'), idOf('gone')]);
      await lock.skillLockMigrationSettled();
      expect(storedLock().version).toBe(2);
      expect(hasSkill(flatDir('source.json'))).toBe(true);
      expect(readJson(metadata())).toMatchObject({
        type: 'github',
        sourceId: SOURCE,
      });
      expect(readJson(`${lockPath()}.v1`)).toMatchObject({
        skills: { 'source.json': { source: 'o/r' } },
      });
    },
  );

  test.each<[string, string[], () => void]>([
    ['', [], (): void => undefined],
    [' after a folder was briefly in use', [], (): void => failMove('a', true)],
    [
      ' when the backup cannot be removed',
      ['skills-lock.json.v1'],
      (): void => {
        jest.spyOn(realFsp, 'rm').mockRejectedValue(failure('EBUSY'));
      },
    ],
  ])(
    'an install during the migration keeps its own entry and every old one%s',
    async (_case, backups, arm) => {
      seedV1(V1);
      const { lock } = await start();
      arm();
      if (backups.length > 0) lock.readLockFile();
      addTo(lock, 'z');
      const all = [idOf('a'), idOf('z'), idOf('b', OTHER)];
      expect(listed(lock)).toEqual(all);
      await expect(lock.skillLockMigrationSettled()).resolves.toBeUndefined();
      expect(storedLock().version).toBe(2);
      expect(storedIds()).toEqual(all);
      expect(setAside('v1')).toEqual(backups);
    },
  );

  test.each([
    [2, 'did not throw'],
    [3, 'newer'],
  ])(
    'never overwrites a version %i lock another process saves meanwhile',
    async (version, refusal) => {
      seedV1({ a: 'o/r' });
      const { lock } = await start();
      lock.readLockFile();
      const other = { version, skills: { [idOf('other')]: entry('other') } };
      writeLock(other);
      if (version === 3)
        expect(thrownCode(() => addTo(lock, 'z'))).toBe(refusal);
      await lock.skillLockMigrationSettled();
      expect(storedLock()).toEqual(other);
      expect(setAside('v1')).toHaveLength(1);
    },
  );

  test('a process that only reads repairs nothing, and the one that owns the store migrates', async () => {
    const v1 = seedV1({ x: 'o/r' });
    const { lock, mutations, service, store } = await start();
    mutations.resetSkillStoreMaintenanceForTests();
    const id = '0f0e0d0c-0b0a-4909-8807-060504030201';
    const custom = getSourceDir('custom:app');
    const unfinished = [
      join(custom, `.canopy-skill-stage-${id}`),
      join(custom, `.canopy-skill-swap-${id}`),
    ];
    for (const dir of unfinished) writeSkill(dir, 'paused');
    const intent = join(skillsDir(), `.canopy-uninstall-${id}.json`);
    fs.writeFileSync(intent, '{}');

    expect(service.loadSkills().success).toBe(true);
    await mutations.runSkillMutation(() => Promise.resolve());
    await store.recoverSkillStore();
    expect(lock.readLockFileStatus().status).toBe('refused');
    for (const file of [...unfinished, intent, flatDir('x')])
      expect(fs.existsSync(file)).toBe(true);
    expect(read(lockPath())).toBe(v1);

    fs.rmSync(intent);
    const changed = jest.fn();
    mutations.claimSkillStoreMaintenance(changed);
    await store.recoverSkillStore();
    expect(mutations.ownsSkillStoreMaintenance()).toBe(true);
    expect(changed).toHaveBeenCalled();
    expect(storedLock().version).toBe(2);
    expect(hasSkill(nestedDir('x'))).toBe(true);
  });
});

describe('uninstalling a skill the inventory does not list', () => {
  const X = { kind: 'skill' as const, sourceId: SOURCE, skillName: 'x' };
  const PERSONAL: WorkspaceContext = { kind: 'personal' };
  const selecting = (
    { sourceId, skillName }: { sourceId: string; skillName: string },
    pending: PreferencesData['pendingInstalledItemUninstalls'] = [],
  ): PreferencesData => ({
    ...DEFAULT_PREFERENCES,
    globalPluginSelections: {
      collectionIds: [],
      pluginRefs: [],
      skillRefs: [{ sourceId, skillName }],
    },
    pendingInstalledItemUninstalls: pending,
  });
  const callerContext = (): CanopyHandlerContext => ({
    requestId: 'uninstall-1',
    caller: {
      principalId: CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
      clientInstanceId: 'electron-main:installed-items',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: [],
    },
    metadata: {},
    signal: new AbortController().signal,
  });

  async function answerAsMain(
    body: InstalledItemHostRequestBody,
  ): Promise<unknown> {
    const service = await import('../skill-service');
    if (body.kind === 'inventoryRead' && body.read.mode === 'list')
      return {
        records: (service.loadSkills().data ?? []).map(
          ({ sourceId, name }) => ({
            ref: { kind: 'skill', sourceId, skillName: name },
            enabled: true,
            removable: true,
          }),
        ),
        marketplaces: [],
        deviceServerIds: [],
      };
    if (body.kind === 'skillRemove') {
      const { sourceId, skillName } = body.ref;
      const removed = await service.removeSkillForContext(sourceId, skillName);
      if (!removed.success) throw new Error(removed.error);
      return null;
    }
    if (body.kind === 'companionState')
      return body.state.mode === 'begin' ? { snapshotId: randomUUID() } : null;
    if (body.kind === 'selectionPrune' || body.kind === 'collectionEffect')
      return null;
    const { respondToInstalledItemHostRequest } =
      await import('../../installed-items/installed-item-host-handlers');
    const response = await respondToInstalledItemHostRequest(
      { requestId: randomUUID(), initiator: 'main', request: body },
      () => Promise.resolve(),
    );
    if (!response.ok) throw new Error(response.failure.message);
    const value: unknown = JSON.parse(response.valueJson);
    return value;
  }

  interface DaemonUninstall {
    readonly uninstall: (
      target?: typeof X,
    ) => Promise<InstalledItemUninstallCommitted>;
    readonly preferences: () => PreferencesData;
    readonly answerScopeChecks: () => Promise<unknown[]>;
  }
  async function daemonUninstall(
    initial: PreferencesData,
    scope: WorkspaceContext | null = null,
  ): Promise<DaemonUninstall> {
    jest.resetModules();
    jest.doMock('../../local-only/hosted-features', () => ({
      ...jest.requireActual<typeof HostedFeatures>(
        '../../local-only/hosted-features',
      ),
      organizationProjectsAvailable: (): boolean => false,
    }));
    await import('../skill-service');
    const { OperationService } =
      await import('@canopy/core-runtime/node/operations');
    const { createDaemonSkillWriteBundle } =
      await import('../../../../../core-daemon/src/skill-store-host');
    const { SKILL_HOST_PEER_GRANT } =
      await import('../../../../../core-daemon/src/skill-host-channel');
    const { createInstalledItemHostChannel } =
      await import('../../../../../core-daemon/src/installed-item-host-channel');
    const { createDaemonInstalledItemUninstall } =
      await import('../../../../../core-daemon/src/installed-item-uninstall');
    const { runSkillMutation } = await import('../skill-mutations');
    const bundle = createDaemonSkillWriteBundle({
      store: {
        dataRoot: getDataDir(),
        bundledSkillsDir: join(ownedRoot, 'no-bundled-skills'),
        brand: { internalName: 'test', displayName: 'Test' },
        logWarn: (): void => undefined,
      },
      operations: new OperationService({
        openLedger: (): Promise<never> =>
          Promise.reject(new Error('No ledger here.')),
      }),
    });
    await runSkillMutation(() => Promise.resolve());

    let preferences = initial;
    const held: DaemonWorkspaceContextHeld = {
      snapshot: {
        context: PERSONAL,
        revision: 1,
        organizations: [],
        accountEpoch: 1,
      },
      instanceId: 'core-1',
      accountId: null,
      organizationProjectsAvailable: scope !== null,
    };
    const service = createDaemonInstalledItemUninstall({
      dataRoot: getDataDir(),
      workspaceContext: () => ({
        hold: <T>(
          work: (current: DaemonWorkspaceContextHeld) => Promise<T>,
        ): Promise<T> => work(held),
      }),
      preferences: () => ({
        readTyped: (): ReturnType<
          InstalledItemUninstallPreferences['readTyped']
        > => Promise.resolve({ preferences, authority: 'ok' }),
        updateTyped: (
          updater,
        ): ReturnType<InstalledItemUninstallPreferences['updateTyped']> => {
          const previous = preferences;
          preferences = { ...previous, ...updater(previous) };
          return Promise.resolve({ previous, next: preferences });
        },
      }),
      slot: {
        run: (operation) => operation(),
        codex: () => Promise.reject(new Error('No Codex here.')),
      },
      harnessRecords: () => ({
        updateHarnessRecords: (): Promise<{ removed: boolean }> =>
          Promise.resolve({ removed: true }),
      }),
      claudeLauncher: () => undefined,
      skillInstallState: () => bundle.skillInstallState,
      readHarnessRecords: () => Promise.resolve({}),
      channel: {
        ...createInstalledItemHostChannel(),
        request: (_initiator, body) => answerAsMain(body),
      },
      log: () => undefined,
    });
    const instructions = service.module.handlers.instructions as Record<
      string,
      (params: unknown, context: CanopyHandlerContext) => Promise<unknown>
    >;

    return {
      preferences: () => preferences,
      uninstall: async (target = X) =>
        InstalledItemUninstallCommittedSchema.parse(
          await instructions['core.catalog.installedItems.uninstall'](
            {
              request: { target, ...(scope && { context: scope }) },
              initiator: 'main',
              admission: {
                admissionId: randomUUID(),
                accountId: null,
                scope,
                strictRevision: false,
                recheck: false,
              },
            },
            callerContext(),
          ),
        ),
      answerScopeChecks: async () => {
        const checks: unknown[] = [];
        const peer = callerContext();
        const context: CanopyHandlerContext = {
          ...peer,
          caller: { ...peer.caller, grants: [SKILL_HOST_PEER_GRANT] },
          lease: { leaseId: 'lease-1' },
        };
        const { instructions: answers, streams } = bundle.channel.handlers;
        await streams['core.catalog.skillHost.requests']({}, context, {
          emit: (request) => {
            checks.push(request);
            if (request.method === 'assertStoredSkillContext') {
              const { parentId, requestId, method } = request;
              const reply = { parentId, requestId, method, ok: true as const };
              void Promise.resolve().then(() =>
                answers['core.catalog.skillHost.respond'](
                  { reply: { ...reply, result: {} } },
                  context,
                ),
              );
            }
            return { daemonEpoch: 'test', sequence: checks.length };
          },
          emitAt: () => null,
          end: () => undefined,
          endAt: () => undefined,
        });
        return checks;
      },
    };
  }

  const UNREADABLE =
    "Couldn't uninstall this skill because the list of installed skills couldn't be read. Try again.";
  const NEWER =
    "Couldn't uninstall this skill because a newer version of the app saved the list of installed skills. Update the app, then try again.";
  const FOLDER_KEPT =
    "Couldn't remove this skill's folder, so its saved references were kept. Make sure the folder isn't a link and isn't in use by another app, then try again.";
  const refused = (message: string, target: object = X): object => ({
    kind: 'committed',
    removed: [],
    errors: [
      { target, code: 'uninstall_incomplete', message, retryable: true },
    ],
  });
  const removed = (target: object = X): object => ({
    kind: 'committed',
    removed: [target],
    errors: [],
  });
  const FORGOTTEN = {
    globalPluginSelections: { skillRefs: [] },
    pendingInstalledItemUninstalls: [],
  };
  const others = {
    [idOf('w')]: ['another damaged entry'],
    [idOf('y')]: entry('y'),
    'no-separator': null,
  };
  const outsideDir = (): string => join(ownedRoot, 'outside');
  function seedDamagedEntry(damaged: unknown, name = 'x'): string {
    for (const other of ['w', 'y']) writeSkill(nestedDir(other), other);
    return writeLock({
      version: 2,
      skills: { ...others, [idOf(name)]: damaged },
    });
  }
  function expectOthersKept(): void {
    expect(storedLock()).toEqual({ version: 2, skills: others });
    for (const name of ['w', 'y']) expect(hasSkill(nestedDir(name))).toBe(true);
  }
  afterEach(() => {
    jest.dontMock('../../local-only/hosted-features');
    jest.dontMock('../../canopy-runtime/electron-daemon-access');
    jest.dontMock('../../canopy-runtime/electron-daemon-health');
    jest.dontMock('../../lib/workspace-context-service');
    jest.doMock('../../lib/daemon-skill-write-route', () =>
      jest
        .requireActual<typeof InProcessSkillWriteRoute>(
          './in-process-skill-write-route',
        )
        .inProcessSkillWriteRouteModule(),
    );
    fs.rmSync(outsideDir(), { recursive: true, force: true });
  });

  test.each<[string, string, () => string]>([
    ['damaged', UNREADABLE, (): string => writeLock('{ not json')],
    [
      'from a newer version',
      NEWER,
      (): string => writeLock({ version: 3, skills: {} }),
    ],
    [
      'an old one that cannot be migrated',
      UNREADABLE,
      (): string => seedV1({ x: 'o/r' }),
    ],
  ])(
    'removes nothing and keeps saved references while the lock is %s',
    async (_case, message, seed) => {
      writeSkill(nestedDir('x'), 'x');
      const lock = seed();
      const before = selecting(X);
      const daemon = await daemonUninstall(before);
      expect(await daemon.uninstall()).toMatchObject(refused(message));
      expect(daemon.preferences()).toEqual(before);
      expect(hasSkill(nestedDir('x'))).toBe(true);
      expect(read(lockPath())).toBe(lock);
    },
  );

  test('a pending uninstall waits for a damaged lock and finishes once it is readable', async () => {
    writeSkill(nestedDir('x'), 'x');
    writeLock('{ not json');
    const before = selecting(X, [{ target: X, refs: [X] }]);
    const daemon = await daemonUninstall(before);
    expect(await daemon.uninstall()).toMatchObject(refused(UNREADABLE));
    expect(daemon.preferences()).toEqual(before);
    writeV2('x', 'y');
    expect(await daemon.uninstall()).toMatchObject(removed());
    expect(daemon.preferences()).toMatchObject(FORGOTTEN);
    expect(fs.existsSync(nestedDir('x'))).toBe(false);
    expect(storedIds()).toEqual([idOf('y')]);
  });

  test.each<[string, typeof X, () => void]>([
    ['with no lock at all', X, (): void => undefined],
    [
      'from the custom source, whatever the lock holds',
      { ...X, sourceId: 'custom:app' },
      (): unknown => writeLock('{ not json'),
    ],
    [
      'the lock never held, leaving its stray folder',
      X,
      (): void => {
        writeSkill(nestedDir('x'), 'x');
        writeLock({ version: 2, skills: others });
      },
    ],
  ])(
    'forgets the saved references of a skill %s',
    async (_case, target, seed) => {
      seed();
      const before = tree();
      const daemon = await daemonUninstall(selecting(target));
      expect(await daemon.uninstall(target)).toMatchObject(removed(target));
      expect(daemon.preferences()).toMatchObject(FORGOTTEN);
      expect(tree()).toMatchObject(before);
    },
  );

  test.each<[string, unknown, boolean]>([
    ['is not an object', null, true],
    ['is not an object and whose folder is gone', null, false],
    [
      'points outside the skills folder',
      {
        source: 7,
        sourceType: 'github',
        sourceId: '../../outside',
        skillPath: '../../outside',
      },
      true,
    ],
  ])(
    'uninstalls only the skill whose lock entry %s',
    async (_case, damaged, present) => {
      seedDamagedEntry(damaged);
      if (present) writeSkill(nestedDir('x'), 'x');
      writeSkill(outsideDir(), 'outside');
      const daemon = await daemonUninstall(selecting(X));
      expect(await daemon.uninstall()).toMatchObject(removed());
      expect(fs.existsSync(nestedDir('x'))).toBe(false);
      expectOthersKept();
      expect(hasSkill(outsideDir())).toBe(true);
      expect(daemon.preferences()).toMatchObject(FORGOTTEN);
    },
  );

  test('keeps a skill whose folder is in use, and finishes on a retry', async () => {
    const lock = seedDamagedEntry(null);
    const dir = nestedDir('x');
    writeSkill(dir, 'x');
    const rename = realFs.renameSync;
    jest.spyOn(realFs, 'renameSync').mockImplementation((from, to) => {
      if (from === dir) throw failure('EBUSY');
      rename(from, to);
    });
    const before = selecting(X);
    const daemon = await daemonUninstall(before);
    expect(await daemon.uninstall()).toMatchObject(refused(FOLDER_KEPT));
    expect(daemon.preferences()).toEqual({
      ...before,
      pendingInstalledItemUninstalls: [{ target: X, refs: [X] }],
    });
    expect(hasSkill(dir)).toBe(true);
    expect(read(lockPath())).toBe(lock);
    jest.restoreAllMocks();
    expect(await daemon.uninstall()).toMatchObject(removed());
    expect(fs.existsSync(dir)).toBe(false);
    expectOthersKept();
    expect(daemon.preferences()).toMatchObject(FORGOTTEN);
  });

  test.each<[string, string, () => string]>([
    [
      'links out of the skills folder',
      'x',
      (): string => {
        writeSkill(join(outsideDir(), 'x'), 'x');
        fs.mkdirSync(skillsDir(), { recursive: true });
        fs.symlinkSync(outsideDir(), getSourceDir(SOURCE), 'junction');
        return join(outsideDir(), 'x');
      },
    ],
    [
      'is named to leave its source folder',
      '..',
      (): string => {
        writeSkill(nestedDir('y'), 'y');
        return nestedDir('y');
      },
    ],
  ])(
    'deletes nothing for a damaged entry whose folder %s',
    async (_case, skillName, seed) => {
      const kept = seed();
      const target = { ...X, skillName };
      const lock = writeLock({
        version: 2,
        skills: { ...others, [idOf(skillName)]: null },
      });
      const before = selecting(target);
      const daemon = await daemonUninstall(before);
      expect(await daemon.uninstall(target)).toMatchObject({
        removed: [],
        errors: [{ target, message: FOLDER_KEPT }],
      });
      expect(hasSkill(kept)).toBe(true);
      expect(read(lockPath())).toBe(lock);
      expect(daemon.preferences().globalPluginSelections).toEqual(
        before.globalPluginSelections,
      );
    },
  );

  test('an uninstall in a workspace waits until its scope can be checked', async () => {
    seedDamagedEntry(null);
    writeSkill(nestedDir('x'), 'x');
    const before = selecting(X, [{ target: X, refs: [X], context: PERSONAL }]);
    const daemon = await daemonUninstall(before, PERSONAL);
    expect(await daemon.uninstall()).toMatchObject({
      removed: [],
      errors: [{ code: 'uninstall_incomplete', retryable: true }],
    });
    expect(daemon.preferences()).toEqual(before);
    expect(hasSkill(nestedDir('x'))).toBe(true);
    const checks = await daemon.answerScopeChecks();
    expect(await daemon.uninstall()).toMatchObject(removed());
    expect(checks).toMatchObject([
      {
        method: 'assertStoredSkillContext',
        params: { localId: idOf('x'), context: PERSONAL },
      },
    ]);
    expect(fs.existsSync(nestedDir('x'))).toBe(false);
    expectOthersKept();
    expect(daemon.preferences()).toMatchObject(FORGOTTEN);
  });

  test('the app is ready to answer scope checks before it sends a scoped uninstall', async () => {
    jest.resetModules();
    const calls: string[] = [];
    const signal = new AbortController().signal;
    const connection = {
      signal,
      client: {
        signal,
        identity: {},
        manifest: { has: (): boolean => true },
        openStream: (): Promise<unknown> =>
          Promise.resolve({
            onFrame: (): (() => void) => () => undefined,
            close: (): void => undefined,
          }),
        instruction: (name: string): Promise<never> => {
          calls.push(name);
          return Promise.reject(new Error('stopped after the send'));
        },
      },
    };
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonConnections: (): object => ({
        get: () => Promise.resolve(connection),
      }),
      getElectronDaemonFilesContext: (): Promise<object> =>
        Promise.resolve({
          authorityId: 'local-desktop',
          canonicalDataRoot: getDataDir(),
        }),
      isAdmittedAnotherBuildDaemon: (): boolean => false,
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): object => ({ isLatched: () => false }),
    }));
    jest.doMock('../../lib/workspace-context-service', () => ({
      getWorkspaceContextService: (): object => ({ accountId: () => null }),
    }));
    jest.doMock('../../lib/daemon-skill-write-route', () => ({
      openSkillHostBridge: (): Promise<void> => {
        calls.push('open the skill host');
        return Promise.resolve();
      },
    }));
    const { uninstallInstalledItemOnDaemon } =
      await import('../../lib/daemon-installed-item-uninstall-route');
    for (const requestedScope of [PERSONAL, null])
      await expect(
        uninstallInstalledItemOnDaemon({
          request: { target: X },
          initiator: 'agent',
          agentAdmission: {
            validateCurrent: () => Promise.resolve(),
            requestedScope,
          },
        }),
      ).rejects.toThrow('stopped after the send');
    expect(calls).toEqual([
      'open the skill host',
      'core.catalog.installedItems.uninstall',
      'core.catalog.installedItems.uninstall',
    ]);
  });
});
