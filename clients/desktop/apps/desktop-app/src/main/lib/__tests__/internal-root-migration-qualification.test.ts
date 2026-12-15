import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { defineComposedMigrationCases } from './fixtures/composed-internal-root-migration';
import type * as Workers from '../../ledger/__tests__/fixtures/tsx-worker-threads';
// CAN-8422 preferences format v2: imports for the describe block at the end.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname as dirnameOf, join as joinPath } from 'node:path';
import type * as CorePreferences from '@canopy/core-runtime/node/preferences';
import {
  createPreferencesRepository,
  type PreferencesCodec,
  type PreferencesDocument,
  type PreferencesDocumentSlot,
} from '@canopy/core-runtime/node/preferences';
import {
  PRE_FORMAT_V2_COPY,
  backUpBeforeFormatV2,
  isPreFormatV2CopyPath,
  type PreFormatV2BackupOptions,
} from '@canopy/core-runtime/node/preferences/pre-format-backup';
import { createDowngradeResetRestore } from '@canopy/core-runtime/node/preferences/reset-restore';
import { assertRowWritable } from '@canopy/core-runtime/node/pipeline/store';
import { createDaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import { PREFERENCES_BACKUPS_FOLDER } from '@canopy/core-runtime/node/preferences/family';
import { FLIP_BACKUP_READ_LIMIT_BYTES } from '@canopy/core-runtime/node/preferences/silent-restore';
import {
  activatePreferencesOwnerFlip,
  type PreferencesOwnerFlipCheckpoint,
  type PreferencesOwnerFlipOptions,
} from '@canopy/core-runtime/node/preferences/owner-flip-activation';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import type * as CompiledOwnership from '@canopy/core-runtime/storage/storage-ownership.generated';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import { PREFERENCES_ENVELOPE_WRITE_VERSION } from '@canopy/protocol/preferences';
import type * as PreferencesIpcModule from '../../ipc/preferences';
import type * as PathsModule from '../paths';
import type * as PreferencesStoreModule from '../preferences-store';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<
      typeof Workers
    >('../../ledger/__tests__/fixtures/tsx-worker-threads')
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
      } catch {
        /* Receipt remains incomplete. */
      }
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

// CAN-8422: Electron main, still the preferences writer, saves preferences.json
// at envelope version 2 behind one pre-format-v2 copy of the family, and serves
// the backup a pre-v1.17 reset left while it is the writer. Folded here under
// the golden budget; the reason is in scripts/golden-why/CAN-8422.json.
describe('CAN-8422 preferences format v2', () => {
  describe('the pre-format-v2 copy and the downgrade restore (core-runtime)', () => {
    const USAGE = ['productAnalytics'] as const;
    type Usage = (typeof USAGE)[number];
    const PRIMARY = 'preferences.json';
    const LAST_GOOD = 'preferences.last-good.json';
    const GENERATION = 'preferences.generation.json';
    const NAMESPACE_BACKUP_RECORD =
      'storage-records/preferences/namespace-backup.json';
    /** An earlier flip attempt's copy that no record cites. */
    const UNCITED_FLIP_COPY = 'owner-flip-20261101T000000000Z-0badc0de';

    function isObject(value: unknown): value is Record<string, unknown> {
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    }

    function normalize(
      payload: Record<string, unknown>,
    ): Record<string, unknown> {
      const usage = isObject(payload.usageData) ? payload.usageData : {};
      return {
        ...payload,
        editorFont:
          typeof payload.editorFont === 'string'
            ? payload.editorFont
            : 'default',
        usageData: { productAnalytics: usage.productAnalytics !== false },
      };
    }

    const codec: PreferencesCodec<Record<string, unknown>> = {
      defaults: normalize({}),
      normalize,
      project: (value) => normalize(value),
      inspect: () => null,
      merge: (existing, patch) => normalize({ ...existing, ...patch }),
    };

    /** The compiled rows with the preferences row flipped to the daemon, as the owner flip's build has them. */
    const FLIPPED = STORAGE_OWNERSHIP.map((row) =>
      row.id === 'preferences'
        ? { ...row, transitionOwner: 'daemon' as const }
        : row,
    );
    /** Explicit legacy rows, as a build before CAN-8422 has them. */
    const LEGACY = STORAGE_OWNERSHIP.map((row) =>
      row.id === 'preferences'
        ? {
            ...row,
            transitionOwner: 'legacy' as const,
            currentWriters: ['electron_main' as const],
          }
        : row,
    );

    let roots: string[] = [];
    beforeEach(() => {
      roots = [];
    });
    afterEach(() => {
      jest.restoreAllMocks();
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    });

    function newRoot(): string {
      // Real path: the backup flushes each folder up to the data root's.
      const root = mkdtempSync(
        joinPath(realpathSync(tmpdir()), 'preferences-v2-'),
      );
      roots.push(root);
      return root;
    }

    const envelope = (
      version: number,
      generation: number,
      preferences: Record<string, unknown>,
    ): string => JSON.stringify({ version, generation, preferences }, null, 2);

    /** A profile a build before CAN-8422 saved at generation 3, at version 1. */
    function seedVersion1(at: string): void {
      writeFileSync(
        joinPath(at, PRIMARY),
        envelope(1, 3, { editorFont: 'dark' }),
      );
      writeFileSync(
        joinPath(at, LAST_GOOD),
        envelope(1, 3, { editorFont: 'dark' }),
      );
      writeFileSync(
        joinPath(at, GENERATION),
        JSON.stringify({ version: 1, generation: 3 }),
      );
    }

    /** The family as the converting save leaves it: version 2 at generation 4. */
    function convert(at: string): void {
      writeFileSync(
        joinPath(at, PRIMARY),
        envelope(2, 4, { editorFont: 'dark' }),
      );
      writeFileSync(
        joinPath(at, LAST_GOOD),
        envelope(2, 4, { editorFont: 'dark' }),
      );
      writeFileSync(
        joinPath(at, GENERATION),
        JSON.stringify({ version: 1, generation: 4 }),
      );
    }

    /** Every file under `at`, with its bytes. */
    function tree(at: string): Record<string, string> {
      const files: Record<string, string> = {};
      if (!existsSync(at)) return files;
      const walk = (folder: string, prefix: string): void => {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
          const path = joinPath(folder, entry.name);
          if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
          else files[`${prefix}${entry.name}`] = readFileSync(path, 'utf8');
        }
      };
      walk(at, '');
      return files;
    }

    function copyOptions(
      at: string,
      overrides: Partial<PreFormatV2BackupOptions> = {},
    ): PreFormatV2BackupOptions {
      return {
        dataRoot: at,
        syncDirectory: (path) =>
          Promise.resolve(
            statSync(path).isDirectory() ? 'flushed' : 'unsupported',
          ),
        flushRequiresWriteHandle: process.platform === 'win32',
        isOutsideCheckouts: isPreFormatV2CopyPath,
        clock: () => Date.parse('2026-12-07T09:00:00.000Z'),
        ...overrides,
      };
    }

    /** Takes the copy over a version 1 profile and converts it; returns the copy's path and bytes. */
    async function convertedProfile(
      at: string,
    ): Promise<{ path: string; files: Record<string, string> }> {
      seedVersion1(at);
      const outcome = await backUpBeforeFormatV2(copyOptions(at));
      if (outcome.kind !== 'taken') throw new Error(`no copy: ${outcome.kind}`);
      convert(at);
      return {
        path: outcome.backupPath,
        files: tree(joinPath(at, outcome.backupPath)),
      };
    }

    function flipLaunch(
      at: string,
      overrides: Partial<
        PreferencesOwnerFlipOptions<Record<string, unknown>>
      > = {},
    ): PreferencesOwnerFlipOptions<Record<string, unknown>> {
      return {
        dataRoot: at,
        repository: createDaemonPreferences<Usage>({
          dataRoot: at,
          codec,
          usageDataKeys: USAGE,
          syncDirectory: () => Promise.resolve('flushed'),
          ownership: FLIPPED,
          writeVersion: 2,
          log: { error: jest.fn(), warn: jest.fn() },
        }).repository,
        preFlipWriters: () => Promise.resolve([]),
        quiesce: (operation) => operation(),
        isOutsideCheckouts: () => true,
        syncDirectory: (path) =>
          Promise.resolve(
            statSync(path).isDirectory() ? 'flushed' : 'unsupported',
          ),
        flushRequiresWriteHandle: process.platform === 'win32',
        ownership: FLIPPED,
        clock: () => Date.parse('2026-12-14T12:00:00.000Z'),
        log: { error: jest.fn(), warn: jest.fn() },
        ...overrides,
      };
    }

    function plantUncitedFlipCopy(at: string): string {
      const folder = joinPath(
        at,
        PREFERENCES_BACKUPS_FOLDER,
        UNCITED_FLIP_COPY,
      );
      mkdirSync(folder, { recursive: true });
      writeFileSync(joinPath(folder, PRIMARY), envelope(1, 1, {}));
      return folder;
    }

    it('copies a version 1 family once, in its own folder, without a namespace-backup record', async () => {
      const root = newRoot();
      seedVersion1(root);
      const family = tree(root);

      const outcome = await backUpBeforeFormatV2(copyOptions(root));
      if (outcome.kind !== 'taken') throw new Error(`no copy: ${outcome.kind}`);
      const [folder, name] = [
        outcome.backupPath.slice(0, outcome.backupPath.lastIndexOf('/')),
        outcome.backupPath.slice(outcome.backupPath.lastIndexOf('/') + 1),
      ];
      expect(folder).toBe(PREFERENCES_BACKUPS_FOLDER);
      expect(name).toMatch(PRE_FORMAT_V2_COPY);
      expect(name).not.toMatch(/^owner-flip-/);
      expect(tree(joinPath(root, outcome.backupPath))).toEqual(family);
      expect(existsSync(joinPath(root, NAMESPACE_BACKUP_RECORD))).toBe(false);
      expect(existsSync(joinPath(root, 'storage-records'))).toBe(false);

      // Never replaced: a later save over a changed version 1 family keeps it.
      writeFileSync(
        joinPath(root, PRIMARY),
        envelope(1, 9, { editorFont: 'x' }),
      );
      const kept = tree(joinPath(root, outcome.backupPath));
      await expect(backUpBeforeFormatV2(copyOptions(root))).resolves.toEqual({
        kind: 'kept',
        backupPath: outcome.backupPath,
      });
      expect(tree(joinPath(root, outcome.backupPath))).toEqual(kept);
      expect(readdirSync(joinPath(root, PREFERENCES_BACKUPS_FOLDER))).toEqual([
        name,
      ]);
    });

    it('takes nothing over a version 2 primary or a fresh profile', async () => {
      const converted = newRoot();
      convert(converted);
      await expect(
        backUpBeforeFormatV2(copyOptions(converted)),
      ).resolves.toEqual({ kind: 'not-needed', reason: 'version-2' });
      expect(existsSync(joinPath(converted, 'backups'))).toBe(false);

      const fresh = newRoot();
      await expect(backUpBeforeFormatV2(copyOptions(fresh))).resolves.toEqual({
        kind: 'not-needed',
        reason: 'fresh',
      });
      expect(readdirSync(fresh)).toEqual([]);
    });

    it('returns a failed flush instead of throwing, and leaves no partial copy', async () => {
      const root = newRoot();
      seedVersion1(root);
      const family = tree(root);
      const outcome = await backUpBeforeFormatV2(
        copyOptions(root, {
          syncDirectory: () => Promise.resolve('unsupported'),
        }),
      );
      expect(outcome.kind).toBe('failed');
      expect(tree(joinPath(root, PREFERENCES_BACKUPS_FOLDER))).toEqual({});
      expect(tree(root)).toEqual(family);
    });

    it('gives the copy its final name only once it is verified', async () => {
      const root = newRoot();
      seedVersion1(root);
      const family = tree(root);
      const folder = joinPath(root, PREFERENCES_BACKUPS_FOLDER);
      const finalNamesAtCopyFlushes: string[][] = [];
      const outcome = await backUpBeforeFormatV2(
        copyOptions(root, {
          syncDirectory: (path) => {
            if (dirnameOf(path) === folder)
              finalNamesAtCopyFlushes.push(
                readdirSync(folder).filter((name) =>
                  PRE_FORMAT_V2_COPY.test(name),
                ),
              );
            return Promise.resolve(
              statSync(path).isDirectory() ? 'flushed' : 'unsupported',
            );
          },
        }),
      );
      if (outcome.kind !== 'taken') throw new Error(`no copy: ${outcome.kind}`);
      const name = outcome.backupPath.slice(
        outcome.backupPath.lastIndexOf('/') + 1,
      );
      expect(name).toMatch(PRE_FORMAT_V2_COPY);
      expect(finalNamesAtCopyFlushes.length).toBeGreaterThan(0);
      expect(finalNamesAtCopyFlushes.flat()).toEqual([]);
      expect(readdirSync(folder)).toEqual([name]);
      expect(tree(joinPath(root, outcome.backupPath))).toEqual(family);
    });

    it('clears only the staging folder and restore-test scratch a crash left, never a finished copy or another file', async () => {
      const root = newRoot();
      seedVersion1(root);
      const folder = joinPath(root, PREFERENCES_BACKUPS_FOLDER);
      const finished = 'pre-format-v2-20261130T000000000Z-feedface';
      const leftovers = [
        'pre-format-v2-staging-20261201T000000000Z-0badc0de',
        'pre-format-v2-staging-20261201T000000000Z-0badc0de.restore-test-6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b',
      ];
      const others = ['notes.txt', 'pre-format-v2-notes.txt'];
      for (const name of [finished, ...leftovers]) {
        mkdirSync(joinPath(folder, name), { recursive: true });
        writeFileSync(joinPath(folder, name, PRIMARY), envelope(1, 1, {}));
      }
      for (const name of others)
        writeFileSync(joinPath(folder, name), 'not a copy');
      const kept = tree(joinPath(folder, finished));

      await expect(backUpBeforeFormatV2(copyOptions(root))).resolves.toEqual({
        kind: 'kept',
        backupPath: `${PREFERENCES_BACKUPS_FOLDER}/${finished}`,
      });
      expect(readdirSync(folder).sort()).toEqual([finished, ...others].sort());
      expect(tree(joinPath(folder, finished))).toEqual(kept);
      for (const name of others)
        expect(readFileSync(joinPath(folder, name), 'utf8')).toBe('not a copy');
    });

    it("opens every file it flushes read-write when the host's flush needs a write handle (Windows), and read-only otherwise", async () => {
      const open = jest.spyOn(fsPromises, 'open');
      const copyFlushFlags = (): string[] =>
        open.mock.calls.flatMap(([path, flags]) =>
          String(path)
            .split(/[\\/]/)
            .join('/')
            .includes(`/${PREFERENCES_BACKUPS_FOLDER}/`) &&
          typeof flags === 'string'
            ? [flags]
            : [],
        );
      const windows = newRoot();
      seedVersion1(windows);
      open.mockClear();
      const taken = await backUpBeforeFormatV2(
        copyOptions(windows, { flushRequiresWriteHandle: true }),
      );
      expect(taken.kind).toBe('taken');
      const writeHandle = copyFlushFlags();

      const posixHost = newRoot();
      seedVersion1(posixHost);
      open.mockClear();
      await expect(
        backUpBeforeFormatV2(
          copyOptions(posixHost, { flushRequiresWriteHandle: false }),
        ),
      ).resolves.toMatchObject({ kind: 'taken' });
      const readOnly = copyFlushFlags();
      expect(writeHandle.length).toBeGreaterThan(0);
      expect({
        writeHandle: [...new Set(writeHandle)],
        readOnly: [...new Set(readOnly)],
      }).toEqual({ writeHandle: ['r+'], readOnly: ['r'] });
    });

    it('survives six rotating prunes with more than five preferences.backup-* copies', async () => {
      const root = newRoot();
      const copy = await convertedProfile(root);
      for (let index = 0; index < 8; index += 1)
        writeFileSync(
          // As createPreferencesBackupPath names them: `<iso stamp>-<uuid>`.
          joinPath(
            root,
            `preferences.backup-2026-12-0${index + 1}T00-00-00-000Z-c0${index}.json`,
          ),
          '{}',
        );
      for (let prune = 0; prune < 6; prune += 1)
        // The Electron document's prune (preferences-store.ts pruneBackups).
        await pruneDamagedCopies({
          directory: root,
          prefix: 'preferences.backup-',
          suffix: '.json',
          uniqueTail: true,
        });
      expect(
        readdirSync(root).filter((name) =>
          name.startsWith('preferences.backup-'),
        ),
      ).toHaveLength(5);
      expect(tree(joinPath(root, copy.path))).toEqual(copy.files);
    });

    it('survives an owner-flip activation with no namespace-backup record, through both discard passes', async () => {
      const root = newRoot();
      const copy = await convertedProfile(root);
      const uncited = plantUncitedFlipCopy(root);
      expect(existsSync(joinPath(root, NAMESPACE_BACKUP_RECORD))).toBe(false);

      const outcome = await activatePreferencesOwnerFlip(flipLaunch(root));
      expect(outcome.kind).toBe('activated');
      // The discard ran: the uncited flip copy is gone.
      expect(existsSync(uncited)).toBe(false);
      expect(tree(joinPath(root, copy.path))).toEqual(copy.files);
    });

    it('survives an owner-flip activation resumed with the namespace-backup record present, through both discard passes', async () => {
      const root = newRoot();
      const copy = await convertedProfile(root);
      const crash = new Error('crashed after the backup');
      const crashAt: PreferencesOwnerFlipCheckpoint = 'backed-up';
      await expect(
        activatePreferencesOwnerFlip(
          flipLaunch(root, {
            checkpoint: (point) => {
              if (point === crashAt) throw crash;
            },
          }),
        ),
      ).rejects.toBe(crash);
      expect(existsSync(joinPath(root, NAMESPACE_BACKUP_RECORD))).toBe(true);
      expect(tree(joinPath(root, copy.path))).toEqual(copy.files);

      const uncited = plantUncitedFlipCopy(root);
      const outcome = await activatePreferencesOwnerFlip(flipLaunch(root));
      expect(outcome.kind).toBe('activated');
      expect(existsSync(uncited)).toBe(false);
      expect(tree(joinPath(root, copy.path))).toEqual(copy.files);
    });

    // Creating a link needs privileges on Windows; the walk itself is the same on every platform.
    const itWithLinks = process.platform === 'win32' ? it.skip : it;

    // A daemon owner record moved out of the root and linked back, as the
    // record itself and as its folder, is unreadable (gate item 8).
    itWithLinks.each([
      ['storage-records/preferences/owner-flip.json', 'owner-flip.json'],
      ['storage-records/preferences', 'preferences'],
    ])(
      'reads the owner record as unreadable when %s is a symbolic link out of the root',
      async (linked, moved) => {
        const root = newRoot();
        await convertedProfile(root);
        expect(
          (await activatePreferencesOwnerFlip(flipLaunch(root))).kind,
        ).toBe('activated');
        const outside = newRoot();
        renameSync(joinPath(root, linked), joinPath(outside, moved));
        symlinkSync(joinPath(outside, moved), joinPath(root, linked));

        expect(
          (await activatePreferencesOwnerFlip(flipLaunch(root))).kind,
        ).toBe('record-unreadable');
      },
    );

    itWithLinks(
      'still reads a daemon owner record through a data root that is itself a symbolic link',
      async () => {
        const real = newRoot();
        await convertedProfile(real);
        expect(
          (await activatePreferencesOwnerFlip(flipLaunch(real))).kind,
        ).toBe('activated');
        const linked = joinPath(newRoot(), 'linked-root');
        symlinkSync(real, linked);

        expect(
          (await activatePreferencesOwnerFlip(flipLaunch(linked))).kind,
        ).toBe('active');
        await expect(
          assertRowWritable(linked, 'preferences', 'daemon'),
        ).resolves.toBeUndefined();
      },
    );

    const SLOTS: Record<PreferencesDocumentSlot, string> = {
      primary: PRIMARY,
      lastGood: LAST_GOOD,
      generation: GENERATION,
    };
    const RESET_PRIMARY = JSON.stringify(
      { version: 1, preferences: {} },
      null,
      2,
    );

    /** What v1.16.1 leaves after it meets a version 2 primary at generation 4. */
    function resetRoot(): string {
      const root = newRoot();
      writeFileSync(joinPath(root, PRIMARY), RESET_PRIMARY);
      writeFileSync(
        joinPath(root, GENERATION),
        JSON.stringify({ version: 1, generation: 4 }),
      );
      writeFileSync(
        joinPath(
          root,
          'preferences.backup-2026-12-20T10-00-00-000Z-0f1e2d3c.json',
        ),
        JSON.stringify({
          version: 2,
          generation: 4,
          preferences: { editorFont: 'dark' },
          __error: { reason: 'version', actualVersion: 2 },
        }),
      );
      return root;
    }

    function fileDocument(at: string): PreferencesDocument {
      const slotPath = (slot: PreferencesDocumentSlot): string =>
        joinPath(at, SLOTS[slot]);
      return {
        key: slotPath('primary'),
        readText: (slot) => fsPromises.readFile(slotPath(slot), 'utf8'),
        exists: (slot) =>
          fsPromises.stat(slotPath(slot)).then(
            () => true,
            () => false,
          ),
        install: (slot, content) =>
          fsPromises.writeFile(slotPath(slot), content),
        ensureFolder: async (): Promise<void> => {
          await fsPromises.mkdir(at, { recursive: true });
        },
        slotPath,
        backupLocation: (stamp) =>
          joinPath(at, `preferences.backup-${stamp}.json`),
        installBackup: (location, content) =>
          fsPromises.writeFile(location, content),
        pruneBackups: () => Promise.resolve(),
      };
    }

    it('serves the backup a pre-v1.17 reset left as version 2 under legacy rows, logging it once', async () => {
      const root = resetRoot();
      const log = { error: jest.fn(), warn: jest.fn() };
      const restore = createDowngradeResetRestore({ ownership: LEGACY, log });
      const document = fileDocument(root);
      for (let read = 0; read < 2; read += 1)
        expect(JSON.parse(await restore(document, RESET_PRIMARY))).toEqual({
          version: 2,
          generation: 4,
          preferences: { editorFont: 'dark' },
        });
      expect(log.warn).toHaveBeenCalledTimes(1);
    });

    it('serves the stored primary unchanged where the rows make the daemon the writer', async () => {
      const root = resetRoot();
      const log = { error: jest.fn(), warn: jest.fn() };
      const compiledRestore = createDowngradeResetRestore({ log });
      await expect(
        compiledRestore(fileDocument(root), RESET_PRIMARY),
      ).resolves.toBe(RESET_PRIMARY);
      const restore = createDowngradeResetRestore({ ownership: FLIPPED, log });
      await expect(restore(fileDocument(root), RESET_PRIMARY)).resolves.toBe(
        RESET_PRIMARY,
      );
      expect(log.warn).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
    });

    it('lists the backups on every read of a version 1 primary, and never for a version 2 primary', async () => {
      const root = newRoot();
      seedVersion1(root);
      const listings = jest.spyOn(fsPromises, 'readdir');
      const listingsOfRoot = (): number =>
        listings.mock.calls.filter(([path]) => String(path) === root).length;
      const restore = createDowngradeResetRestore({
        ownership: LEGACY,
        log: { error: jest.fn(), warn: jest.fn() },
      });
      const document = fileDocument(root);
      const stored = readFileSync(joinPath(root, PRIMARY), 'utf8');
      for (let read = 0; read < 5; read += 1)
        await expect(restore(document, stored)).resolves.toBe(stored);
      expect(listingsOfRoot()).toBe(5);
      const version2 = envelope(2, 5, { editorFont: 'light' });
      for (let read = 0; read < 5; read += 1)
        await expect(restore(document, version2)).resolves.toBe(version2);
      expect(listingsOfRoot()).toBe(5);
    });

    it("keeps a document's served restore for a late read of the reset primary, and serves a later reset from its own backup", async () => {
      const root = resetRoot();
      const restore = createDowngradeResetRestore({
        ownership: LEGACY,
        log: { error: jest.fn(), warn: jest.fn() },
      });
      const document = fileDocument(root);
      const restored = await restore(document, RESET_PRIMARY);
      writeFileSync(
        joinPath(root, GENERATION),
        JSON.stringify({ version: 1, generation: 5 }),
      );
      const saved = envelope(2, 5, { editorFont: 'dark' });
      await expect(restore(document, saved)).resolves.toBe(saved);
      await expect(restore(document, RESET_PRIMARY)).resolves.toBe(restored);

      await expect(restore(document, saved)).resolves.toBe(saved);
      writeFileSync(
        joinPath(
          root,
          'preferences.backup-2026-12-21T10-00-00-000Z-1a2b3c4d.json',
        ),
        JSON.stringify({
          version: 2,
          generation: 5,
          preferences: { editorFont: 'light' },
          __error: { reason: 'version', actualVersion: 2 },
        }),
      );
      expect(JSON.parse(await restore(document, RESET_PRIMARY))).toEqual({
        version: 2,
        generation: 5,
        preferences: { editorFont: 'light' },
      });
    });

    it('looks again when a save lands between two resets that leave the same primary', async () => {
      const root = resetRoot();
      const restore = createDowngradeResetRestore({
        ownership: LEGACY,
        log: { error: jest.fn(), warn: jest.fn() },
      });
      const document = fileDocument(root);
      expect(JSON.parse(await restore(document, RESET_PRIMARY))).toEqual({
        version: 2,
        generation: 4,
        preferences: { editorFont: 'dark' },
      });
      // A save raises the record; the older build then resets again, leaving
      // the same primary behind a newer backup, and nothing reads in between.
      writeFileSync(
        joinPath(root, GENERATION),
        JSON.stringify({ version: 1, generation: 5 }),
      );
      writeFileSync(
        joinPath(
          root,
          'preferences.backup-2026-12-21T10-00-00-000Z-1a2b3c4d.json',
        ),
        JSON.stringify({
          version: 2,
          generation: 5,
          preferences: { editorFont: 'light' },
          __error: { reason: 'version', actualVersion: 2 },
        }),
      );
      expect(JSON.parse(await restore(document, RESET_PRIMARY))).toEqual({
        version: 2,
        generation: 5,
        preferences: { editorFont: 'light' },
      });
    });

    it('serves a later reset after a late read of the reset primary under a raised record', async () => {
      const root = resetRoot();
      const restore = createDowngradeResetRestore({
        ownership: LEGACY,
        log: { error: jest.fn(), warn: jest.fn() },
      });
      const document = fileDocument(root);
      const restored = await restore(document, RESET_PRIMARY);
      // A save has raised the record and not yet replaced the reset primary:
      // the late read still gets the restore.
      writeFileSync(
        joinPath(root, GENERATION),
        JSON.stringify({ version: 1, generation: 5 }),
      );
      await expect(restore(document, RESET_PRIMARY)).resolves.toBe(restored);
      // The save lands unread, then the older build resets again: the same
      // primary, a newer backup, and no record written.
      writeFileSync(
        joinPath(
          root,
          'preferences.backup-2026-12-21T10-00-00-000Z-1a2b3c4d.json',
        ),
        JSON.stringify({
          version: 2,
          generation: 5,
          preferences: { editorFont: 'light' },
          __error: { reason: 'version', actualVersion: 2 },
        }),
      );
      expect(JSON.parse(await restore(document, RESET_PRIMARY))).toEqual({
        version: 2,
        generation: 5,
        preferences: { editorFont: 'light' },
      });
    });

    it('looks again after a save for a reset primary that had no restore', async () => {
      const root = resetRoot();
      // The backup predates the record, so the reset primary is served as is.
      writeFileSync(
        joinPath(root, GENERATION),
        JSON.stringify({ version: 1, generation: 5 }),
      );
      const restore = createDowngradeResetRestore({
        ownership: LEGACY,
        log: { error: jest.fn(), warn: jest.fn() },
      });
      const document = fileDocument(root);
      await expect(restore(document, RESET_PRIMARY)).resolves.toBe(
        RESET_PRIMARY,
      );
      // A save raises the record, then the older build resets again to the
      // same primary behind a backup of that save.
      writeFileSync(
        joinPath(root, GENERATION),
        JSON.stringify({ version: 1, generation: 6 }),
      );
      writeFileSync(
        joinPath(
          root,
          'preferences.backup-2026-12-21T10-00-00-000Z-1a2b3c4d.json',
        ),
        JSON.stringify({
          version: 2,
          generation: 6,
          preferences: { editorFont: 'light' },
          __error: { reason: 'version', actualVersion: 2 },
        }),
      );
      expect(JSON.parse(await restore(document, RESET_PRIMARY))).toEqual({
        version: 2,
        generation: 6,
        preferences: { editorFont: 'light' },
      });
    });

    it("keeps each document's served restore through another document's read", async () => {
      const first = resetRoot();
      const second = resetRoot();
      const restore = createDowngradeResetRestore({
        ownership: LEGACY,
        log: { error: jest.fn(), warn: jest.fn() },
      });
      const restored = await restore(fileDocument(first), RESET_PRIMARY);
      await restore(fileDocument(second), RESET_PRIMARY);
      // The first document's save has raised its generation record and not yet
      // replaced its primary: a read in between still gets the restore.
      writeFileSync(
        joinPath(first, GENERATION),
        JSON.stringify({ version: 1, generation: 5 }),
      );
      await expect(restore(fileDocument(first), RESET_PRIMARY)).resolves.toBe(
        restored,
      );
    });

    describe("the daemon document's restore rules and last-good version (CAN-8422)", () => {
      const RESET_BACKUP =
        'preferences.backup-2026-12-20T10-00-00-000Z-0f1e2d3c.json';
      const VERSION_RESET_MARK = { reason: 'version', actualVersion: 2 };

      /** What the daemon document serves under the compiled rows, as the daemon composes it. */
      async function daemonServes(at: string): Promise<unknown> {
        const preferences = await createDaemonPreferences<Usage>({
          dataRoot: at,
          codec,
          usageDataKeys: USAGE,
          syncDirectory: () => Promise.resolve('flushed'),
          writeVersion: 2,
          log: { error: jest.fn(), warn: jest.fn() },
        }).repository.read('persisted');
        return preferences.editorFont;
      }

      function writeResetBackup(
        at: string,
        backup: Record<string, unknown>,
      ): void {
        writeFileSync(joinPath(at, RESET_BACKUP), JSON.stringify(backup));
      }

      function readJson(path: string): Record<string, unknown> {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (!isObject(parsed)) throw new Error(`${path} is not a record`);
        return parsed;
      }

      function repository(
        at: string,
        versions: { writeVersion?: number; lastGoodWriteVersion?: number },
      ): CorePreferences.PreferencesOwnerRepository<Record<string, unknown>> {
        return createPreferencesRepository<Record<string, unknown>>({
          document: () => fileDocument(at),
          codec,
          log: { error: jest.fn(), warn: jest.fn() },
          ...versions,
        });
      }

      it('serves the backup a version reset of a version 2 file marked, without its marker or raw content', async () => {
        const root = resetRoot();
        writeResetBackup(root, {
          version: 2,
          generation: 4,
          preferences: { editorFont: 'dark' },
          __error: VERSION_RESET_MARK,
          rawContent: '{"version":2}',
        });
        await expect(daemonServes(root)).resolves.toBe('dark');
        const log = { error: jest.fn(), warn: jest.fn() };
        const restore = createDowngradeResetRestore({ ownership: LEGACY, log });
        expect(
          JSON.parse(await restore(fileDocument(root), RESET_PRIMARY)),
        ).toStrictEqual({
          version: 2,
          generation: 4,
          preferences: { editorFont: 'dark' },
        });
      });

      it('serves no backup without the version reset mark', async () => {
        const unmarked = resetRoot();
        writeResetBackup(unmarked, {
          version: 2,
          generation: 4,
          preferences: { editorFont: 'planted' },
        });
        await expect(daemonServes(unmarked)).resolves.toBe('default');

        for (const mark of [
          { reason: 'syntax' },
          { reason: 'version', actualVersion: 3 },
          'version',
        ]) {
          const otherMark = resetRoot();
          writeResetBackup(otherMark, {
            version: 2,
            generation: 4,
            preferences: { editorFont: 'planted' },
            __error: mark,
          });
          await expect(daemonServes(otherMark)).resolves.toBe('default');
        }
      });

      it("serves a backup only at the generation record's own generation, and nothing without a readable record", async () => {
        const inflated = resetRoot();
        writeResetBackup(inflated, {
          version: 2,
          generation: 5,
          preferences: { editorFont: 'planted' },
          __error: VERSION_RESET_MARK,
        });
        await expect(daemonServes(inflated)).resolves.toBe('default');

        const stale = resetRoot();
        writeResetBackup(stale, {
          version: 2,
          generation: 3,
          preferences: { editorFont: 'planted' },
          __error: VERSION_RESET_MARK,
        });
        await expect(daemonServes(stale)).resolves.toBe('default');

        const unrecorded = resetRoot();
        rmSync(joinPath(unrecorded, GENERATION));
        await expect(daemonServes(unrecorded)).resolves.toBe('default');

        const unreadable = resetRoot();
        writeFileSync(joinPath(unreadable, GENERATION), '{');
        await expect(daemonServes(unreadable)).resolves.toBe('default');
      });

      it('serves no backup larger than the read limit', async () => {
        const oversized = resetRoot();
        writeResetBackup(oversized, {
          version: 2,
          generation: 4,
          preferences: {
            editorFont: 'planted',
            padding: 'x'.repeat(FLIP_BACKUP_READ_LIMIT_BYTES),
          },
          __error: VERSION_RESET_MARK,
        });
        await expect(daemonServes(oversized)).resolves.toBe('default');
      });

      itWithLinks(
        'serves no backup that is a symbolic link, inside the data folder or out of it',
        async () => {
          const outside = newRoot();
          for (const target of ['inside', 'outside'] as const) {
            const linked = resetRoot();
            const held = joinPath(
              target === 'inside' ? linked : outside,
              `held-${target}.json`,
            );
            writeFileSync(held, readFileSync(joinPath(linked, RESET_BACKUP)));
            rmSync(joinPath(linked, RESET_BACKUP));
            symlinkSync(held, joinPath(linked, RESET_BACKUP));
            await expect(daemonServes(linked)).resolves.toBe('default');
          }
        },
      );

      it('serves no backup that is not a regular file', async () => {
        const root = resetRoot();
        rmSync(joinPath(root, RESET_BACKUP));
        mkdirSync(joinPath(root, RESET_BACKUP));
        await expect(daemonServes(root)).resolves.toBe('default');
      });

      it("refreshes last-good with the primary's own bytes when the versions match", async () => {
        const root = newRoot();
        const repo = repository(root, { writeVersion: 2 });
        await repo.update(() => ({ editorFont: 'light' }));
        await repo.flush();
        expect(readFileSync(joinPath(root, LAST_GOOD), 'utf8')).toBe(
          readFileSync(joinPath(root, PRIMARY), 'utf8'),
        );
      });

      it('refuses a last-good version it cannot read or that is newer than the saves', () => {
        expect(() =>
          repository(newRoot(), { writeVersion: 2, lastGoodWriteVersion: 3 }),
        ).toThrow(RangeError);
        expect(() =>
          repository(newRoot(), { writeVersion: 1, lastGoodWriteVersion: 2 }),
        ).toThrow(RangeError);
      });

      it('refreshes last-good at version 1 from the confirmed envelope, racing saves included', async () => {
        const root = newRoot();
        const repo = repository(root, {
          writeVersion: 2,
          lastGoodWriteVersion: 1,
        });
        await Promise.all([
          repo.update(() => ({ editorFont: 'one' })),
          repo.update(() => ({ editorFont: 'two' })),
        ]);
        await repo.flush();
        const primary = readJson(joinPath(root, PRIMARY));
        expect(primary).toMatchObject({
          version: 2,
          preferences: { editorFont: 'two' },
        });
        expect(readJson(joinPath(root, LAST_GOOD))).toEqual({
          ...primary,
          version: 1,
        });
      });

      it('recovers a damaged version 2 primary from a version 1 last-good at version 2', async () => {
        const root = newRoot();
        const repo = repository(root, {
          writeVersion: 2,
          lastGoodWriteVersion: 1,
        });
        await repo.update(() => ({ editorFont: 'light' }));
        await repo.flush();
        const lastGood = readJson(joinPath(root, LAST_GOOD));
        writeFileSync(joinPath(root, PRIMARY), '{"version": 2, "gener');
        const recovered = repository(root, {
          writeVersion: 2,
          lastGoodWriteVersion: 1,
        });
        await expect(recovered.read('persisted')).resolves.toMatchObject({
          editorFont: 'light',
        });
        await recovered.flush();
        expect(readJson(joinPath(root, PRIMARY))).toMatchObject({
          version: 2,
          generation: lastGood.generation,
          preferences: { editorFont: 'light' },
        });
      });

      it('rewrites a current last-good left at another version at its own version, once, and nothing else', async () => {
        const seed = (at: string, lastGoodGeneration: number): string => {
          const primary = envelope(2, 4, { editorFont: 'dark' });
          writeFileSync(joinPath(at, PRIMARY), primary);
          writeFileSync(
            joinPath(at, LAST_GOOD),
            JSON.stringify(
              {
                version: 2,
                generation: lastGoodGeneration,
                lastEnablementAwareGeneration: lastGoodGeneration,
                preferences: { editorFont: 'dark' },
              },
              null,
              2,
            ),
          );
          writeFileSync(
            joinPath(at, GENERATION),
            JSON.stringify({ version: 1, generation: 4 }),
          );
          return readFileSync(joinPath(at, LAST_GOOD), 'utf8');
        };
        const versions = { writeVersion: 2, lastGoodWriteVersion: 1 };

        const current = newRoot();
        const before = JSON.parse(seed(current, 4)) as Record<string, unknown>;
        const repo = repository(current, versions);
        await expect(repo.refreshLastGoodVersion()).resolves.toBe(true);
        await repo.flush();
        expect(readJson(joinPath(current, LAST_GOOD))).toStrictEqual({
          ...before,
          version: 1,
        });
        await expect(repo.refreshLastGoodVersion()).resolves.toBe(false);

        // A last-good behind the record is no confirmed state to rewrite.
        const stale = newRoot();
        const staleBytes = seed(stale, 3);
        await expect(
          repository(stale, versions).refreshLastGoodVersion(),
        ).resolves.toBe(false);
        expect(readFileSync(joinPath(stale, LAST_GOOD), 'utf8')).toBe(
          staleBytes,
        );

        // Nothing to do where last-good already follows the saves' version.
        const same = newRoot();
        const sameBytes = seed(same, 4);
        await expect(
          repository(same, { writeVersion: 2 }).refreshLastGoodVersion(),
        ).resolves.toBe(false);
        expect(readFileSync(joinPath(same, LAST_GOOD), 'utf8')).toBe(sameBytes);
      });

      it("rewrites the daemon's last-good from its stored bytes, never the consent journal's overlay", async () => {
        const daemon = (
          at: string,
        ): ReturnType<typeof createDaemonPreferences> =>
          createDaemonPreferences<Usage>({
            dataRoot: at,
            codec,
            usageDataKeys: USAGE,
            syncDirectory: () => Promise.resolve('flushed'),
            ownership: FLIPPED,
            writeVersion: 2,
            lastGoodWriteVersion: 1,
            log: { error: jest.fn(), warn: jest.fn() },
          });
        for (const journal of ['["productAnalytics"]', '{']) {
          const root = newRoot();
          seedVersion1(root);
          const flipped = daemon(root);
          const outcome = await activatePreferencesOwnerFlip(
            flipLaunch(root, { repository: flipped.repository }),
          );
          expect(outcome.kind).toBe('activated');
          await flipped.repository.flush();
          // As an earlier daemon left it: last-good at version 2, opted in.
          const primary = readJson(joinPath(root, PRIMARY));
          expect(primary.preferences).toMatchObject({
            usageData: { productAnalytics: true },
          });
          writeFileSync(
            joinPath(root, LAST_GOOD),
            JSON.stringify({ ...primary, version: 2 }, null, 2),
          );
          writeFileSync(
            joinPath(root, 'preferences.json.usage-data-denied.json'),
            journal,
          );
          const restarted = daemon(root);
          await expect(
            restarted.repository.refreshLastGoodVersion(),
          ).resolves.toBe(true);
          await restarted.repository.flush();
          expect(readJson(joinPath(root, LAST_GOOD))).toStrictEqual({
            ...primary,
            version: 1,
          });
        }
      });
    });
  });

  // v1.27 and later read version 2 and write version 1; v1.17 through v1.26
  // latch on it; v1.16.1 and older reset it to defaults behind a rotating
  // preferences.backup-* copy, which no case here can run.
  describe("Electron main's preferences store", () => {
    type Store = typeof PreferencesStoreModule;
    /** A non-default value for every kind of field the desktop codec keeps. */
    const FULL_SET = {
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

    let dir = '';
    let launched: Store[] = [];
    // Each load() imports the store's module graph into a fresh isolated
    // registry: about 1 s idle, up to 5 s on one busy core, and a save
    // through the handler lazily imports more of Electron main. Cases that do
    // either outrun Jest's 5 s default under CI load (CAN-10174).
    const LOADS_MODULES_MS = 30_000;

    function mockDataRoot(): void {
      // Mocked only inside this describe's isolated loads, so the rest of the
      // file keeps the real paths module.
      jest.doMock('../paths', (): typeof PathsModule => ({
        ...jest.requireActual<typeof PathsModule>('../paths'),
        getPreferencesFilePath: (): string => file('preferences.json'),
        getClientPreferencesFilePath: (): string =>
          joinPath(
            dirnameOf(file('preferences.json')),
            'client-preferences.json',
          ),
      }));
    }

    function mockLegacyOwnership(): void {
      // Run Electron main's in-process store under legacy rows, as a build
      // before CAN-8422 has them; compiled rows make the daemon the writer.
      jest.doMock(
        '@canopy/core-runtime/storage/storage-ownership.generated',
        () => {
          const actual = jest.requireActual<typeof CompiledOwnership>(
            '@canopy/core-runtime/storage/storage-ownership.generated',
          );
          return {
            ...actual,
            STORAGE_OWNERSHIP: actual.STORAGE_OWNERSHIP.map((row) =>
              row.id === 'preferences'
                ? {
                    ...row,
                    transitionOwner: 'legacy' as const,
                    currentWriters: ['electron_main' as const],
                  }
                : row,
            ),
          };
        },
      );
    }

    async function load(writer: 'this-build' | 'version-2'): Promise<Store> {
      let store: Store | undefined;
      await jest.isolateModulesAsync(async () => {
        mockDataRoot();
        mockLegacyOwnership();
        // A mock registration outlives the isolated registry.
        if (writer === 'this-build')
          jest.dontMock('@canopy/core-runtime/node/preferences');
        else
          // A build that writes envelope version 2, as the owner flip will.
          jest.doMock('@canopy/core-runtime/node/preferences', () => {
            const actual = jest.requireActual<typeof CorePreferences>(
              '@canopy/core-runtime/node/preferences',
            );
            const version2Module: typeof CorePreferences = {
              ...actual,
              createPreferencesRepository: (options) =>
                actual.createPreferencesRepository({
                  ...options,
                  writeVersion: 2,
                }),
            };
            return version2Module;
          });
        store = await import('../preferences-store');
      });
      if (!store) throw new Error('the preferences store did not load');
      launched.push(store);
      return store;
    }

    async function quit(store: Store): Promise<void> {
      await store.flushPreferencesWrites();
      store.stopPreferencesGenerationStamp();
    }

    function file(...names: string[]): string {
      return joinPath(dir, ...names);
    }

    async function readJson(name: string): Promise<Record<string, unknown>> {
      const parsed: unknown = JSON.parse(
        await fsPromises.readFile(file(name), 'utf8'),
      );
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      )
        throw new Error(`${name} is not a record`);
      return Object.fromEntries(Object.entries(parsed));
    }

    async function seedVersion1(preferences: object): Promise<void> {
      const text = JSON.stringify(
        { version: 1, generation: 3, preferences },
        null,
        2,
      );
      await fsPromises.writeFile(file('preferences.json'), text);
      await fsPromises.writeFile(file('preferences.last-good.json'), text);
      await fsPromises.writeFile(
        file('preferences.generation.json'),
        JSON.stringify({ version: 1, generation: 3 }),
      );
    }

    /** Every file under `folder`, relative, with its bytes. */
    async function tree(folder: string): Promise<Record<string, string>> {
      const files: Record<string, string> = {};
      const walk = async (at: string, prefix: string): Promise<void> => {
        for (const entry of await fsPromises.readdir(at, {
          withFileTypes: true,
        })) {
          const child = joinPath(at, entry.name);
          if (entry.isDirectory()) await walk(child, `${prefix}${entry.name}/`);
          else
            files[`${prefix}${entry.name}`] = await fsPromises.readFile(
              child,
              'utf8',
            );
        }
      };
      await walk(folder, '');
      return files;
    }

    async function copies(): Promise<string[]> {
      return fsPromises
        .readdir(file('backups', 'preferences'))
        .catch((): string[] => []);
    }

    beforeEach(async () => {
      dir = await fsPromises.mkdtemp(
        joinPath(tmpdir(), 'preferences-format-v2-'),
      );
      launched = [];
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(async () => {
      for (const store of launched) {
        await store.flushPreferencesWrites().catch(() => undefined);
        store.stopPreferencesGenerationStamp();
      }
      jest.restoreAllMocks();
      jest.dontMock('@canopy/core-runtime/node/preferences');
      jest.dontMock('@canopy/core-runtime/storage/storage-ownership.generated');
      jest.dontMock('../paths');
      jest.dontMock('../native-crash-policy');
      jest.dontMock('../../power/wake-lock-service');
      jest.dontMock('../preferences-broadcast');
      await fsPromises.rm(dir, { recursive: true, force: true });
    });

    it(
      'writes a fresh profile at envelope version 1 and takes no pre-format copy',
      async () => {
        const store = await load('this-build');
        await store.readPreferencesFile();
        await store.updatePreferencesFile(() => ({ fileAutoSave: false }));
        await quit(store);

        expect(await readJson('preferences.json')).toMatchObject({
          version: PREFERENCES_ENVELOPE_WRITE_VERSION,
          preferences: { fileAutoSave: false },
        });
        expect(await readJson('preferences.last-good.json')).toMatchObject({
          version: PREFERENCES_ENVELOPE_WRITE_VERSION,
        });
        expect(PREFERENCES_ENVELOPE_WRITE_VERSION).toBe(1);
        expect(await copies()).toEqual([]);
      },
      LOADS_MODULES_MS,
    );

    it(
      'keeps a version 1 profile at version 1 through later saves, with no copy',
      async () => {
        await seedVersion1(FULL_SET);
        const first = await load('this-build');
        await first.updatePreferencesFile(() => ({ fileAutoSave: false }));
        await quit(first);
        const again = await load('this-build');
        await again.updatePreferencesFile(() => ({ fileAutoSave: true }));
        await quit(again);

        expect(await readJson('preferences.json')).toMatchObject({
          version: 1,
          preferences: { fileAutoSave: true },
        });
        expect(await readJson('preferences.last-good.json')).toMatchObject({
          version: 1,
        });
        expect(await copies()).toEqual([]);
      },
      LOADS_MODULES_MS,
    );

    it(
      'reads a version 2 file with every field and saves it back at version 1',
      async () => {
        await seedVersion1(FULL_SET);
        const version2Writer = await load('version-2');
        const served = await version2Writer.readPreferencesFile();
        await version2Writer.updatePreferencesFile(() => ({}));
        await quit(version2Writer);
        const version2 = await readJson('preferences.json');
        expect(version2.version).toBe(2);

        const store = await load('this-build');
        expect(await store.readPreferencesFile()).toEqual(served);
        await store.updatePreferencesFile(() => ({}));
        await quit(store);
        const saved = await readJson('preferences.json');
        expect(saved.version).toBe(1);
        expect(saved.preferences).toEqual(version2.preferences);
        expect(await copies()).toEqual([]);
      },
      LOADS_MODULES_MS,
    );

    describe('through the preferences:save handler', () => {
      let ipc: typeof PreferencesIpcModule | undefined;
      let store: Store | undefined;
      let saveRoot = '';
      let caseRoot = '';

      // The handler's module graph is most of Electron main, so it loads once
      // here rather than inside the case. The store reads its path when it
      // loads, so the case runs in a data root that outlives it.
      beforeAll(async () => {
        saveRoot = await fsPromises.mkdtemp(
          joinPath(tmpdir(), 'preferences-format-v2-save-'),
        );
        const loadingRoot = dir;
        dir = saveRoot;
        try {
          await jest.isolateModulesAsync(async () => {
            mockDataRoot();
            mockLegacyOwnership();
            jest.dontMock('@canopy/core-runtime/node/preferences');
            jest.doMock('../native-crash-policy', () => ({
              nativeCrashAnnotation: {
                suspendForOptOut: jest.fn(),
                resumeAfterOptIn: jest.fn(),
              },
            }));
            jest.doMock('../../power/wake-lock-service', () => ({
              getWakeLockService: (): { setEnabled: () => void } => ({
                setEnabled: jest.fn(),
              }),
            }));
            jest.doMock('../preferences-broadcast', () => ({
              broadcastPreferencesSynced: jest.fn(),
              broadcastPreferencesChanged: jest.fn(),
            }));
            store = await import('../preferences-store');
            ipc = await import('../../ipc/preferences');
          });
        } finally {
          dir = loadingRoot;
        }
      }, 30_000);

      beforeEach(() => {
        caseRoot = dir;
        dir = saveRoot;
      });

      afterEach(() => {
        dir = caseRoot;
      });

      afterAll(async () => {
        jest.dontMock(
          '@canopy/core-runtime/storage/storage-ownership.generated',
        );
        jest.dontMock('../paths');
        jest.dontMock('../native-crash-policy');
        jest.dontMock('../../power/wake-lock-service');
        jest.dontMock('../preferences-broadcast');
        await fsPromises.rm(saveRoot, { recursive: true, force: true });
      });

      it(
        'a preferences:save (savePreferencesPatch) over a version 1 profile writes version 1 and takes no copy',
        async () => {
          if (!ipc || !store)
            throw new Error('the preferences save did not load');
          await seedVersion1(FULL_SET);
          launched.push(store);
          await expect(
            ipc.savePreferencesPatch({ fileAutoSave: false }),
          ).resolves.toMatchObject({ fileAutoSave: false });
          await quit(store);
          expect(await readJson('preferences.json')).toMatchObject({
            version: 1,
            preferences: { fileAutoSave: false },
          });
          expect(await copies()).toEqual([]);
        },
        LOADS_MODULES_MS,
      );
    });

    it(
      'fails closed on a version it cannot read: it latches and leaves the family byte-identical',
      async () => {
        await seedVersion1(FULL_SET);
        // Version 3 is to this build what version 2 is to v1.17 through v1.26.
        const unreadable = JSON.stringify(
          { version: 3, generation: 9, preferences: FULL_SET },
          null,
          2,
        );
        await fsPromises.writeFile(file('preferences.json'), unreadable);
        const before = await tree(dir);

        const older = await load('this-build');
        await older.readPreferencesFile();
        expect(older.peekPreferencesLoadError()).toMatchObject({
          reason: 'version',
        });
        await expect(
          older.updatePreferencesFile(() => ({ fileAutoSave: false })),
        ).rejects.toThrow();
        await quit(older);
        expect(
          await fsPromises.readFile(file('preferences.json'), 'utf8'),
        ).toBe(unreadable);
        const after = await tree(dir);
        for (const name of Object.keys(before).filter((key) =>
          key.startsWith('preferences.'),
        ))
          expect(after[name]).toBe(before[name]);
        expect(await copies()).toEqual([]);
      },
      LOADS_MODULES_MS,
    );
  });
});
