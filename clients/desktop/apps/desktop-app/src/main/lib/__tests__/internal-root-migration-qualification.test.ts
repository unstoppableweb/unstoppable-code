import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { promises as fsPromises } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { activatePreferencesOwnerFlip } from '@canopy/core-runtime/node/preferences/owner-flip-activation';
import { FLIP_BACKUP_READ_LIMIT_BYTES } from '@canopy/core-runtime/node/preferences/silent-restore';
import { assertRowWritable } from '@canopy/core-runtime/node/pipeline/store';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import type * as Ownership from '@canopy/core-runtime/storage/storage-ownership.generated';
import { PREFERENCE_SAVE_RULE_CASES } from '@canopy/protocol/canopy-core/core/config/testing';
import type * as PreferencesIpcModule from '../../ipc/preferences';
import type * as Workers from '../../ledger/__tests__/fixtures/tsx-worker-threads';
import type * as PathsModule from '../paths';
import type * as PreferencesStoreModule from '../preferences-store';
import { registerBoundCopyReclaimSuite } from './bound-copy-reclaim-suite';
import { defineComposedMigrationCases } from './fixtures/composed-internal-root-migration';

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof Workers>(
      '../../ledger/__tests__/fixtures/tsx-worker-threads',
    )
    .createTsxWorkerThreads(),
);

const requested =
  process.env.CANOPY_INTERNAL_ROOT_MIGRATION_QUALIFICATION === '1';
(requested ? describe : describe.skip)(
  'CAN-5942 manual exact-head composed qualification',
  () => {
    const root = resolve('.');
    const git = process.platform === 'win32' ? 'git.exe' : 'git';
    let revision = '';
    const hashes: Record<string, string> = {};
    const sha256 = async (file: string): Promise<string> =>
      createHash('sha256')
        .update(await readFile(join(root, file)))
        .digest('hex');
    async function assertExactHead(): Promise<void> {
      expect(
        (
          await promisify(execFile)(git, ['rev-parse', 'HEAD'], { cwd: root })
        ).stdout.trim(),
      ).toBe(revision);
      const dirty = await promisify(execFile)(
        git,
        ['status', '--porcelain', '--untracked-files=normal'],
        { cwd: root },
      );
      if (dirty.stdout.trim())
        throw new Error('Commit the exact qualification head first');
      for (const [file, hash] of Object.entries(hashes))
        expect(await sha256(file)).toBe(hash);
    }
    beforeAll(async () => {
      if (process.platform !== 'win32' && process.platform !== 'linux')
        throw new Error(
          'Composed qualification requires native Windows or Linux',
        );
      if (process.platform === 'linux' && process.getuid?.() === 0)
        throw new Error('Qualify with a non-root user');
      revision = (
        await promisify(execFile)(git, ['rev-parse', 'HEAD'], { cwd: root })
      ).stdout.trim();
      await assertExactHead();
      for (const file of [
        `.cache/native-owned-child/${process.platform}-${process.arch}/core-owned-child.node`,
        'scripts/build-owned-child.mjs',
      ])
        hashes[file] = await sha256(file);
      if (process.platform === 'win32') {
        await promisify(execFile)(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            "import { assertProcessHelper } from './scripts/lib/windows-process-helper.mjs'; assertProcessHelper(process.cwd());",
          ],
          { cwd: root, timeout: 15_000 },
        );
        hashes['.cache/bin/win32-x64/canopy-process-identity.exe'] =
          await sha256('.cache/bin/win32-x64/canopy-process-identity.exe');
      }
    }, 30_000);
    const outcomes = defineComposedMigrationCases({
      wholeHost: true,
      assertExactHead,
    });
    afterAll(async () => {
      let exactHead = false;
      try {
        if (revision) {
          await assertExactHead();
          exactHead = true;
        }
      } catch {}
      const expected = [
        ...['prepared', 'building', 'exposure', 'complete', 'rebuilding'].map(
          (scenario) => ({
            brand: 'canopy',
            scenario,
            outcome: 'phase-interrupted',
          }),
        ),
        ...['source-settled', 'copy', 'publication', 'restoring-external'].map(
          (scenario) => ({
            brand: 'unstoppable-code',
            scenario,
            outcome: 'phase-interrupted',
          }),
        ),
        ...['canopy', 'unstoppable-code'].map((brand) => ({
          brand,
          scenario: 'W5 + Git',
          outcome: 'composed-complete',
        })),
        ...['commit', 'reservation'].map((state) => ({
          brand: 'canopy',
          scenario: `unresolved ${state}`,
          outcome: 'recovery-required',
        })),
        {
          brand: 'canopy',
          scenario: 'uncomposed',
          outcome: 'uncomposed-refused',
        },
      ];
      const qualified =
        exactHead &&
        expected.every(
          (row) =>
            outcomes.filter(
              (actual) =>
                actual.brand === row.brand &&
                actual.scenario === row.scenario &&
                actual.outcome === row.outcome,
            ).length === 1,
        ) &&
        !outcomes.some((row) => row.outcome.endsWith('refusal-only'));
      const receipt = JSON.stringify({
        status: qualified ? 'qualified' : 'incomplete',
        revision,
        platform: process.platform,
        arch: process.arch,
        os: release(),
        node: process.version,
        hashes,
        outcomes,
      });
      if (process.env.CANOPY_INTERNAL_ROOT_MIGRATION_RECEIPT)
        await writeFile(
          process.env.CANOPY_INTERNAL_ROOT_MIGRATION_RECEIPT,
          receipt,
        );
      process.stdout.write(`CAN-5942 qualification receipt: ${receipt}\n`);
      expect(qualified).toBe(true);
    }, 30_000);
  },
);

describe('saved preferences across app versions', () => {
  const PRIMARY = 'preferences.json';
  const LAST_GOOD = 'preferences.last-good.json';
  const GENERATION = 'preferences.generation.json';
  const COPIES = 'backups/preferences';
  const RESET_BACKUP =
    'preferences.backup-2026-12-20T10-00-00-000Z-0f1e2d3c.json';
  const LATER_RESET_BACKUP =
    'preferences.backup-2026-12-21T10-00-00-000Z-1a2b3c4d.json';
  const RESET_MARK = { reason: 'version', actualVersion: 2 };
  const roots: string[] = [];

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const root of roots.splice(0))
      await rm(root, { recursive: true, force: true });
  });

  async function newRoot(files: Record<string, string> = {}): Promise<string> {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'preferences-'));
    roots.push(root);
    await save(root, files);
    return root;
  }

  async function save(
    root: string,
    files: Record<string, string>,
  ): Promise<void> {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), text);
    }
  }

  const envelope = (
    version: number,
    generation: number,
    preferences: object,
    extra: object = {},
  ): string => JSON.stringify({ version, generation, preferences, ...extra });
  const generationRecord = (generation: number): string =>
    JSON.stringify({ version: 1, generation });
  const profile = (
    version: number,
    preferences: object = { editorFont: 'dark' },
  ): Record<string, string> => ({
    [PRIMARY]: envelope(version, 3, preferences),
    [LAST_GOOD]: envelope(version, 3, preferences),
    [GENERATION]: generationRecord(3),
  });

  async function filesIn(folder: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const entry of await readdir(folder, { withFileTypes: true }))
      if (entry.isFile())
        files[entry.name] = await readFile(join(folder, entry.name), 'utf8');
    return files;
  }

  async function readJson(root: string, name: string): Promise<object> {
    const parsed: unknown = JSON.parse(
      await readFile(join(root, name), 'utf8'),
    );
    if (typeof parsed !== 'object' || parsed === null)
      throw new Error(`${name} is not a record`);
    return parsed;
  }

  const normalize = (
    payload: Record<string, unknown>,
  ): Record<string, unknown> => ({
    usageData: { productAnalytics: true },
    ...payload,
    editorFont: payload.editorFont ?? 'default',
  });
  type Repository = ReturnType<typeof createDaemonPreferences>['repository'];
  const service = (root: string): Repository =>
    createDaemonPreferences({
      dataRoot: root,
      codec: {
        defaults: normalize({}),
        normalize,
        project: normalize,
        inspect: () => null,
        merge: (existing, patch) => normalize({ ...existing, ...patch }),
      },
      usageDataKeys: ['productAnalytics'],
      syncDirectory: () => Promise.resolve('flushed'),
      writeVersion: 2,
      lastGoodWriteVersion: 1,
      log: { error: jest.fn(), warn: jest.fn() },
    }).repository;
  const fontOf = async (repository: Repository): Promise<unknown> =>
    (await repository.read('persisted')).editorFont;

  async function upgrade(
    root: string,
    overrides: Partial<Parameters<typeof activatePreferencesOwnerFlip>[0]> = {},
  ): ReturnType<typeof activatePreferencesOwnerFlip> {
    const repository = service(root);
    try {
      return await activatePreferencesOwnerFlip({
        dataRoot: root,
        repository,
        preFlipWriters: () => Promise.resolve([]),
        quiesce: (operation) => operation(),
        isOutsideCheckouts: () => true,
        syncDirectory: () => Promise.resolve('flushed'),
        flushRequiresWriteHandle: process.platform === 'win32',
        log: { error: jest.fn(), warn: jest.fn() },
        ...overrides,
      });
    } finally {
      await repository.flush();
    }
  }

  async function upgradedRoot(): Promise<string> {
    const root = await newRoot(profile(1));
    expect((await upgrade(root)).kind).toBe('activated');
    return root;
  }

  it('moves a profile to the new format through a crash, keeping one copy of the old files and every other backup', async () => {
    const old = profile(1);
    const earlier = `${COPIES}/pre-format-v2-20261201T000000000Z-feedface`;
    const abandoned = 'owner-flip-20261101T000000000Z-0badc0de';
    const root = await newRoot(old);
    for (const [name, text] of Object.entries(old))
      await save(root, { [`${earlier}/${name}`]: text });
    for (let day = 1; day <= 8; day += 1)
      await save(root, {
        [`preferences.backup-2026-12-0${day}T00-00-00-000Z-c0${day}.json`]:
          '{}',
      });
    const abandon = (): Promise<void> =>
      save(root, { [`${COPIES}/${abandoned}/${PRIMARY}`]: '{}' });

    await abandon();
    await expect(
      upgrade(root, {
        checkpoint: (point) => {
          if (point === 'backed-up') throw new Error('power cut');
        },
      }),
    ).rejects.toThrow('power cut');
    expect(await filesIn(root)).toMatchObject(old);
    await abandon();
    const outcome = await upgrade(root);
    if (outcome.kind !== 'activated') throw new Error(outcome.kind);
    await pruneDamagedCopies({
      directory: root,
      prefix: 'preferences.backup-',
      suffix: '.json',
      uniqueTail: true,
    });

    const copy = outcome.backup.backupPath;
    expect((await readdir(join(root, COPIES))).sort()).toEqual(
      [basename(copy), basename(earlier)].sort(),
    );
    expect(await filesIn(join(root, copy))).toEqual(old);
    expect(await filesIn(join(root, earlier))).toEqual(old);
    expect(await readJson(root, PRIMARY)).toMatchObject({
      version: 2,
      preferences: { editorFont: 'dark' },
    });
    expect((await upgrade(root)).kind).toBe('active');
  });

  it('finishes the move on the next launch when the old files could not be backed up', async () => {
    const root = await newRoot(profile(1));
    expect(
      await upgrade(root, {
        syncDirectory: () => Promise.resolve('unsupported'),
      }),
    ).toMatchObject({ kind: 'pending', step: 'backup' });
    expect(await readdir(join(root, COPIES))).toEqual([]);
    expect(await fontOf(service(root))).toBe('dark');
    expect((await upgrade(root)).kind).toBe('activated');
  });

  const itWithLinks = process.platform === 'win32' ? it.skip : it;

  itWithLinks(
    'trusts the ownership record through a linked data folder, never one that links out of it',
    async () => {
      const root = await upgradedRoot();
      const linkedRoot = join(await newRoot(), 'linked');
      await symlink(root, linkedRoot);
      expect((await upgrade(linkedRoot)).kind).toBe('active');
      await expect(
        assertRowWritable(linkedRoot, 'preferences', 'daemon'),
      ).resolves.toBeUndefined();

      for (const linked of [
        'storage-records/preferences/owner-flip.json',
        'storage-records/preferences',
      ]) {
        const target = await upgradedRoot();
        const outside = join(await newRoot(), 'moved');
        await rename(join(target, linked), outside);
        await symlink(outside, join(target, linked));
        expect((await upgrade(target)).kind).toBe('record-unreadable');
      }
    },
  );

  const resetProfile = {
    [PRIMARY]: JSON.stringify({ version: 1, preferences: {} }),
    [GENERATION]: generationRecord(4),
    [RESET_BACKUP]: envelope(
      2,
      4,
      { editorFont: 'dark' },
      { __error: RESET_MARK, rawContent: '{"version":2}' },
    ),
  };
  const backup = (
    generation: number,
    mark: unknown,
    preferences: object = {},
  ): Record<string, string> => ({
    [RESET_BACKUP]: envelope(
      2,
      generation,
      { editorFont: 'planted', ...preferences },
      mark === undefined ? {} : { __error: mark },
    ),
  });
  const replaceBackup =
    (put: (path: string, text: string) => Promise<unknown>) =>
    async (root: string): Promise<void> => {
      const path = join(root, RESET_BACKUP);
      const text = await readFile(path, 'utf8');
      await rm(path);
      await put(path, text);
    };

  it.each<[string, Record<string, string>]>([
    ['is not marked as a version reset', backup(4, undefined)],
    ['was made for damaged content', backup(4, { reason: 'syntax' })],
    [
      'was made for a newer format',
      backup(4, { ...RESET_MARK, actualVersion: 3 }),
    ],
    ['has a malformed mark', backup(4, 'version')],
    ['claims a later save', backup(5, RESET_MARK)],
    ['is from an earlier save', backup(3, RESET_MARK)],
    ['has no readable save record', { [GENERATION]: '{' }],
    [
      'is too large',
      backup(4, RESET_MARK, {
        padding: 'x'.repeat(FLIP_BACKUP_READ_LIMIT_BYTES),
      }),
    ],
  ])('does not restore a backup that %s', async (_reason, files) => {
    const root = await newRoot({ ...resetProfile, ...files });
    expect(await fontOf(service(root))).toBe('default');
  });

  itWithLinks(
    'does not restore a backup that is a link or a folder',
    async () => {
      const outside = await newRoot();
      for (const plant of [
        replaceBackup((path) => mkdir(path)),
        ...[
          (path: string): string => `${path}.held`,
          (): string => join(outside, 'held'),
        ].map((held) =>
          replaceBackup(async (path, text) => {
            await writeFile(held(path), text);
            await symlink(held(path), path);
          }),
        ),
      ]) {
        const root = await newRoot(resetProfile);
        await plant(root);
        expect(await fontOf(service(root))).toBe('default');
      }
    },
  );

  it('restores preferences an older app reset, each time it resets them', async () => {
    const root = await newRoot(resetProfile);
    const running = service(root);
    expect(await fontOf(running)).toBe('dark');
    await save(root, { [GENERATION]: generationRecord(5) });
    expect(await fontOf(running)).toBe('dark');
    await save(root, {
      [LATER_RESET_BACKUP]: envelope(
        2,
        5,
        { editorFont: 'light' },
        { __error: RESET_MARK },
      ),
    });
    expect(await fontOf(running)).toBe('light');
    expect((await upgrade(root)).kind).toBe('activated');
    expect(await readJson(root, PRIMARY)).toMatchObject({
      version: 2,
      preferences: { editorFont: 'light' },
    });
  });

  it('keeps the recovery copy readable by the previous app and recovers a damaged file from it', async () => {
    const root = await upgradedRoot();
    const running = service(root);
    await Promise.all(
      ['one', 'two'].map((editorFont) =>
        running.update(() => ({ editorFont })),
      ),
    );
    await running.flush();
    const saved = await readJson(root, PRIMARY);
    expect(saved).toMatchObject({
      version: 2,
      preferences: { editorFont: 'two' },
    });
    expect(await readJson(root, LAST_GOOD)).toEqual({ ...saved, version: 1 });

    await save(root, { [PRIMARY]: '{"version": 2, "gener' });
    expect(await fontOf(service(root))).toBe('two');
    expect(await readJson(root, PRIMARY)).toMatchObject(saved);
  });

  it.each(['["productAnalytics"]', '{'])(
    'rewrites a recovery copy the previous app cannot read without changing stored consent (%s)',
    async (denials) => {
      const root = await upgradedRoot();
      const saved = await readJson(root, PRIMARY);
      await save(root, {
        [LAST_GOOD]: JSON.stringify(saved),
        [`${PRIMARY}.usage-data-denied.json`]: denials,
      });
      const restarted = service(root);
      expect(await restarted.refreshLastGoodVersion()).toBe(true);
      await restarted.flush();
      expect(await readJson(root, LAST_GOOD)).toEqual({ ...saved, version: 1 });
      expect(await restarted.refreshLastGoodVersion()).toBe(false);

      const stale = envelope(2, 1, { editorFont: 'old' });
      await save(root, { [LAST_GOOD]: stale });
      expect(await restarted.refreshLastGoodVersion()).toBe(false);
      expect(await readFile(join(root, LAST_GOOD), 'utf8')).toBe(stale);
    },
  );

  it('starts from defaults when nothing was ever saved, recovers a missing file, and reports a recovery copy it cannot read', async () => {
    const recovery = {
      [LAST_GOOD]: profile(1)[LAST_GOOD],
      [GENERATION]: generationRecord(3),
    };
    const unread: unknown = expect.stringContaining('could not be read');
    for (const [files, font, reported] of [
      [{}, 'default', null],
      [recovery, 'dark', { reason: 'read' }],
      [
        { ...recovery, [LAST_GOOD]: '{' },
        'default',
        {
          reason: 'read',
          message: unread,
        },
      ],
    ] as const) {
      const repository = service(await newRoot(files));
      expect(await fontOf(repository)).toBe(font);
      const error = repository.peekLoadError();
      if (reported) expect(error).toMatchObject(reported);
      else expect(error).toBeNull();
    }
  });

  it('refuses to save over preferences from a newer app and leaves every file alone', async () => {
    const root = await upgradedRoot();
    await save(root, { [PRIMARY]: envelope(3, 9, { editorFont: 'new' }) });
    const before = await filesIn(root);
    const older = service(root);
    await older.read('persisted');
    expect(older.peekLoadError()).toMatchObject({ reason: 'version' });
    await expect(older.update(() => ({ editorFont: 'x' }))).rejects.toThrow();
    await older.flush();
    expect(await filesIn(root)).toEqual(before);
  });

  it.each([
    [true, 'r+'],
    [false, 'r'],
  ])(
    'backs up on a host whose flush needs a writable file: %s',
    async (flushRequiresWriteHandle, expected) => {
      const root = await newRoot(profile(1));
      const opened = jest.spyOn(fsPromises, 'open');
      const outcome = await upgrade(root, { flushRequiresWriteHandle });
      expect(outcome.kind).toBe('activated');
      const modes = opened.mock.calls.flatMap(([path, mode]) =>
        dirname(dirname(String(path))) === join(root, COPIES) ? [mode] : [],
      );
      expect([...new Set(modes)]).toEqual([expected]);
    },
  );

  async function loadApp(root: string): Promise<{
    store: typeof PreferencesStoreModule;
    ipc: typeof PreferencesIpcModule;
  }> {
    let loaded: typeof PreferencesStoreModule | undefined;
    let ipc: typeof PreferencesIpcModule | undefined;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../paths', (): typeof PathsModule => ({
        ...jest.requireActual<typeof PathsModule>('../paths'),
        getPreferencesFilePath: (): string => join(root, PRIMARY),
        getClientPreferencesFilePath: (): string =>
          join(root, 'client-preferences.json'),
      }));
      const ownership =
        '@canopy/core-runtime/storage/storage-ownership.generated';
      jest.doMock(ownership, () => {
        const actual = jest.requireActual<typeof Ownership>(ownership);
        return {
          ...actual,
          STORAGE_OWNERSHIP: actual.STORAGE_OWNERSHIP.map((row) =>
            row.id === 'preferences'
              ? {
                  ...row,
                  transitionOwner: 'legacy',
                  currentWriters: ['electron_main'],
                }
              : row,
          ),
        };
      });
      jest.doMock('../native-crash-policy', () => ({
        nativeCrashAnnotation: {
          suspendForOptOut: jest.fn(),
          resumeAfterOptIn: jest.fn(),
        },
      }));
      jest.doMock('../../power/wake-lock-service', () => ({
        getWakeLockService: (): object => ({ setEnabled: jest.fn() }),
      }));
      jest.doMock('../preferences-broadcast', () => ({
        broadcastPreferencesSynced: jest.fn(),
        broadcastPreferencesChanged: jest.fn(),
      }));
      loaded = await import('../preferences-store');
      ipc = await import('../../ipc/preferences');
      jest.dontMock(ownership);
    });
    for (const path of [
      '../paths',
      '../native-crash-policy',
      '../../power/wake-lock-service',
      '../preferences-broadcast',
    ])
      jest.dontMock(path);
    if (!loaded || !ipc) throw new Error('The preferences did not load');
    return { store: loaded, ipc };
  }

  it('the app reads every field of both stored formats, and saves in the older one', async () => {
    const chosen = {
      ...DEFAULT_PREFERENCES,
      fileAutoSave: true,
      theme: 'ocean',
      colorMode: 'dark',
      uiScale: 125,
      sidebarWidth: 300,
      sidebarCollapsed: true,
      windowBounds: { x: 10, y: 20, width: 1200, height: 800 },
      disabledPipelineIds: ['pipeline-a', 'pipeline-b'],
      onboardingCompleted: ['v1'],
    };
    const root = await newRoot(profile(1, chosen));
    const { store } = await loadApp(root);
    try {
      const first = await store.readPersistedPreferencesFile();
      expect(first).toMatchObject({ fileAutoSave: true, sidebarWidth: 300 });
      await save(root, profile(2, chosen));
      expect(await store.readPersistedPreferencesFile()).toEqual(first);
      const kept: unknown = JSON.parse(
        JSON.stringify({ ...chosen, fileAutoSave: false }),
      );
      await store.updatePreferencesFile(() => ({ fileAutoSave: false }));
      await store.flushPreferencesWrites();
      for (const name of [PRIMARY, 'preferences.last-good.json'])
        expect(await readJson(root, name)).toMatchObject({
          version: 1,
          preferences: kept,
        });
    } finally {
      await store.flushPreferencesWrites();
      store.stopPreferencesGenerationStamp();
    }
  }, 30_000);

  const refusals: Readonly<Record<string, RegExp>> = {
    approvalDefaults: /setApprovalDefaultPreference/,
    claudeModAdmissions: /typed Claude Mod admission service/,
    claudeModsDisabled: /typed Claude Mod admission service/,
    claudeProjectServerAdmissions: /project's plugin servers/,
    claudeProjectServerRefusals: /project's plugin servers/,
    accountProxyConnection: /accountProxy\.connect/,
    copilotAccount: /copilotConnection\.connect/,
    cursorEnabled: /cursorConnection\.connect/,
    browserSharedProfile: /browserProfiles\./,
  };

  it('refuses or ignores in a settings save what another setting owns, and leaves it as it was stored', async () => {
    const given = {
      pluginId: 'tidy@market',
      contentDigest: `sha256:${'a'.repeat(64)}`,
      admittedAt: '2026-12-28T00:00:00.000Z',
    };
    const consents = {
      claudeModAdmissions: [given],
      claudeProjectServerAdmissions: [{ ...given, folder: '/work' }],
      claudeProjectServerRefusals: [
        {
          pluginId: 'other@market',
          contentDigest: given.contentDigest,
          folder: '/work',
          refusedAt: given.admittedAt,
        },
      ],
    };
    const root = await newRoot(
      profile(1, { ...DEFAULT_PREFERENCES, ...consents }),
    );
    const { store, ipc } = await loadApp(root);
    const stored = async (): Promise<Record<string, unknown>> => ({
      ...(await store.readPreferencesFile()),
    });
    try {
      expect(await stored()).toMatchObject(consents);
      for (const { name, patch, outcome } of PREFERENCE_SAVE_RULE_CASES) {
        const before = await stored();
        const error: unknown = await ipc.savePreferencesPatch(patch).then(
          () => undefined,
          (refused: unknown) => refused,
        );
        const after = await stored();
        const kept =
          'refused' in outcome ? Object.keys(patch) : outcome.dropped;
        expect({ name, stored: kept.map((key) => after[key]) }).toEqual({
          name,
          stored: kept.map((key) => before[key]),
        });
        if ('refused' in outcome)
          expect(String(error)).toMatch(
            refusals[outcome.refused] ?? /no refusal is known/,
          );
        else expect({ name, error }).toEqual({ name, error: undefined });
      }
    } finally {
      await store.flushPreferencesWrites();
      store.stopPreferencesGenerationStamp();
    }
  }, 30_000);
});

registerBoundCopyReclaimSuite();
