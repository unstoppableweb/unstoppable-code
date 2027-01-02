import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import fs, {
  appendFile,
  chmod,
  cp,
  link,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import * as corePlatform from '@canopy/core-platform';
import {
  createPlatformEndpointServices,
  hostPlatformServices,
  windowsPrincipalObserver,
} from '@canopy/core-platform';
import { assertHostBuildStorageStartup } from '@canopy/core-platform/build-storage-startup';
import * as storageObservation from '@canopy/core-platform/storage-path-observation';
import {
  InternalRootMigrationRefused,
  migrateInternalRoot,
  type InternalRootColdRecovery,
  type InternalRootIdentity,
  type InternalRootMigrationWorker,
  type InternalRootRepairs,
} from '@canopy/core-runtime/node/internal-root-migration';
import {
  W5CommitLog,
  fingerprintW5File,
} from '@canopy/core-runtime/node/w5/commit-log';
import type { W5CaptureResult } from '@canopy/core-runtime/node/w5/commit-log/capture-contract';
import type { W5CommitOutcome } from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import { W5CommitLogHost } from '@canopy/core-runtime/node/w5/commit-log-host';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import { readClaudeDeliveryHistory } from '@canopy/desktop-shared/node/agent/providers/claude/claude-delivery-history';
import {
  assertInternalRootColdOpenFiles,
  assertInternalRootColdProcesses,
  assertInternalRootDaemonStopped,
  createInternalRootMigrationWorker,
  internalRootIdentity,
  readInternalRootJournal,
} from '@canopy/desktop-shared/node/internal-root-migration';
import { formatInternalRootCleanupReport } from '@canopy/desktop-shared/node/internal-root-migration/cleanup-candidates';
import {
  readInternalRootAbandonmentPlan,
  statIfPresent,
} from '@canopy/desktop-shared/node/internal-root-migration/filesystem';
import {
  createPrivateMigrationDirectory,
  internalRootFilesystemHost,
  migrationNodeIdentity,
} from '@canopy/desktop-shared/node/internal-root-migration/filesystem-host';
import { createFreshInternalRoot } from '@canopy/desktop-shared/node/internal-root-migration/fresh-start';
import { freezeInternalRootJournals } from '@canopy/desktop-shared/node/internal-root-migration/lifecycle-journals';
import { assertInternalRootNativeDaemonStopped } from '@canopy/desktop-shared/node/internal-root-migration/native-cold';
import {
  parseInternalRootMigrationOptions,
  selectInternalRootArchiveAbandonments,
} from '@canopy/desktop-shared/node/internal-root-migration/operator-options';
import {
  relocateInternalRootPipelineRecords,
  repairCompletedInternalRootPipelineRecords,
} from '@canopy/desktop-shared/node/internal-root-migration/pipeline-records';
import { runInternalRootMigrationPhase } from '@canopy/desktop-shared/node/internal-root-migration/progress';
import {
  createInternalRootRelocationRepairs,
  reportInternalRootCleanup,
} from '@canopy/desktop-shared/node/internal-root-migration/repairs';
import { desktopW5Durability } from '@canopy/desktop-shared/node/w5-commit-log/durability';
import {
  readDestructiveJournal,
  type DestructiveRecoveryRecord,
} from '@canopy/desktop-shared/node/w5-destructive-journal';
import type {
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  claudeProjectDirCandidates,
  currentClaudeProjectSlug,
  findClaudeCodeSessionTranscriptInProjectsDir,
  resolveClaudeCodeSessionTranscriptPath,
} from '@canopy/execution-engine/node/claude/claude-project-paths';
import { registerMainHostedInputHistorySuite } from '../../canopy-runtime/__tests__/main-hosted-input-history-suite';
import {
  listExecutionSummaries,
  loadExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import {
  inspectW5MaintenanceOwner,
  listW5HostPeers,
} from '@canopy/execution-engine/node/w5-host-cohort';
import {
  encodeMaintenanceRecord,
  encodeMemberRecord,
} from '@canopy/execution-engine/node/w5-host-cohort/records';
import { resumePipeline } from '@canopy/execution-engine/node/pipelines/executor';
import { computePipelinePackageDigestSync } from '@canopy/execution-engine/node/pipelines/package-contract';
import { parsePipelineText } from '@canopy/execution-engine/pipelines/parse-pipeline';
import { normalizePipeline } from '@canopy/pipeline-interop/normalize-pipeline';
import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import canopy from '../../../../../../brands/canopy/brand.json';
import unstoppableCode from '../../../../../../brands/unstoppable-code/brand.json';
import { copyInternalRootClaudeTranscripts } from '../../../../scripts/internal-root-claude-transcripts';
import { readExecutionArtifact } from '../../canopy-tools/execution-artifacts';
import type * as Workers from '../../ledger/__tests__/fixtures/tsx-worker-threads';
import {
  buildW5SourceWorker,
  removeW5SourceWorker,
} from './fixtures/bundled-w5-source-worker';
import type * as BundledWorker from './fixtures/bundled-w5-source-worker';
import { reconcileArchivedGitRefsForWorkspace } from '../archived-container-git';
import { ChatStorageV2, type ChatMigrationEntry } from '../chat-storage-v2';
import {
  repairCompletedInternalRootFileTabs,
  rewriteInternalRootFileTabs,
  withInternalRootFileTabRepairs,
} from '../internal-root-file-tabs';
import { diagnoseInternalRootW5 } from '../internal-root-migration-inventory';
import { settleInternalRootW5 } from '../internal-root-migration-maintenance';
import { adoptInternalRootW5Metadata } from '../internal-root-migration-w5-adoption';
import {
  areOwnedPathsUnreplaced,
  canFinishArchiveCleanup,
  destructiveStep,
  hasUnresolvedDestructiveRecovery,
  withDestructiveLifecycle,
} from '../w5-destructive-recovery';
import { diagnoseW5State } from '../w5-maintenance-diagnosis';
import { ChatStateV2Backend } from '../../services/chat-state-v2-backend';
import { defineComposedMigrationCases } from './fixtures/composed-internal-root-migration';
import type {
  InternalRootRepairResult,
  InternalRootMigrationResult,
} from '@canopy/core-runtime/node/internal-root-migration';

jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof BundledWorker>('./fixtures/bundled-w5-source-worker')
    .withBundledW5SourceWorker(
      jest
        .requireActual<typeof Workers>(
          '../../ledger/__tests__/fixtures/tsx-worker-threads',
        )
        .createTsxWorkerThreads(),
    ),
);
jest.setTimeout(120_000);
beforeAll(buildW5SourceWorker);
afterAll(removeW5SourceWorker);

const windows = process.platform === 'win32';
const w5Worker = join(__dirname, 'fixtures/w5-commit-log-source-worker.ts');
const windowsProcessPath = resolve(
  '.cache/bin/win32-x64/canopy-process-identity.exe',
);
const windowsPrincipal = windows
  ? windowsPrincipalObserver(windowsProcessPath)
  : undefined;

type Repairs = Parameters<typeof createInternalRootRelocationRepairs>[0];
type Settlement = NonNullable<Parameters<typeof settleInternalRootW5>[3]>;
type Options = Partial<Parameters<typeof migrateInternalRoot>[2]>;

let temporaryHome: string;
let home: string;
let identity: InternalRootIdentity;
let host: ReturnType<typeof internalRootFilesystemHost>;
let worker: InternalRootMigrationWorker;
let repairs: InternalRootRepairs;
let settled: jest.Mock<Promise<void>, [string]>;
let ownedChildPath = windows
  ? resolve(
      '.cache/native-owned-child',
      `win32-${process.arch}`,
      'core-owned-child.node',
    )
  : undefined;
let nativeBuild: string | undefined;

beforeAll(() => {
  if (process.platform !== 'linux') return;
  nativeBuild = mkdtempSync(join(tmpdir(), 'migration-native-'));
  ownedChildPath = join(nativeBuild, 'core-owned-child.node');
  execFileSync(
    process.execPath,
    [resolve('scripts/build-owned-child.mjs'), '--out', ownedChildPath],
    { stdio: 'pipe' },
  );
});
afterAll(() => {
  if (nativeBuild) rmSync(nativeBuild, { recursive: true, force: true });
});

const environment = { ...process.env };
beforeEach(async () => {
  const temporary = await realpath(tmpdir());
  const socket = 'ir-XXXXXX/.unstoppable-code/runtime/.000000000000';
  const parent =
    windows || Buffer.byteLength(join(temporary, socket)) <= 103
      ? temporary
      : await realpath('/tmp');
  temporaryHome = await realpath(await mkdtemp(join(parent, 'ir-')));
  host = internalRootFilesystemHost(ownedChildPath);
  home = windows ? join(temporaryHome, 'private') : temporaryHome;
  if (windows) await createPrivateMigrationDirectory(home, host);
  process.env.HOME = process.env.USERPROFILE = home;
  identity = internalRootIdentity(home, canopy);
  settled = jest.fn<Promise<void>, [string]>(() => Promise.resolve());
  worker = newWorker();
  repairs = {
    prepare: (): Promise<{ kind: 'ready'; externalFiles: never[] }> =>
      Promise.resolve({ kind: 'ready', externalFiles: [] }),
    repair: (): Promise<{ kind: 'ok' }> => Promise.resolve({ kind: 'ok' }),
    verify: (): Promise<{ kind: 'ok' }> => Promise.resolve({ kind: 'ok' }),
    qualifyPublished: (): Promise<{ kind: 'ok' }> =>
      Promise.resolve({ kind: 'ok' }),
  };
});
afterEach(async () => {
  jest.restoreAllMocks();
  for (const key of ['HOME', 'USERPROFILE', 'CANOPY_DATA_DIR'])
    if (environment[key] === undefined) delete process.env[key];
    else process.env[key] = environment[key];
  await rm(temporaryHome, { recursive: true, force: true });
});

async function portableClone(from: string, to: string): Promise<void> {
  await cp(from, to, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
    filter: async (path) => !(await lstat(path)).isSocket(),
  });
  async function keepTimes(source: string, copy: string): Promise<void> {
    const stat = await lstat(source);
    if (stat.isSocket()) return;
    if (stat.isDirectory())
      for (const name of await readdir(source))
        await keepTimes(join(source, name), join(copy, name));
    const mtime = (Math.floor(stat.mtimeMs) + 0.5) / 1000;
    const set = stat.isSymbolicLink() ? lutimes : utimes;
    await set(copy, stat.atimeMs / 1000, mtime);
  }
  await keepTimes(from, to);
}
function newWorker(
  options: Partial<
    Parameters<typeof createInternalRootMigrationWorker>[0]
  > = {},
): InternalRootMigrationWorker {
  return createInternalRootMigrationWorker({
    filesystemHost: host,
    ownedChildPath,
    ...(windows ? {} : { cloneTree: portableClone }),
    proveCold: () => Promise.resolve(),
    recoverW5: settled,
    ...options,
  });
}
const realRepairs = (options: Partial<Repairs> = {}): InternalRootRepairs =>
  createInternalRootRelocationRepairs({
    filesystemHost: host,
    windowsPrincipal,
    durability: desktopW5Durability,
    ...options,
  });
const settleW5 =
  (options: Settlement = {}) =>
  async (
    root: string,
    qualification: InternalRootColdRecovery,
  ): Promise<void> => {
    await settleInternalRootW5(
      root,
      w5Worker,
      windows
        ? { ...qualification, assertCold: qualification.assertHeld }
        : qualification,
      { ownedChildPath, windowsProcessPath, ...options },
    );
  };
const run = (options: Options = {}): ReturnType<typeof migrateInternalRoot> =>
  migrateInternalRoot(
    worker,
    identity,
    { apply: true, declareInternal: true, ...options },
    repairs,
  );
async function blockers(): Promise<string> {
  const result = await run({ apply: false });
  if (result.kind !== 'inventory') throw new Error('Expected an inventory');
  return result.preflight.blockers.join('\n');
}
const startup = (): void =>
  assertHostBuildStorageStartup({
    home,
    identity: { brandId: identity.brandId, build: 'internal' },
  });
const journal = (): ReturnType<typeof readInternalRootJournal> =>
  readInternalRootJournal(identity, host);

async function put(
  path: string,
  contents: string | Buffer,
  mode = 0o600,
): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, contents, { mode });
  return path;
}
const text = (path: string): Promise<string> => readFile(path, 'utf8');
const old = (...path: string[]): string => join(identity.source, ...path);
const moved = (...path: string[]): string =>
  join(identity.destination, ...path);
const exists = async (path: string): Promise<boolean> =>
  (await statIfPresent(path)) !== null;

async function seed(
  files: Record<string, string | Buffer> = {},
): Promise<void> {
  await createPrivateMigrationDirectory(identity.source, host);
  await put(old('preferences.json'), '{"theme":"dark"}');
  for (const [path, contents] of Object.entries(files))
    await put(old(path), contents);
}
async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await readdir(root, {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(entry.parentPath, entry.name);
    const { ino, mode, mtimeMs } = await lstat(path);
    files[relative(root, path)] = entry.isSymbolicLink()
      ? await readlink(path)
      : entry.isDirectory()
        ? `folder ${mode}`
        : `${ino} ${mode} ${mtimeMs} ${(await readFile(path)).toString('base64')}`;
  }
  return files;
}
async function git(cwd: string, ...args: string[]): Promise<string> {
  const nothing = windows ? 'NUL' : '/dev/null';
  const config = [
    `core.hooksPath=${nothing}`,
    'commit.gpgsign=false',
    'user.name=Fixture',
    'user.email=fixture@example.invalid',
  ].flatMap((value) => ['-c', value]);
  const { stdout } = await promisify(execFile)(
    'git',
    ['--no-optional-locks', ...config, ...args],
    {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: nothing,
      },
    },
  );
  return stdout;
}
async function repository(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await git(path, 'init', '-b', 'main');
  await writeFile(join(path, 'tracked'), 'committed\n');
  await git(path, 'add', '.');
  await git(path, 'commit', '-m', 'Fixture');
  return path;
}
async function dirty(path: string): Promise<void> {
  await writeFile(join(path, 'tracked'), 'unsaved edit\n');
  await writeFile(join(path, 'untracked'), 'new file\n');
}
const status = (path: string): Promise<string> =>
  git(path, 'status', '--porcelain=v1', '--untracked-files=all');
const dirtyStatus = ' M tracked\n?? untracked\n';

const workspaceIndex = (name = 'Fixture'): string =>
  JSON.stringify({
    version: 1,
    workspaces: [{ id: 'fixture', name, type: 'multi-repo', color: 'blue' }],
  });
async function seedProject(): Promise<{ external: string; checkout: string }> {
  const external = await repository(join(home, 'external'));
  const checkout = old('workspaces/fixture/worktrees/feature');
  await seed({
    'workspaces/index.json': workspaceIndex(),
    'workspaces/fixture/workspace.json': JSON.stringify({
      version: 1,
      id: 'fixture',
      repos: [{ id: 'external', repoPath: external }],
    }),
    'workspaces/fixture/worktrees.json': JSON.stringify({
      version: 1,
      worktrees: [
        {
          id: 'feature',
          branchName: 'feature',
          createdAt: '2026-11-06T00:00:00.000Z',
          creation: {
            checkouts: [{ repositoryPath: external, checkoutPath: checkout }],
          },
        },
      ],
    }),
  });
  await git(external, 'worktree', 'add', '-b', 'feature', checkout);
  await dirty(checkout);
  return { external, checkout };
}

function crashAfter<T extends object>(target: T, step: string, nth = 1): T {
  const [method, phase] = step.split(' ');
  let calls = 0;
  return new Proxy(target, {
    get(object, key): unknown {
      const value: unknown = Reflect.get(object, key);
      if (key !== method || typeof value !== 'function') return value;
      return async (...args: unknown[]): Promise<unknown> => {
        const result: unknown = await Reflect.apply(value, object, args);
        const [saved] = args;
        const matches =
          !phase ||
          (typeof saved === 'object' &&
            saved !== null &&
            'phase' in saved &&
            saved.phase === phase);
        if (matches && ++calls === nth) throw new Error('power cut');
        return result;
      };
    },
  });
}

describe('moving the data folder', () => {
  it.each([canopy, unstoppableCode])(
    'moves every project, unsaved change and secret of $displayName once',
    async (brand) => {
      identity = internalRootIdentity(home, brand);
      const { external, checkout } = await seedProject();
      const managed = await repository(old('repos/managed'));
      const linked = old('workspaces/fixture/worktrees/managed');
      const outside = join(home, 'outside');
      const elsewhere = await put(join(home, 'elsewhere/skills'), 'user file');
      if (!windows) {
        await symlink(old('preferences.json'), join(managed, 'pointer'));
        await git(managed, 'add', 'pointer');
        await git(managed, 'commit', '-m', 'Tracked absolute link');
        await mkdir(old('advisor'), { mode: 0o700 });
        await symlink(old('preferences.json'), old('advisor/absolute'));
        await symlink('../preferences.json', old('advisor/relative'));
        await symlink(elsewhere, old('advisor/elsewhere'));
      }
      await git(managed, 'worktree', 'add', '-b', 'managed', linked);
      await git(managed, 'worktree', 'add', '-b', 'outside', outside);
      for (const path of [managed, linked, outside, external])
        await dirty(path);
      const carried: Record<string, string> = {
        'workspaces/.DS_Store': 'stray file',
        'workspaces/fixture/chats/opaque': 'chat \0 bytes',
        'workspaces/not-listed/workspace.json': '{"version":1,"id":"hey"}',
        'w5/canopy-restart.log': 'opaque history',
        'account-proxy-local/auths/account': 'sign-in',
      };
      for (const [path, contents] of Object.entries(carried))
        await put(old(path), contents);
      await put(old('account-proxy-local/config.yaml'), 'regenerated');
      await put(old('readonly'), 'keep me read-only', 0o400);
      await link(old('readonly'), old('second-name'));
      const vault = await put(
        join(identity.historicalSecure, 'vault/vault.sqlite'),
        Buffer.from([0, 255, 2, 42]),
      );
      const { ino: vaultFile } = await lstat(vault);
      const receipt = {
        caller: 'fixture',
        operation: 'core.workspace.update',
        idempotencyKey: 'rename',
        fingerprint: 'rename-request',
      };
      const log = W5CommitLog.open(old('w5/commit-log.sqlite'));
      try {
        log.commit({
          operation: receipt.operation,
          receipt,
          advance: [{ kind: 'workspaces' }],
          files: [
            {
              path: old('workspaces/index.json'),
              contents: workspaceIndex('Renamed'),
              previousFingerprint: fingerprintW5File(workspaceIndex()),
            },
          ],
          outcome: { saved: true },
        });
      } finally {
        log.close();
      }
      repairs = realRepairs();
      worker = newWorker({ recoverW5: settleW5() });
      expect(startup).toThrow('--apply');

      const before = await snapshot(home);
      expect(await run({ apply: false })).toMatchObject({
        kind: 'inventory',
        coldProof: { kind: 'ready' },
        journal: null,
      });
      expect(await snapshot(home)).toEqual(before);
      jest.spyOn(process.stderr, 'write').mockReturnValue(true);
      const result = await run();

      if (result.kind !== 'complete') throw new Error('Expected completion');
      expect(result.recovery).toContain(identity.source);
      expect(result.recovery.includes('because stable uses that folder')).toBe(
        brand.id === 'unstoppable-code',
      );
      expect(startup).not.toThrow();
      for (const path of [
        moved('repos/managed'),
        moved('workspaces/fixture/worktrees/managed'),
        moved('workspaces/fixture/worktrees/feature'),
        outside,
        external,
      ])
        expect([path, await status(path)]).toEqual([path, dirtyStatus]);
      expect(await text(join(checkout, 'untracked'))).toBe('new file\n');
      expect(
        await git(
          moved('workspaces/fixture/worktrees/feature'),
          'branch',
          '--show-current',
        ),
      ).toBe('feature\n');
      expect(
        JSON.parse(await text(moved('workspaces/fixture/worktrees.json'))),
      ).toMatchObject({
        worktrees: [
          {
            creation: {
              checkouts: [
                {
                  repositoryPath: external,
                  checkoutPath: moved('workspaces/fixture/worktrees/feature'),
                },
              ],
            },
          },
        ],
      });
      for (const [path, contents] of Object.entries(carried))
        for (const root of [identity.source, identity.destination])
          expect(await text(join(root, path))).toBe(contents);
      expect(await exists(moved('account-proxy-local/config.yaml'))).toBe(
        false,
      );
      const readonly = await lstat(moved('readonly'));
      const original = await lstat(old('readonly'));
      expect([readonly.mode, readonly.nlink]).toEqual([original.mode, 1]);
      expect(original.nlink).toBe(2);
      if (!windows) {
        expect(await readlink(moved('repos/managed/pointer'))).toBe(
          old('preferences.json'),
        );
        expect(await readlink(moved('advisor/absolute'))).toBe(
          moved('preferences.json'),
        );
        expect(await readlink(moved('advisor/relative'))).toBe(
          '../preferences.json',
        );
        expect(await readlink(moved('advisor/elsewhere'))).toBe(elsewhere);
      }
      const secret = moved('secure-storage/vault/vault.sqlite');
      expect((await lstat(secret)).ino).toBe(vaultFile);
      expect(await exists(identity.historicalSecure)).toBe(false);
      expect(await text(moved('workspaces/index.json'))).toBe(
        workspaceIndex('Renamed'),
      );
      const movedLog = W5CommitLog.open(moved('w5/commit-log.sqlite'));
      try {
        expect(
          movedLog.lookupReceipt(receipt, receipt.fingerprint),
        ).toMatchObject({ status: 'replay', outcome: { saved: true } });
        expect(movedLog.listPendingCommits()).toEqual([]);
      } finally {
        movedLog.close();
      }

      await expect(run()).rejects.toMatchObject({ reason: 'already-complete' });
      await expect(run({ rebuild: true })).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      expect((await lstat(secret)).ino).toBe(vaultFile);
      await rm(identity.source, { recursive: true });
      await seed();
      expect(startup).not.toThrow();
    },
  );

  const stopAfter = async (step: string, options?: Options): Promise<void> => {
    worker = newWorker();
    repairs = realRepairs();
    if (/^(prepare|repair|verify|qualifyPublished)$/.test(step))
      repairs = crashAfter(repairs, step);
    else if (step === 'half a deletion')
      worker.discardDestination = async (): Promise<void> => {
        const discarded = join(identity.coordination, 'discarding');
        await rename(identity.destination, discarded);
        await rm(join(discarded, 'preferences.json'));
        throw new Error('power cut');
      };
    else if (step === 'half a restore') {
      const restoreExternal = worker.restoreExternal.bind(worker);
      worker.restoreExternal = async (current): Promise<void> => {
        await restoreExternal({
          ...current,
          externalFiles: current.externalFiles.slice(0, 1),
          externalSnapshots: current.externalSnapshots?.slice(0, 1),
        });
        throw new Error('power cut');
      };
    } else if (step === 'the staging folder is recorded')
      worker = crashAfter(worker, 'saveJournal building', 2);
    else worker = crashAfter(worker, step);
    expect([step, await run(options).catch(String)]).toEqual([
      step,
      expect.stringMatching(/power cut$/),
    ]);
    worker = newWorker();
    repairs = realRepairs();
  };

  const expectMoved = async (external: string): Promise<void> => {
    const copy = moved('workspaces/fixture/worktrees/feature');
    expect(await status(copy)).toBe(dirtyStatus);
    expect(await git(external, 'worktree', 'list')).toContain(copy);
    expect(await text(moved('workspaces/fixture/worktrees.json'))).toContain(
      copy,
    );
    expect(await text(moved('preferences.json'))).toBe('{"theme":"dark"}');
    expect(await exists(worker.stagingRoot(identity))).toBe(false);
    expect(startup).not.toThrow();
  };

  it('finishes after a crash at every step, without losing or repeating anything', async () => {
    const { external, checkout } = await seedProject();
    await put(join(identity.historicalSecure, 'vault'), 'secret');
    const before = await snapshot(identity.source);
    for (const step of [
      'saveJournal prepared',
      'recoverW5',
      'prepare',
      'saveJournal source-settled',
      'captureExternal',
      'saveJournal building',
      'build',
      'the staging folder is recorded',
      'exposeStaging',
      'repair',
      'verify',
      'seal',
      'sealExternal',
      'saveJournal publishing',
      'verify',
      'publish',
      'qualifyPublished',
      'saveJournal complete',
      'relocateSecure',
    ]) {
      await stopAfter(step);
      expect(await snapshot(identity.source)).toEqual(before);
      expect(startup).toThrow();
    }
    await stopAfter('saveJournal complete');
    expect(await snapshot(identity.source)).toEqual(before);
    await expectMoved(external);
    await expect(run()).rejects.toMatchObject({ reason: 'already-complete' });
    expect(await text(join(checkout, 'untracked'))).toBe('new file\n');
    expect(await text(moved('secure-storage/vault'))).toBe('secret');
    expect(settled).toHaveBeenCalledTimes(3);
  });

  it('does not finish while a moved repository is on another branch than before', async () => {
    const { external } = await seedProject();
    await put(join(identity.historicalSecure, 'vault'), 'secret');
    const branch = (await git(external, 'symbolic-ref', 'HEAD')).trim();
    const publish = worker.publish.bind(worker);
    worker.publish = async (current): Promise<void> => {
      await publish(current);
      await git(external, 'symbolic-ref', 'HEAD', 'refs/heads/moved-on');
    };
    repairs = realRepairs();
    await expect(run()).rejects.toThrow('published-git-state-changed');
    expect(await journal()).toMatchObject({
      phase: 'publishing',
      secureRelocation: 'pending',
    });
    expect(startup).toThrow('incomplete');
    expect(await text(join(identity.historicalSecure, 'vault'))).toBe('secret');
    await git(external, 'symbolic-ref', 'HEAD', branch);
    worker = newWorker();
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
    await expectMoved(external);
    expect(await text(moved('secure-storage/vault'))).toBe('secret');
  });

  it('rebuilds from the old folder after a crash at every step', async () => {
    const { external } = await seedProject();
    repairs = realRepairs();
    await run();
    const before = await snapshot(identity.source);
    await writeFile(moved('preferences.json'), 'a change to throw away');
    for (const step of [
      'saveJournal restoring-external',
      'half a restore',
      'restoreExternal',
      'saveJournal rebuilding',
      'half a deletion',
      'discardDestination',
      'saveJournal source-settled',
      'prepare',
      'saveJournal building',
      'repair',
      'saveJournal publishing',
      'publish',
      'qualifyPublished',
    ]) {
      await stopAfter(step, { rebuild: true });
      expect(await snapshot(identity.source)).toEqual(before);
      expect(startup).toThrow();
    }
    await expect(run({ rebuild: true })).resolves.toMatchObject({
      kind: 'complete',
    });
    expect(await snapshot(identity.source)).toEqual(before);
    await expectMoved(external);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('starts again from newer work after a stop at any step, keeping every earlier attempt', async () => {
    const { external } = await seedProject();
    const attempts: [string, string][] = [];
    for (const step of [
      'saveJournal source-settled',
      'saveJournal building',
      'repair',
      'saveJournal publishing',
      'publish',
      'saveJournal complete',
    ]) {
      await stopAfter(step, { restart: attempts.length > 0 });
      const current = await journal();
      attempts.push([
        join(identity.coordination, `restarted-${current?.transactionId}`),
        await text(join(identity.coordination, 'journal.json')),
      ]);
      await put(old('continued-work'), step);
      if (step !== 'saveJournal complete')
        await expect(run()).rejects.toMatchObject({ reason: 'source-changed' });
    }
    worker = crashAfter(newWorker(), 'preserveUnpublished', 2);
    await expect(run({ restart: true })).rejects.toThrow('power cut');
    expect(startup).toThrow();
    await expect(freshStart()).rejects.toMatchObject({
      reason: 'recovery-required',
    });
    await expect(run({ restart: true })).resolves.toMatchObject({
      kind: 'complete',
    });
    expect(await text(moved('continued-work'))).toBe('saveJournal complete');
    await expectMoved(external);
    for (const [aside, saved] of attempts)
      expect(await text(join(aside, 'journal.json'))).toBe(saved);
    await expect(run({ restart: true })).rejects.toMatchObject({
      reason: 'recovery-required',
    });
  });
});

describe('refusing an unsafe move', () => {
  const writers = new InternalRootMigrationRefused(
    'writer-active',
    'The app is still running.',
  );
  it.each<[string, string, () => Promise<void>]>([
    [
      'there is no old folder',
      'source-missing',
      async (): Promise<void> => {
        await put(old('../.canopy-rc/keep'), 'another installation');
      },
    ],
    [
      'only the old secret store exists',
      'source-missing',
      (): Promise<void> =>
        createPrivateMigrationDirectory(identity.historicalSecure, host),
    ],
    [
      'the new folder already holds data',
      'destination-exists',
      async (): Promise<void> => {
        await seed();
        await createPrivateMigrationDirectory(identity.destination, host);
        await put(moved('keep'), 'my data');
      },
    ],
    [
      'the new folder is a link',
      'unsupported-layout',
      async (): Promise<void> => {
        await seed();
        await symlink(
          identity.source,
          identity.destination,
          windows ? 'junction' : 'dir',
        );
      },
    ],
    [
      'someone else made the staging folder',
      'destination-exists',
      async (): Promise<void> => {
        await seed();
        await put(join(worker.stagingRoot(identity), 'independent'), 'keep');
      },
    ],
    [
      'the chosen folder is a link',
      'unsupported-layout',
      async (): Promise<void> => {
        await seed();
        const alias = join(home, 'alias');
        await symlink(identity.source, alias, windows ? 'junction' : 'dir');
        identity = internalRootIdentity(home, canopy, alias);
      },
    ],
    [
      'the old folder is on another volume',
      'unsupported-layout',
      async (): Promise<void> => {
        await seed();
        const observe = storageObservation.observeStoragePathSync;
        jest
          .spyOn(storageObservation, 'observeStoragePathSync')
          .mockImplementation((path) => {
            const observed = observe(path);
            if (path === identity.source && observed.stat)
              Object.defineProperty(observed.stat, 'dev', {
                value: observed.stat.dev + 1,
              });
            return observed;
          });
      },
    ],
    [
      'the app is still running',
      'writer-active',
      async (): Promise<void> => {
        await seed();
        worker = newWorker({ proveCold: () => Promise.reject(writers) });
      },
    ],
    [
      'the disk is too full',
      'insufficient-space',
      async (): Promise<void> => {
        await seed();
        worker.space = (): Promise<{
          requiredBytes: number;
          availableBytes: number;
        }> => Promise.resolve({ requiredBytes: 2, availableBytes: 1 });
      },
    ],
    [
      'a stable installation owns the old folder',
      'stable-owned',
      async (): Promise<void> => {
        identity = internalRootIdentity(home, unstoppableCode);
        await seed({
          'build-storage-owner.json': JSON.stringify({
            version: 1,
            brandId: 'unstoppable-code',
            build: 'stable',
          }),
        });
      },
    ],
    [
      'a shared-brand folder has its own secrets',
      'stable-owned',
      async (): Promise<void> => {
        identity = internalRootIdentity(home, unstoppableCode);
        await seed({ 'secure-storage/vault': 'secret' });
      },
    ],
    [
      'secrets exist in both old places',
      'recovery-required',
      async (): Promise<void> => {
        await seed({ 'secure-storage/vault': 'secret' });
        await put(join(identity.historicalSecure, 'vault'), 'other secret');
      },
    ],
    [
      'a Git link to rewrite is inside the old folder',
      'unsupported-layout',
      async (): Promise<void> => {
        await seed();
        linkedFiles([old('preferences.json')]);
      },
    ],
    [
      'the same Git link is listed twice',
      'repair-refused',
      async (): Promise<void> => {
        await seed();
        const file = await put(join(home, 'gitdir'), 'link');
        linkedFiles([file, file]);
      },
    ],
    [
      'a Git link is too large to save first',
      'unsupported-layout',
      async (): Promise<void> => {
        await seed();
        linkedFiles([
          await put(join(home, 'gitdir'), Buffer.alloc(1024 * 1024 + 1)),
        ]);
      },
    ],
  ])('refuses when %s', async (_label, reason, arrange) => {
    await arrange();
    const before = await snapshot(home);
    await expect(run()).rejects.toMatchObject({ reason });
    expect(await snapshot(home)).toEqual(before);
    expect(settled).not.toHaveBeenCalled();
  });

  it('checks the Git files it will edit for other users before it starts on Linux', async () => {
    await seed();
    const file = await put(join(home, 'external/.git/gitdir'), 'keep');
    const proveCold = worker.proveCold.bind(worker);
    worker = {
      ...worker,
      os: 'linux',
      proveCold: async (checked, files): Promise<void> => {
        await proveCold(checked, files);
        if (files?.includes(file))
          throw new InternalRootMigrationRefused(
            'cold-proof-unavailable',
            'The Git file may be in use.',
          );
      },
    };
    const prepare = repairs.prepare.bind(repairs);
    repairs.coldExternalFiles = (): Promise<string[]> =>
      Promise.resolve([file]);
    await expect(run({ apply: false })).resolves.toMatchObject({
      coldProof: { kind: 'refused', reason: 'cold-proof-unavailable' },
    });
    for (const found of ['early', 'while preparing']) {
      if (found !== 'early') {
        repairs.coldExternalFiles = (): Promise<never[]> => Promise.resolve([]);
        repairs.prepare = (): Promise<{
          kind: 'ready';
          externalFiles: string[];
        }> => Promise.resolve({ kind: 'ready', externalFiles: [file] });
      }
      await expect(run()).rejects.toMatchObject({
        reason: 'cold-proof-unavailable',
      });
      expect(await journal()).toBeNull();
      expect(await exists(worker.stagingRoot(identity))).toBe(false);
      expect(await exists(identity.destination)).toBe(false);
    }
    expect(await text(file)).toBe('keep');
    repairs.prepare = prepare;
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
  });

  it('refuses readable-by-others folders and says how to fix the old secret store', async () => {
    await seed();
    if (windows) {
      const icacls = (...args: string[]): Promise<unknown> =>
        promisify(execFile)('icacls.exe', [identity.source, ...args]);
      await icacls('/grant', '*S-1-1-0:R');
      await expect(run()).rejects.toThrow('private-dacl');
      await icacls('/remove:g', '*S-1-1-0');
      return;
    }
    await chmod(identity.source, 0o755);
    await expect(run()).rejects.toMatchObject({ reason: 'unsupported-layout' });
    await chmod(identity.source, 0o700);
    await mkdir(identity.historicalSecure);
    await chmod(identity.historicalSecure, 0o755);
    await expect(run()).rejects.toThrow(
      `chmod 700 '${identity.historicalSecure}'`,
    );
    expect((await lstat(identity.historicalSecure)).mode & 0o777).toBe(0o755);
    expect(await exists(identity.coordination)).toBe(false);
  });

  it('changes nothing until the move can repair what it copies', async () => {
    await seed();
    const apply = (rebuild: boolean): Promise<unknown> =>
      migrateInternalRoot(worker, identity, {
        apply: true,
        declareInternal: true,
        rebuild,
      });
    await expect(apply(false)).rejects.toMatchObject({
      reason: 'repair-unavailable',
    });
    expect(await exists(identity.coordination)).toBe(false);
    expect(await exists(identity.destination)).toBe(false);
    await run();
    const saved = await journal();
    const copy = await snapshot(identity.destination);
    await expect(apply(true)).rejects.toMatchObject({
      reason: 'repair-unavailable',
    });
    expect(await journal()).toEqual(saved);
    expect(await snapshot(identity.destination)).toEqual(copy);
  });

  it('needs the shared brand declared internal, even to resume', async () => {
    identity = internalRootIdentity(home, unstoppableCode);
    await seed();
    await expect(run({ declareInternal: false })).rejects.toMatchObject({
      reason: 'ownership-required',
    });
    worker = crashAfter(worker, 'recoverW5');
    await expect(run()).rejects.toThrow('power cut');
    await expect(run({ declareInternal: false })).rejects.toMatchObject({
      reason: 'ownership-required',
    });
    await put(old('secure-storage/vault'), 'secret');
    await expect(run()).rejects.toMatchObject({ reason: 'stable-owned' });
    expect(await exists(identity.destination)).toBe(false);
  });

  it('lists every blocker at once without writing anything', async () => {
    await seed({
      'workspaces/index.json': '{"version":1,"workspaces":[]}',
      'repos/broken-one/.git': 'invalid',
      'repos/broken-two/.git': 'invalid',
    });
    const log = W5CommitLog.open(
      await put(old('w5/commit-log.sqlite'), Buffer.alloc(0)),
    );
    log.reserve({
      reservationId: 'uncertain-create',
      operation: 'core.worktree.create',
      diagnostics: null,
    });
    log.close();
    worker = newWorker({
      diagnose: diagnoseInternalRootW5,
      proveCold: () => Promise.reject(writers),
    });
    repairs = realRepairs();
    const before = await snapshot(home);
    const listed = await blockers();
    for (const blocker of [
      'uncertain-create',
      'broken-one',
      'broken-two',
      'The app is still running.',
    ])
      expect(listed).toContain(blocker);
    expect(await snapshot(home)).toEqual(before);
    await createPrivateMigrationDirectory(identity.destination, host);
    expect(await blockers()).toContain('never delete it');
  });

  it('accepts only a separate, absolute folder as the source to move', async () => {
    for (const invalid of [
      '',
      'relative',
      home,
      identity.destination,
      moved('child'),
      identity.coordination,
      identity.historicalSecure,
      worker.stagingRoot(identity),
      join(home, '.canopy-internal-startup.json'),
    ])
      expect(() => internalRootIdentity(home, canopy, invalid)).toThrow();
    const usual = identity;
    await seed();
    identity = internalRootIdentity(home, canopy, join(home, 'chosen'));
    await seed({ chosen: 'yes' });
    worker = crashAfter(worker, 'recoverW5');
    await expect(run()).rejects.toThrow('power cut');
    expect(startup).toThrow('--source-dir');
    const chosen = identity;
    identity = usual;
    await expect(run()).rejects.toMatchObject({
      reason: 'journal-unsupported',
    });
    identity = chosen;
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
    expect(await text(moved('chosen'))).toBe('yes');
    await rm(identity.source, { recursive: true });
    expect(startup).not.toThrow();
  });

  it('runs one move at a time', async () => {
    await seed();
    const release = await worker.coordinate(identity);
    await expect(run()).rejects.toMatchObject({ reason: 'coordination-held' });
    await release();
    const coordinate = worker.coordinate.bind(worker);
    worker.coordinate = async (selected): Promise<() => Promise<void>> => {
      worker.coordinate = coordinate;
      worker = crashAfter(worker, 'saveJournal prepared');
      await expect(run()).rejects.toThrow('power cut');
      return coordinate(selected);
    };
    await expect(run()).rejects.toMatchObject({ reason: 'source-changed' });
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
  });
});

function linkedFiles(files: string[]): void {
  repairs = {
    ...repairs,
    prepare: (): Promise<{ kind: 'ready'; externalFiles: string[] }> =>
      Promise.resolve({ kind: 'ready', externalFiles: files }),
    repair: async (): Promise<{ kind: 'ok' }> => {
      for (const file of files) await writeFile(file, identity.destination);
      return { kind: 'ok' };
    },
    verify: async (): Promise<
      | { kind: 'refused'; recovery: string }
      | { kind: 'ok'; recovery?: undefined }
    > => {
      for (const file of files)
        if ((await text(file)) !== identity.destination)
          return { kind: 'refused', recovery: 'Git link changed' };
      return { kind: 'ok' };
    },
  };
}
async function seedLinks(): Promise<[string, string]> {
  await seed({ 'w5/receipt.json': 'before' });
  const files: [string, string] = [
    await put(join(home, 'first-gitdir'), identity.source),
    await put(join(home, 'second-gitdir'), identity.source),
  ];
  linkedFiles(files);
  return files;
}

describe('data that changes during the move', () => {
  const edit = async (path: string): Promise<void> => {
    await writeFile(path, 'edited by someone else');
  };
  const replace = async (path: string): Promise<void> => {
    await rename(path, join(home, 'set-aside'));
    await createPrivateMigrationDirectory(path, host);
    await edit(join(path, 'independent'));
  };
  type Change = [string, string, (links: string[]) => Promise<void>];
  const second = (links: string[]): string => links[1] ?? '';
  const refusesUntouched = async (
    reason: string,
    options?: Options,
  ): Promise<void> => {
    const before = await snapshot(home);
    delete before[relative(home, identity.coordination)];
    await expect(run(options)).rejects.toMatchObject({ reason });
    expect(await snapshot(home)).toMatchObject(before);
  };

  it.each<Change>([
    [
      'the old folder',
      'source-changed',
      (): Promise<void> => edit(old('preferences.json')),
    ],
    [
      'only the date of a file',
      'source-changed',
      (): Promise<void> =>
        utimes(old('preferences.json'), new Date(), new Date(1)),
    ],
    [
      'a saved record that kept its size and date',
      'source-changed',
      async (): Promise<void> => {
        const path = old('w5/receipt.json');
        const { atimeMs, mtimeMs } = await lstat(path);
        await writeFile(path, 'after!');
        await utimes(path, atimeMs / 1000, mtimeMs / 1000);
      },
    ],
    [
      'the prepared copy',
      'source-changed',
      (): Promise<void> =>
        edit(join(worker.stagingRoot(identity), 'preferences.json')),
    ],
    [
      'the prepared copy, wholesale',
      'destination-exists',
      (): Promise<void> => replace(worker.stagingRoot(identity)),
    ],
    [
      'the new folder',
      'destination-exists',
      async (): Promise<void> => {
        await createPrivateMigrationDirectory(identity.destination, host);
        await edit(moved('independent'));
      },
    ],
    [
      'a Git link',
      'repair-refused',
      (links): Promise<void> => edit(second(links)),
    ],
  ])(
    'never publishes over a change to %s after a crash',
    async (_label, reason, change) => {
      const links = await seedLinks();
      worker = crashAfter(worker, 'saveJournal publishing');
      await expect(run()).rejects.toThrow('power cut');
      await change(links);
      await refusesUntouched(reason);
      expect(startup).toThrow('incomplete');
    },
  );

  it.each<Change>([
    [
      'its files',
      'source-changed',
      (): Promise<void> => edit(moved('preferences.json')),
    ],
    [
      'the whole folder',
      'destination-exists',
      (): Promise<void> => replace(identity.destination),
    ],
    [
      'a Git link',
      'recovery-required',
      (links): Promise<void> => edit(second(links)),
    ],
  ])(
    'never accepts a published copy when %s changed after a crash',
    async (_label, reason, change) => {
      const links = await seedLinks();
      worker = crashAfter(worker, 'publish');
      await expect(run()).rejects.toThrow('power cut');
      await change(links);
      await refusesUntouched(reason);
      expect(startup).toThrow('incomplete');
    },
  );

  it.each<Change>([
    [
      'the old folder changed',
      'source-changed',
      (): Promise<void> => edit(old('preferences.json')),
    ],
    [
      'the old folder was recreated',
      'source-changed',
      async (): Promise<void> => {
        await rename(identity.source, join(home, 'set-aside'));
        await seed();
      },
    ],
    [
      'the new folder was replaced',
      'destination-exists',
      (): Promise<void> => replace(identity.destination),
    ],
    [
      'the new folder holds secrets',
      'recovery-required',
      async (): Promise<void> => {
        await put(moved('secure-storage/vault'), 'secret');
      },
    ],
    [
      'a Git link was edited',
      'recovery-required',
      (links): Promise<void> => edit(second(links)),
    ],
    [
      'a Git link changed permissions',
      'recovery-required',
      (links): Promise<void> => chmod(second(links), windows ? 0o400 : 0o644),
    ],
    [
      'the saved Git link is missing',
      'recovery-required',
      async (): Promise<void> => rm(await savedLink()),
    ],
    [
      'the saved Git link is damaged',
      'recovery-required',
      async (): Promise<void> => edit(await savedLink()),
    ],
  ])(
    'keeps a finished move when a rebuild finds %s',
    async (_label, reason, change) => {
      const links = await seedLinks();
      await run();
      await change(links);
      await refusesUntouched(reason, { rebuild: true });
      if (windows) await chmod(second(links), 0o600);
    },
  );
  it.each(['restoring-external', 'rebuilding'])(
    'keeps operator edits when resuming %s',
    async (phase): Promise<void> => {
      const links = await seedLinks();
      await run();
      if (phase === 'restoring-external') {
        const restore = worker.restoreExternal.bind(worker);
        worker.restoreExternal = async (current): Promise<void> => {
          await restore({
            ...current,
            externalFiles: current.externalFiles.slice(0, 1),
            externalSnapshots: current.externalSnapshots?.slice(0, 1),
          });
          throw new Error('power cut');
        };
      } else {
        worker = crashAfter(worker, 'saveJournal rebuilding');
      }
      await expect(run({ rebuild: true })).rejects.toThrow('power cut');
      worker = newWorker();
      await edit(links[1]);
      const destination = async (): Promise<string> =>
        migrationNodeIdentity(
          identity.destination,
          await lstat(identity.destination),
        );
      const before = await destination();
      await refusesUntouched('recovery-required', { rebuild: true });
      expect(await destination()).toBe(before);
      expect((await journal())?.phase).toBe(phase);
    },
  );

  async function savedLink(): Promise<string> {
    const names = await readdir(identity.coordination);
    const name = names.find((entry) => entry.endsWith('.preimage'));
    if (!name) throw new Error('No Git link was saved');
    return join(identity.coordination, name);
  }

  it.each([
    ['repairing the copy', 'repair', 1],
    ['checking the copy', 'verify', 1],
    ['the last check before publishing', 'verify', 2],
  ] as const)(
    'stops when the old folder changes while %s',
    async (_label, step, nth) => {
      await seedLinks();
      const original = repairs[step];
      let calls = 0;
      repairs[step] = async (context): Promise<InternalRootRepairResult> => {
        if (++calls === nth) await edit(old('preferences.json'));
        return original(context);
      };
      await expect(run()).rejects.toMatchObject({ reason: 'source-changed' });
      expect(await text(old('preferences.json'))).toBe(
        'edited by someone else',
      );
      expect(await exists(identity.destination)).toBe(false);
    },
  );

  it('publishes nothing while a repair or check refuses, then finishes', async () => {
    const links = await seedLinks();
    const working = repairs;
    const refusal = { kind: 'refused', recovery: 'Repair it first' } as const;
    for (const step of ['repair', 'verify'] as const) {
      repairs = {
        ...working,
        [step]: (): Promise<{
          readonly kind: 'refused';
          readonly recovery: 'Repair it first';
        }> => Promise.resolve(refusal),
      };
      await expect(run()).rejects.toMatchObject({ reason: 'repair-refused' });
      expect(await exists(identity.destination)).toBe(false);
    }
    repairs = {
      ...working,
      qualifyPublished: (): Promise<{
        readonly kind: 'refused';
        readonly recovery: 'Repair it first';
      }> => Promise.resolve(refusal),
    };
    await expect(run()).rejects.toThrow('published but unqualified');
    expect((await journal())?.phase).toBe('publishing');
    repairs = working;
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
    for (const file of links)
      expect(await text(file)).toBe(identity.destination);
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('keeps both secret stores when they collide, and finishes a version 6 record', async () => {
    await seed();
    await put(join(identity.historicalSecure, 'own'), 'mine');
    const saveJournal = worker.saveJournal.bind(worker);
    worker.saveJournal = async (current): Promise<void> => {
      await saveJournal(current);
      if (current.phase === 'complete')
        await put(moved('secure-storage/other'), 'theirs');
    };
    await expect(run()).rejects.toMatchObject({
      reason: 'secure-relocation-conflict',
    });
    expect(await text(join(identity.historicalSecure, 'own'))).toBe('mine');
    expect(await text(moved('secure-storage/other'))).toBe('theirs');
    expect(startup).toThrow('incomplete');
    worker = newWorker();
    await rename(moved('secure-storage'), join(home, 'set-aside'));
    const pending = await journal();
    if (!pending) throw new Error('Expected a pending record');
    await worker.saveJournal({ ...pending, version: 6 });
    await expect(run()).resolves.toMatchObject({
      journal: { version: 7, secureRelocation: 'complete' },
    });
    expect(await text(moved('secure-storage/own'))).toBe('mine');
  });
});

describe('starting the move again', () => {
  it.each([
    ['only the copy', 1],
    ['the copy and the evidence', 2],
    ['everything', 3],
  ])('finishes setting %s aside after a stop', async (_label, moves) => {
    await seedProject();
    await lifecycleRecord({ state: 'completed' });
    repairs = realRepairs();
    worker = crashAfter(worker, 'build');
    await expect(run()).rejects.toThrow('power cut');
    const names = await readdir(identity.coordination);
    const aside = join(
      identity.coordination,
      `restarted-${(await journal())?.transactionId}`,
    );
    const parts = [
      ['staging'],
      names.filter((name) => /^(external|lifecycle-journals)-/.test(name)),
      ['journal.json'],
    ];
    expect(parts[1]).toHaveLength(3);
    await createPrivateMigrationDirectory(aside, host);
    for (const name of parts.slice(0, moves).flat())
      await rename(join(identity.coordination, name), join(aside, name));
    await put(old('continued-work'), 'keep');
    await expect(run({ restart: true })).resolves.toMatchObject({
      kind: 'complete',
    });
    expect(await text(moved('continued-work'))).toBe('keep');
    expect((await readdir(aside)).sort()).toEqual(parts.flat().sort());
  });

  it('keeps leaving out what the person gave up on, wherever a restart stops', async () => {
    await seed();
    const { path: record, bytes } = await lifecycleRecord();
    const checkouts = ['first', 'second'].map((name) => old('repos', name));
    for (const checkout of checkouts) {
      await put(join(checkout, '.git'), 'gitdir: /missing/repository\n');
      await put(join(checkout, 'keep'), 'unique work');
    }
    const chosen = (): void =>
      installed({ abandonArchives: ['fixture/crow'] }, checkouts);
    chosen();
    worker = crashAfter(worker, 'build');
    await expect(run()).rejects.toThrow('power cut');
    const first = await journal();
    const saved = await text(join(identity.coordination, 'journal.json'));
    await put(old('continued-work'), 'keep');
    const marker = join(identity.coordination, 'restart.json');
    for (const [step, nth] of [
      ['preserveUnpublished', 2],
      ['recoverW5', 1],
      ['preserveUnpublished', 2],
    ] as const) {
      chosen();
      worker = crashAfter(worker, step, nth);
      await expect(run({ restart: true })).rejects.toThrow('power cut');
      const plan = await readInternalRootAbandonmentPlan(
        identity,
        await journal(),
        host,
      );
      expect(plan?.abandonedCheckouts).toEqual(checkouts);
      expect(
        plan?.lifecycleJournals?.map(({ abandoned }) => abandoned),
      ).toMatchObject([{ workspaceId: 'fixture', worktreeId: 'crow' }]);
    }
    const selected = await text(marker);
    await writeFile(
      marker,
      JSON.stringify({ version: 1, transactionId: '../outside' }),
    );
    await expect(
      readInternalRootAbandonmentPlan(identity, null, host),
    ).rejects.toThrow(JSON.stringify(marker));
    await writeFile(marker, selected);
    chosen();
    await run();
    expect(
      await text(
        join(
          identity.coordination,
          `restarted-${first?.transactionId}`,
          'journal.json',
        ),
      ),
    ).toBe(saved);
    expect(await text(moved('continued-work'))).toBe('keep');
    expect(await text(record)).toBe(bytes);
    for (const path of [record, ...checkouts])
      expect(await exists(moved(relative(identity.source, path)))).toBe(false);
    for (const checkout of checkouts)
      expect(await text(join(checkout, 'keep'))).toBe('unique work');
  });

  it('refuses once the new folder is in use', async () => {
    await seedLinks();
    worker = crashAfter(worker, 'publish');
    await expect(run()).rejects.toThrow('power cut');
    await put(moved('new-work'), 'made in the new folder');
    await expect(run({ restart: true })).rejects.toMatchObject({
      reason: 'recovery-required',
    });
    expect(await text(moved('new-work'))).toBe('made in the new folder');
  });

  it.each([
    ['removed', true],
    ['pruned by Git', false],
  ])('restarts with a worktree %s since', async (_label, removed) => {
    const { external, checkout } = await seedProject();
    repairs = crashAfter(realRepairs(), 'repair');
    await expect(run()).rejects.toThrow('power cut');
    await rm(join(external, '.git/worktrees/feature'), { recursive: true });
    if (removed) await rm(checkout, { recursive: true });
    repairs = realRepairs();
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    await expect(run({ restart: true })).resolves.toMatchObject({
      kind: 'complete',
    });
    const copy = moved('workspaces/fixture/worktrees/feature');
    if (removed) expect(await exists(copy)).toBe(false);
    else expect(await text(join(copy, 'untracked'))).toBe('new file\n');
  });
});

describe('the saved record of the move', () => {
  it.each([
    ...[1, 2, 3, 4, 5, 8].map((version) => ({ version })),
    { stagingRoot: '/elsewhere' },
    { externalFiles: ['/repo/gitdir', '/repo/gitdir'] },
    { phase: 'invented' },
  ])('refuses a record with %j and leaves everything alone', async (change) => {
    await seed();
    await run();
    const path = join(identity.coordination, 'journal.json');
    const saved: unknown = JSON.parse(await text(path));
    await writeFile(path, JSON.stringify(Object.assign({}, saved, change)));
    const before = await snapshot(home);
    for (const options of [{ apply: false }, {}, { rebuild: true }])
      await expect(run(options)).rejects.toMatchObject({
        reason: 'journal-unsupported',
      });
    expect(startup).toThrow();
    expect(await snapshot(home)).toEqual(before);
  });

  it('finishes a version 7 move that never listed its archives', async () => {
    await seed();
    repairs = realRepairs();
    const saveJournal = worker.saveJournal.bind(worker);
    worker.saveJournal = async (saved): Promise<void> => {
      if (saved.phase !== 'source-settled' || !saved.repairPlan)
        return saveJournal(saved);
      const { lifecycleJournals, ...plan } = saved.repairPlan;
      expect(lifecycleJournals).toEqual([]);
      await saveJournal({ ...saved, repairPlan: plan });
      throw new Error('power cut');
    };
    await expect(run()).rejects.toThrow('power cut');
    const saved = await journal();
    expect(saved).toMatchObject({ version: 7, phase: 'source-settled' });
    expect(saved?.repairPlan).not.toHaveProperty('lifecycleJournals');
    worker = newWorker();
    repairs = realRepairs();
    await expect(run()).resolves.toMatchObject({
      kind: 'complete',
      journal: { transactionId: saved?.transactionId },
    });
  });

  it('keeps the last readable record when a new one is too large', async () => {
    await seed();
    await run();
    const saved = await journal();
    if (!saved) throw new Error('Expected a record');
    await expect(
      worker.saveJournal({
        ...saved,
        externalFiles: [`/${'x'.repeat(17 * 1024 * 1024)}`],
      }),
    ).rejects.toMatchObject({ reason: 'unsupported-layout' });
    expect(await journal()).toEqual(saved);
  });

  it.each<[string, unknown]>([
    ['damaged', undefined],
    ['from another move', { transactionId: 'other' }],
    ['for another plan', { planFingerprint: '0'.repeat(64) }],
    ['holding an invalid record', { lifecycleJournals: [{}] }],
    ['naming an outside path', { abandonedPaths: ['../outside'] }],
  ])('refuses frozen history that is %s', async (_label, change) => {
    await seed();
    const { path: record, bytes } = await lifecycleRecord({
      state: 'completed',
    });
    repairs = realRepairs();
    worker = crashAfter(worker, 'saveJournal building');
    await expect(run()).rejects.toThrow('power cut');
    const names = await readdir(identity.coordination);
    const path = join(
      identity.coordination,
      names.find((name) => name.startsWith('lifecycle-journals')) ?? '',
    );
    const saved = await text(path);
    const evidence: unknown = JSON.parse(saved);
    await writeFile(
      path,
      change ? JSON.stringify(Object.assign({}, evidence, change)) : 'broken',
    );
    await expect(run()).rejects.toMatchObject({
      reason: 'journal-unsupported',
    });
    await rm(path);
    await expect(run()).rejects.toThrow('Lifecycle journal membership changed');
    await writeFile(path, saved, { mode: 0o600 });
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
    expect(await text(record)).toBe(bytes);
  });
});

const freshStart = (): Promise<unknown> =>
  createFreshInternalRoot({
    identity,
    worker,
    ownedChildPath,
    windowsPrincipal,
  });
describe('starting empty instead', () => {
  const record = (): string =>
    join(home, `.${identity.brandId}-internal-startup.json`);

  it.each([canopy, unstoppableCode])(
    'opens an empty $displayName folder without reading the old one',
    async (brand) => {
      identity = internalRootIdentity(home, brand);
      await writeFile(identity.source, 'not even a folder', { mode: 0o600 });
      await freshStart();
      expect(await readdir(identity.destination)).toEqual([]);
      expect(startup).not.toThrow();
      await put(moved('new'), 'data');
      expect(startup).not.toThrow();
      expect(await text(identity.source)).toBe('not even a folder');
      await expect(freshStart()).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      const choice: unknown = JSON.parse(await text(record()));
      for (const field of ['brandId', 'principal', 'publicationIdentity']) {
        await writeFile(
          record(),
          JSON.stringify(Object.assign({}, choice, { [field]: 'foreign' })),
        );
        expect(startup).toThrow();
      }
      await writeFile(record(), JSON.stringify(choice));
      expect(startup).not.toThrow();
      await put(join(identity.coordination, 'journal.json'), '{"version":999}');
      expect(startup).toThrow();
    },
  );

  it.each<[string, () => Promise<unknown>]>([
    [
      'the new folder holds data',
      async (): Promise<void> => {
        await createPrivateMigrationDirectory(identity.destination, host);
        await put(moved('keep'), 'data');
      },
    ],
    [
      'the new folder is readable by others',
      async (): Promise<void> => {
        await createPrivateMigrationDirectory(identity.destination, host);
        if (windows)
          await promisify(execFile)('icacls.exe', [
            identity.destination,
            '/grant',
            '*S-1-1-0:R',
          ]);
        else await chmod(identity.destination, 0o755);
      },
    ],
    [
      'a copy is being prepared',
      (): Promise<void> =>
        createPrivateMigrationDirectory(worker.stagingRoot(identity), host),
    ],
    ['the move already finished', run],
    [
      'the app is running',
      (): Promise<void> => {
        worker.proveCold = (): Promise<void> =>
          Promise.reject(new Error('still running'));
        return Promise.resolve();
      },
    ],
    [
      'the app starts meanwhile',
      (): Promise<void> => {
        jest
          .spyOn(worker, 'proveCold')
          .mockResolvedValueOnce(undefined)
          .mockRejectedValue(new Error('still running'));
        return Promise.resolve();
      },
    ],
  ])('refuses when %s', async (_label, arrange) => {
    await seed();
    await arrange();
    const kept = (await exists(identity.destination))
      ? await snapshot(identity.destination)
      : {};
    await expect(freshStart()).rejects.toThrow();
    expect(await exists(record())).toBe(false);
    if (await exists(identity.destination))
      expect(await snapshot(identity.destination)).toEqual(kept);
    expect(await text(old('preferences.json'))).toBe('{"theme":"dark"}');
  });

  it('never replaces a choice made meanwhile', async () => {
    await seed();
    jest
      .spyOn(worker, 'proveCold')
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        await put(record(), 'another choice');
      });
    await expect(freshStart()).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await text(record())).toBe('another choice');
    expect(await readdir(identity.destination)).toEqual([]);
    expect(startup).toThrow();
  });
});

const archiveStep = (
  phase: string,
  state: 'done' | 'pending' = 'done',
): DestructiveRecoveryRecord['steps'][number] => ({ phase, state });
const archivedAt = '2026-10-30T16:58:14.329Z';
const nodeIdentity = async (path: string): Promise<string> => {
  const { dev, ino, birthtimeMs } = await lstat(path);
  return `${dev}:${ino}:${birthtimeMs}`;
};

async function lifecycleRecord(
  change: Partial<DestructiveRecoveryRecord> = {},
): Promise<{
  path: string;
  bytes: string;
  record: DestructiveRecoveryRecord & { worktreeId: string; createdAt: string };
}> {
  const workspace = old('workspaces/fixture');
  await put(join(workspace, 'archived-containers/crow/payload'), 'half saved');
  await put(join(workspace, 'worktree-data/crow/chat'), 'chat payload');
  const token = '00000000-0000-4000-8000-000000000001';
  await put(join(workspace, '.w5-incarnation'), token);
  const metadata = join(workspace, 'worktree-data/crow');
  const record = {
    version: 1 as const,
    operationId: '00000000-0000-4000-8000-000000000003',
    operation: 'worktree-archive' as const,
    workspaceId: 'fixture',
    worktreeId: 'crow',
    createdAt: archivedAt,
    state: 'recovery-required' as const,
    directoryIdentity: `${await nodeIdentity(workspace)}:${token}`,
    steps: [
      archiveStep('live-state-teardown'),
      archiveStep('retained-payload-capture', 'pending'),
    ],
    ownedPaths: [
      { path: metadata, identity: await nodeIdentity(metadata) },
      { path: join(workspace, 'worktrees/crow'), identity: null },
    ],
    ...change,
  };
  const name = createHash('sha256')
    .update(JSON.stringify(['fixture', 'crow']))
    .digest('hex');
  const bytes = JSON.stringify(record);
  const path = await put(
    old('w5/destructive-lifecycles', `${name}.json`),
    bytes,
  );
  return {
    path,
    bytes,
    record: { ...record, worktreeId: 'crow', createdAt: archivedAt },
  };
}
const savedArchive = async (version: number, change = {}): Promise<void> => {
  await put(
    old('workspaces/fixture/archived-containers/crow/container.json'),
    JSON.stringify({
      version,
      kind: 'worktree',
      id: 'crow',
      projectId: 'fixture',
      name: 'crow',
      createdAt: archivedAt,
      archivedAt,
      retentionDays: 30,
      expiresAt: '2026-11-29T16:58:14.329Z',
      chatCount: 0,
      archivedChatCount: 0,
      executionCount: 0,
      workspaceType: 'multi-repo',
      originalWorktree: {
        id: 'crow',
        createdAt: archivedAt,
        branchName: 'crow',
      },
      ...(version === 2
        ? {
            restoreScope: 'workspace-root-only',
            gitState: { version: 1, diffFormatVersion: 1, repositories: [] },
            gitChanges: { status: 'unavailable', capturedAt: archivedAt },
            pullRequestMetadata: { capturedAt: archivedAt, repositories: [] },
          }
        : {
            recovery: {
              kind: 'files-only',
              source: 'partial',
              digest: 'a'.repeat(64),
              payloadId: '00000000-0000-4000-8000-000000000004',
            },
          }),
      ...change,
    }),
  );
};
function installed(options: Settlement = {}, checkouts: string[] = []): void {
  worker = newWorker({
    recoverW5: settleW5(options),
    diagnose: (root) =>
      diagnoseInternalRootW5(
        root,
        options.abandonArchives,
        options.abandonCommits,
      ),
  });
  repairs = realRepairs({
    abandonArchives: options.abandonArchives,
    abandonCheckouts: checkouts,
  });
}

describe('worktree archives that were under way', () => {
  const cleanupSteps = [
    archiveStep('live-state-teardown'),
    archiveStep('retained-payload-capture'),
    archiveStep('git-capture'),
    archiveStep('provider-capture'),
    archiveStep('checkout-quarantine'),
    archiveStep('retained-manifest-commit'),
    archiveStep('git-worktree-removal'),
    archiveStep('quarantine-directory-removal'),
    archiveStep('pipeline-cleanup'),
    archiveStep('git-capture-completion'),
    archiveStep('canonical-row-removal', 'pending'),
  ];
  const outcome = { success: true, warnings: ['Saved archive warning'] };
  const request = {
    operation: 'worktree-archive' as const,
    workspaceId: 'fixture',
    worktreeId: 'crow',
    createdAt: archivedAt,
  };
  const recordIn = async (path: string): Promise<DestructiveRecoveryRecord> =>
    readDestructiveJournal(moved(relative(identity.source, path)));

  it.each<[string, Partial<DestructiveRecoveryRecord>, number?]>([
    ['stopped before saving anything', {}],
    [
      'stopped after saving the Git state',
      {
        steps: cleanupSteps.slice(0, 4).concat(archiveStep('teardown-script')),
      },
    ],
    [
      'stopped while cleaning up a version 2 archive',
      { steps: cleanupSteps },
      2,
    ],
    [
      'stopped while cleaning up a version 3 archive',
      { steps: cleanupSteps },
      3,
    ],
    ['finished', { state: 'completed', outcome }],
    [
      'finished, cleanup owed',
      { state: 'completed', outcome, cleanupRequired: true },
    ],
  ])('carries an archive that %s', async (_label, change, manifest = 0) => {
    await seed();
    const { path, bytes, record } = await lifecycleRecord(change);
    if (manifest) await savedArchive(manifest);
    installed();
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await blockers()).toBe('');
    await run();
    expect(await text(path)).toBe(bytes);
    const copied = await recordIn(path);
    expect(copied.state).toBe(record.state);
    expect(copied.steps).toEqual(record.steps);
    expect(copied.ownedPaths.map((owned) => owned.path)).toEqual([
      moved('workspaces/fixture/worktree-data/crow'),
      moved('workspaces/fixture/worktrees/crow'),
    ]);
    process.env.CANOPY_DATA_DIR = identity.destination;
    expect(await areOwnedPathsUnreplaced(copied)).toBe(true);
    expect(await hasUnresolvedDestructiveRecovery('fixture', 'crow')).toBe(
      record.state !== 'completed' || record.cleanupRequired === true,
    );
    const effects = jest.fn();
    const again = withDestructiveLifecycle(
      { ...request, replay: (saved) => saved },
      effects,
    );
    if (record.state === 'completed')
      await expect(again).resolves.toEqual(outcome);
    else if (change.steps)
      await expect(again).rejects.toMatchObject({
        reason: 'recovery-required',
      });
    else await again;
    expect(effects).toHaveBeenCalledTimes(
      record.state === 'completed' || change.steps ? 0 : 1,
    );
    if (!manifest) return;
    expect(await canFinishArchiveCleanup(copied, archivedAt)).toBe(true);
    const metadata = moved('workspaces/fixture/worktree-data/crow');
    await withDestructiveLifecycle(
      { ...request, allowMissingRow: true, resumeArchiveCleanup: true },
      async () => {
        await destructiveStep('sidecar:worktree metadata', () =>
          rm(metadata, { recursive: true }),
        );
        await destructiveStep('canonical-row-removal', () => Promise.resolve());
      },
    );
    expect((await recordIn(path)).state).toBe('completed');
    expect(await exists(metadata)).toBe(false);
    expect(await text(old('workspaces/fixture/worktree-data/crow/chat'))).toBe(
      'chat payload',
    );
    expect(await text(path)).toBe(bytes);
  });

  it.each([
    [
      'replaced since',
      (value: string): string => value.replace(/:\d+:/, ':1:'),
    ],
    ['never verifiable', (value: string): string => `unverifiable:${value}`],
  ])('gives no cleanup rights over a folder %s', async (_label, change) => {
    await seed();
    const { path, record } = await lifecycleRecord({ state: 'completed' });
    record.directoryIdentity = change(record.directoryIdentity ?? '');
    for (const owned of record.ownedPaths)
      if (owned.identity) owned.identity = change(owned.identity);
    await writeFile(path, JSON.stringify(record));
    installed();
    await run();
    process.env.CANOPY_DATA_DIR = identity.destination;
    expect(await areOwnedPathsUnreplaced(await recordIn(path))).toBe(false);
  });

  const pending = (phase: string): Partial<DestructiveRecoveryRecord> => ({
    steps: [archiveStep(phase, 'pending')],
  });
  it.each<[string, Partial<DestructiveRecoveryRecord>, object?]>([
    ['is still running', { state: 'active' }],
    ['is a worktree deletion', { operation: 'worktree-delete' }],
    ['is a project deletion', { operation: 'workspace-delete' }],
    ['belongs to a deletion', { parentOperation: 'workspace-delete' }],
    ['has moved the checkout', pending('checkout-quarantine')],
    ['is removing the Git worktree', pending('git-worktree-removal')],
    ['is running a teardown script', pending('teardown-script')],
    ['does not say which worktree it was', { createdAt: undefined }],
    ['saved another worktree', { steps: cleanupSteps }, { id: 'other' }],
    ['saved an unknown format', { steps: cleanupSteps }, { version: 99 }],
    [
      'saved the archive but is still removing Git data',
      { steps: [archiveStep('git-worktree-removal', 'pending')] },
      {},
    ],
  ])(
    'refuses to move while an archive %s',
    async (_label, change, manifest = undefined) => {
      await seed();
      const { path, bytes } = await lifecycleRecord(change);
      if (manifest) await savedArchive(3, manifest);
      installed();
      expect(await blockers()).toContain('workspace=fixture worktree=crow');
      await expect(run()).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      expect(await text(path)).toBe(bytes);
      expect(await exists(identity.destination)).toBe(false);
    },
  );

  it('gives up only on the unfinished archive that was named', async () => {
    await seed();
    const { path, record } = await lifecycleRecord();
    const freeze = (): Promise<unknown> =>
      freezeInternalRootJournals(identity.source, ['fixture/crow']);
    for (const change of [
      { state: 'completed' },
      { operation: 'worktree-delete' },
      { operation: 'workspace-delete' },
    ]) {
      await writeFile(path, JSON.stringify({ ...record, ...change }));
      await expect(freeze()).rejects.toThrow(
        'does not match an unfinished worktree archive',
      );
    }
    const running = { ...record, state: 'active' };
    await writeFile(path, JSON.stringify(running));
    await expect(freeze()).resolves.toHaveLength(1);
    const name = createHash('sha256')
      .update(JSON.stringify(['fixture', 'other']))
      .digest('hex');
    await put(
      join(dirname(path), `${name}.json`),
      JSON.stringify({ ...running, worktreeId: 'other' }),
    );
    await expect(freeze()).rejects.toThrow(
      'Unsettled lifecycle journal evidence',
    );
  });

  it.each([
    ['still running', false],
    ['set aside', true],
  ])(
    'leaves out an archive the person gave up on (%s), keeping every byte of it',
    async (_label, quarantined) => {
      const { external } = await seedProject();
      const workspace = old('workspaces/fixture');
      const checkout = join(workspace, 'worktrees/crow');
      const quarantine = join(workspace, 'worktrees/.crow.archive-quarantine');
      await git(external, 'worktree', 'add', '-b', 'crow', checkout);
      await dirty(checkout);
      const snapshotRef = 'refs/app/archived-containers/fixture/crow/external';
      await git(external, 'update-ref', snapshotRef, 'HEAD');
      const commit = (await git(external, 'rev-parse', snapshotRef)).trim();
      const listPath = join(workspace, 'worktrees.json');
      const row = JSON.stringify({
        id: 'crow',
        branchName: 'crow',
        createdAt: archivedAt,
        path: checkout,
      });
      await writeFile(
        listPath,
        (await text(listPath)).replace(/\]}$/, `,${row}]}`),
      );
      const { path } = await lifecycleRecord(
        quarantined ? pending('git-worktree-removal') : { state: 'active' },
      );
      if (quarantined) await rename(checkout, quarantine);
      const omitted = [
        'archived-containers/crow/payload',
        'worktree-data/crow/chat',
        'attachments/crow/file',
        'chat-storage-v2/crow/transcript',
        'chats/crow.json',
        'chat-journals/crow.jsonl',
        'plans/crow.json.bak',
        join(
          relative(workspace, quarantined ? quarantine : checkout),
          'tracked',
        ),
      ];
      for (const file of omitted)
        if (!(await exists(join(workspace, file))))
          await put(join(workspace, file), 'abandoned');
      await put(join(workspace, 'chats/crow-two.json'), 'another chat');
      const before = await snapshot(identity.source);

      installed();
      expect(await blockers()).toContain('--abandon-archive fixture/crow');
      await expect(run()).rejects.toThrow('--abandon-archive fixture/crow');
      installed({ abandonArchives: ['fixture/typo'] });
      await expect(run()).rejects.toThrow('does not match');
      installed({ abandonArchives: ['fixture/crow'] });
      expect(await blockers()).toBe('');
      worker = crashAfter(worker, 'saveJournal source-settled');
      await expect(run()).rejects.toThrow('power cut');
      installed();
      await run();

      expect(await snapshot(identity.source)).toMatchObject(before);
      for (const file of omitted)
        expect([file, await exists(moved('workspaces/fixture', file))]).toEqual(
          [file, false],
        );
      expect(await exists(moved(relative(identity.source, path)))).toBe(false);
      expect(await text(moved('workspaces/fixture/chats/crow-two.json'))).toBe(
        'another chat',
      );
      const copiedList = await text(moved('workspaces/fixture/worktrees.json'));
      expect(copiedList).toContain('feature');
      expect(copiedList).not.toContain('crow');
      expect(await status(moved('workspaces/fixture/worktrees/feature'))).toBe(
        dirtyStatus,
      );
      expect(await git(external, 'worktree', 'list')).toContain(checkout);
      const report = await reportInternalRootCleanup(
        identity,
        true,
        host,
        undefined,
        ['fixture/crow'],
      );
      const listed = report.entries.filter(
        ({ category }) => category === 'abandoned-archive',
      );
      expect(new Set(listed.map(({ disposition }) => disposition))).toEqual(
        new Set(['review before deleting']),
      );
      for (const item of ['chat-storage-v2/crow', 'chats/crow.json'])
        expect(listed.map((entry) => entry.path)).toContain(
          join(workspace, item),
        );
      process.env.CANOPY_DATA_DIR = identity.destination;
      await reconcileArchivedGitRefsForWorkspace('fixture');
      const kept = `refs/canopy-migration-abandoned/archived-containers/fixture/crow/external/${commit}`;
      expect((await git(external, 'rev-parse', kept)).trim()).toBe(commit);
      expect((await git(external, 'rev-parse', snapshotRef)).trim()).toBe(
        commit,
      );
      expect(startup).not.toThrow();
    },
  );
});

describe('repositories inside the data folder', () => {
  it.each(['a broken link', 'an empty Git folder'])(
    'names a checkout with %s and leaves it out only when told to',
    async (kind) => {
      await seed({ 'repos/broken checkout/keep': 'unique work' });
      const checkout = old('repos/broken checkout');
      if (kind === 'a broken link')
        await put(join(checkout, '.git'), 'gitdir: /missing/repository\n');
      else await mkdir(join(checkout, '.git'));
      installed();
      const before = await snapshot(home);
      await expect(run()).rejects.toThrow(JSON.stringify(checkout));
      expect(await blockers()).toContain('--abandon-checkout');
      expect(await exists(identity.destination)).toBe(false);
      installed({}, [checkout]);
      process.env.GIT_DIR = join(await repository(join(home, 'other')), '.git');
      try {
        await run();
      } finally {
        delete process.env.GIT_DIR;
      }
      expect(await snapshot(home)).toMatchObject(before);
      expect(await exists(moved('repos/broken checkout'))).toBe(false);
      const report = await reportInternalRootCleanup(
        identity,
        true,
        host,
        undefined,
        [],
        [checkout],
      );
      expect(report.entries).toContainEqual(
        expect.objectContaining({
          path: checkout,
          disposition: 'review before deleting',
          copy: 'old-root',
        }),
      );
    },
  );

  it.each(['moved away', 'repaired', 'moved behind a link'])(
    'still lists leftovers once a checkout that was left out is %s',
    async (change) => {
      const external = await repository(join(home, 'external'));
      const displaced = join(home, 'displaced');
      const checkout = old('repos/abandoned');
      await seed();
      await git(external, 'worktree', 'add', '--detach', checkout);
      await rename(external, displaced);
      installed({}, [checkout]);
      await run();
      if (change === 'moved away') await rename(checkout, join(home, 'aside'));
      else if (change === 'repaired') {
        await rename(displaced, external);
        await git(external, 'worktree', 'repair', checkout);
      } else {
        await rename(old('repos'), join(home, 'repos'));
        await symlink(
          join(home, 'repos'),
          old('repos'),
          windows ? 'junction' : 'dir',
        );
      }
      await expect(run({ apply: false })).resolves.toMatchObject({
        kind: 'inventory',
      });
      const report = await reportInternalRootCleanup(
        identity,
        true,
        host,
        undefined,
        [],
        [checkout],
      );
      expect(report.entries.filter(({ path }) => path === checkout)).toEqual(
        change === 'repaired'
          ? [expect.objectContaining({ disposition: 'review before deleting' })]
          : [],
      );
      expect(report.warnings).toEqual(
        change === 'moved behind a link'
          ? [
              `Could not fully inspect ${JSON.stringify(checkout)}; do not infer that unlisted data is disposable.`,
            ]
          : [],
      );
    },
  );

  const repo = 'repos/candidate';
  it.each<[string, () => Promise<string>, string?]>([
    ['a working checkout', (): Promise<string> => repository(old(repo))],
    [
      'a working checkout hidden by GIT_DIR',
      async (): Promise<string> => {
        const path = await repository(old(repo));
        process.env.GIT_DIR = join(home, 'missing');
        return path;
      },
    ],
    [
      'a checkout Git cannot judge',
      async (): Promise<string> => {
        await repository(old(repo));
        await writeFile(old(repo, '.git/config'), '[invalid config\n');
        return old(repo);
      },
      'bad config',
    ],
    [
      'a folder outside the data folder',
      async (): Promise<string> =>
        dirname(await put(join(home, 'outside/.git'), 'gitdir: /missing\n')),
    ],
    [
      'a missing folder',
      (): Promise<string> => Promise.resolve(old('missing')),
    ],
    [
      'a folder without Git data',
      async (): Promise<string> =>
        dirname(await put(old(repo, 'file'), 'keep')),
    ],
    [
      'the whole data folder',
      (): Promise<string> => Promise.resolve(identity.source),
    ],
    [
      'a link to a broken checkout',
      async (): Promise<string> => {
        await put(old(repo, '.git'), 'gitdir: /missing\n');
        await symlink(old(repo), old('alias'), windows ? 'junction' : 'dir');
        return old('alias');
      },
    ],
  ])(
    'never leaves out %s',
    async (_label, arrange, message = '--abandon-checkout') => {
      await seed();
      try {
        installed({}, [await arrange()]);
        const before = await snapshot(identity.source);
        await expect(run()).rejects.toThrow(message);
        expect(await snapshot(identity.source)).toEqual(before);
        expect(await exists(identity.destination)).toBe(false);
      } finally {
        delete process.env.GIT_DIR;
      }
    },
  );

  it('names a project whose repository cannot be found', async () => {
    await seed({
      'workspaces/index.json': workspaceIndex(),
      'workspaces/fixture/worktrees.json': '{"version":1,"worktrees":[]}',
      'workspaces/fixture/workspace.json': JSON.stringify({
        version: 1,
        id: 'fixture',
        repoPath: old('repos/missing'),
      }),
    });
    installed();
    const expected = `workspace="fixture" field=repoPath path=${JSON.stringify(join('repos', 'missing'))}`;
    expect(await blockers()).toContain(expected);
    await expect(run()).rejects.toThrow('field=repoPath');
  });

  (windows ? it.skip : it).each([
    (): string => relative(moved('advisor'), old('preferences.json')),
    (): string => `${identity.source}/advisor/../preferences.json`,
  ])(
    'refuses a link that would point somewhere else after the move (%#)',
    async (linkTarget) => {
      await seed({ 'advisor/keep': 'folder' });
      const target = linkTarget();
      const path = old('advisor/link');
      await symlink(target, path);
      installed();
      const detail = `link "advisor/link" -> ${JSON.stringify(target)}`;
      expect(await blockers()).toContain(detail);
      await expect(run()).rejects.toThrow(detail);
      expect(await readlink(path)).toBe(target);
    },
  );

  it('keeps Git records of a worktree deleted by hand', async () => {
    await seed();
    const managed = await repository(old('repos/managed'));
    const deleted = join(home, 'deleted');
    await git(managed, 'worktree', 'add', '-b', 'deleted', deleted);
    await rm(deleted, { recursive: true });
    const list = await git(managed, 'worktree', 'list', '--porcelain');
    installed();
    const warnings = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await blockers()).toBe('');
    expect(warnings.mock.calls.join('\n')).toContain(
      'skipping absent prunable Git worktree',
    );
    await run();
    expect(await git(managed, 'worktree', 'list', '--porcelain')).toBe(list);
  });
});

describe('saves the app had not finished', () => {
  const emptyList = '{"version":1,"worktrees":[]}';
  const manifest = '{"version":1,"id":"fixture","name":"old"}';
  const listFile = 'workspaces/fixture/worktrees.json';
  const manifestFile = 'workspaces/fixture/workspace.json';
  const logPath = (): string => old('w5/commit-log.sqlite');
  async function withLog<T>(use: (log: W5CommitLog) => T): Promise<T> {
    await mkdir(old('w5'), { recursive: true, mode: 0o700 });
    const log = W5CommitLog.open(logPath());
    try {
      return use(log);
    } finally {
      log.close();
    }
  }
  const receipt = {
    caller: 'fixture',
    operation: 'core.worktree.update',
    idempotencyKey: 'saved-once',
    fingerprint: 'request',
  };
  async function seedSaved(): Promise<void> {
    await seed({
      'workspaces/index.json': workspaceIndex(),
      [listFile]: emptyList,
      [manifestFile]: manifest,
    });
    await withLog((log) => {
      const saved = log.commit({
        operation: receipt.operation,
        receipt,
        advance: [{ kind: 'worktrees', workspaceId: 'fixture' }],
        files: [
          [listFile, emptyList],
          [manifestFile, manifest],
        ].map(([path = '', contents = '']) => ({
          path: old(path),
          contents,
          previousFingerprint: null,
        })),
        outcome: { saved: true },
      });
      log.markApplied(saved.commitId);
    });
  }
  const recorded = (path: string, contents: string): Promise<void> =>
    withLog((log) => {
      const { commitId } = log.commit({
        operation: 'core.workspace.update',
        advance: [],
        files: [{ path: old(path), contents, previousFingerprint: null }],
        outcome: {},
      });
      log.markApplied(commitId);
    });
  const uncertain = (): Promise<unknown> =>
    withLog((log) =>
      log.reserve({
        reservationId: 'uncertain',
        operation: 'core.worktree.create',
        diagnostics: null,
      }),
    );
  const failedSave = (
    operation: string,
    contents?: string,
    keyed = false,
  ): Promise<number> =>
    withLog((log) => {
      const { commitId } = log.commit({
        operation,
        advance: [],
        ...(keyed
          ? { receipt: { ...receipt, operation, idempotencyKey: operation } }
          : {}),
        files:
          contents === undefined
            ? []
            : [
                {
                  path: old(listFile),
                  contents,
                  previousFingerprint: fingerprintW5File(emptyList),
                },
              ],
        outcome: {},
      });
      log.markCommitRecoveryRequired(commitId, { error: 'ENOSPC: disk full' });
      return commitId;
    });

  function changeLog(...statements: string[]): void {
    const db = new DatabaseSync(logPath());
    try {
      for (const statement of statements) db.exec(statement);
    } finally {
      db.close();
    }
  }
  const setVersion = (version: number): string =>
    `UPDATE w5_meta SET value = '${version}' WHERE key = 'schema_version'`;
  const downgrades: Record<number, string[]> = {
    4: [],
    3: [
      'DROP INDEX w5_workspace_identity',
      'ALTER TABLE w5_reservations DROP COLUMN workspace_identity',
      'DROP TABLE w5_legacy_workspace_claims',
    ],
    2: [
      ...['insert', 'delete', 'update'].map(
        (event) => `DROP TRIGGER w5_file_chains_${event}`,
      ),
      ...['insert', 'delete'].map(
        (event) => `DROP TRIGGER w5_commit_totals_${event}`,
      ),
      'DROP TABLE w5_file_chains',
      'DROP TABLE w5_commit_totals',
    ],
    1: [
      `UPDATE w5_commit_files SET contents = '${emptyList}' WHERE path LIKE '%worktrees.json'`,
      `UPDATE w5_commit_files SET contents = '${manifest}' WHERE path LIKE '%workspace.json'`,
      'DROP INDEX w5_commits_to_compact',
      'ALTER TABLE w5_commits DROP COLUMN completed_at',
      'ALTER TABLE w5_commits DROP COLUMN outcome_expired',
      'ALTER TABLE w5_commit_files DROP COLUMN new_fingerprint',
    ],
  };
  function downgrade(version: number): void {
    for (const step of [3, 2, 1].filter((older) => older >= version))
      changeLog(...(downgrades[step] ?? []));
    changeLog(setVersion(version));
  }
  it.each([1, 2, 3, 4])('moves a version %i log', async (version) => {
    await seedSaved();
    downgrade(version);
    const before = await readFile(logPath());
    installed();
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(await blockers()).toBe('');
    expect(await readFile(logPath())).toEqual(before);
    await run();
    const log = W5CommitLog.open(moved('w5/commit-log.sqlite'));
    try {
      expect(log.lookupReceipt(receipt, receipt.fingerprint)).toMatchObject({
        status: 'replay',
        outcome: { saved: true },
      });
    } finally {
      log.close();
    }
  });

  it('keeps edits made to project files outside the app', async () => {
    await seedSaved();
    const edited = '{ "version": 1, "id": "fixture", "name": "By hand" }\n';
    const list =
      '{ "version": 1, "worktrees": [{"id":"by-hand","branchName":"by-hand","createdAt":"today"}] }\n';
    await writeFile(old(manifestFile), edited);
    await writeFile(old(listFile), list);
    const { ino } = await lstat(old(listFile));
    installed();
    expect(await blockers()).toBe('');
    worker = crashAfter(worker, 'saveJournal prepared');
    await expect(run()).rejects.toThrow('power cut');
    await run();
    expect(await text(old(manifestFile))).toBe(edited);
    expect(await text(old(listFile))).toBe(list);
    expect((await lstat(old(listFile))).ino).toBe(ino);
    expect(await text(moved(manifestFile))).toBe(edited);
    expect(JSON.parse(await text(moved(listFile)))).toEqual({
      version: 2,
      worktrees: [
        {
          uuid: deriveWorktreeUuid('fixture', 'by-hand', 'today'),
          displayName: 'by-hand',
          storageKey: 'by-hand',
          branchName: 'by-hand',
          createdAt: 'today',
        },
      ],
    });
    expect(
      (await diagnoseW5State(identity.source, 'w5-owned')).files.map(
        ({ reason }) => reason,
      ),
    ).not.toContain('log-mismatch');
  });

  const lifecycleFolder = 'w5/destructive-lifecycles';
  const edit = async (path: string, contents: string): Promise<void> => {
    await put(old(path), contents);
  };
  const alias = async (path: string): Promise<void> => {
    await rename(old(path), join(home, 'elsewhere'));
    await symlink(join(home, 'elsewhere'), old(path));
  };
  it.each<[string, string, () => Promise<unknown>]>([
    [
      'a create that may have half happened',
      'W5 reservation uncertain: core.worktree.create state=reserved',
      uncertain,
    ],
    [
      'a create that may have half happened in a version 2 log',
      'W5 reservation uncertain: core.worktree.create state=reserved',
      (): Promise<unknown> => uncertain().then(() => downgrade(2)),
    ],
    [
      'a failed save in a version 2 log',
      'ENOSPC: disk full',
      (): Promise<unknown> =>
        failedSave('w5.worktree_list.write', '{}').then(() => downgrade(2)),
    ],
    [
      'a failed save',
      'ENOSPC: disk full',
      (): Promise<number> => failedSave('w5.worktree_list.write', '{}'),
    ],
    [
      'an edited file that is not readable',
      'corrupt-file: fixture/workspace.json',
      (): Promise<void> => edit(manifestFile, 'not json'),
    ],
    [
      'a missing project file',
      'missing-file: fixture/worktrees.json',
      (): Promise<void> => rm(old(listFile)),
    ],
    [
      'an edited project list',
      'log-mismatch: index.json',
      async (): Promise<void> => {
        await recorded('workspaces/index.json', workspaceIndex());
        await edit('workspaces/index.json', workspaceIndex('By hand'));
      },
    ],
    [
      'a missing file of a removed project',
      'log-mismatch: removed/workspace.json',
      (): Promise<void> =>
        recorded('workspaces/removed/workspace.json', '{"version":1}'),
    ],
    [
      'log history that names another data folder',
      'unknown-artifact: commit-log',
      (): Promise<void> => recorded('predecessor/workspaces/index.json', '{}'),
    ],
    [
      'a project folder that is a link',
      'unknown-artifact: alias',
      (): Promise<void> =>
        symlink(
          old('workspaces/fixture'),
          old('workspaces/alias'),
          windows ? 'junction' : 'dir',
        ),
    ],
    [
      'an unknown folder beside the log',
      'unknown-artifact: w5/unexpected-directory',
      (): Promise<void> => mkdir(old('w5/unexpected-directory')),
    ],
    [
      'an unreadable archive record',
      'corrupt-file: w5/destructive-lifecycles/',
      async (): Promise<void> => {
        const { path } = await lifecycleRecord({ state: 'completed' });
        await writeFile(path, 'invalid');
      },
    ],
    [
      'an unknown archive record',
      'unknown-artifact: w5/destructive-lifecycles/unexpected.json',
      (): Promise<void> => edit(`${lifecycleFolder}/unexpected.json`, '{}'),
    ],
    [
      'a quarantined archive record',
      'quarantined-journal: w5/quarantined-lifecycles/old.json',
      (): Promise<void> => edit('w5/quarantined-lifecycles/old.json', '{}'),
    ],
    [
      'an unknown log version',
      'incompatible-schema',
      (): Promise<void> => Promise.resolve(changeLog(setVersion(99))),
    ],
    [
      'a log from before the first version',
      'incompatible-schema',
      (): Promise<void> => Promise.resolve(changeLog(setVersion(0))),
    ],
    [
      'an old log that cannot be upgraded',
      'unavailable',
      (): Promise<void> => {
        downgrade(2);
        return Promise.resolve(changeLog('DROP TABLE w5_commit_files'));
      },
    ],
    [
      'a log interrupted in the middle of a write',
      'unavailable',
      async (): Promise<void> => {
        const write = `const { DatabaseSync } = require('node:sqlite');
          const db = new DatabaseSync(process.argv[1]);
          db.exec('PRAGMA journal_mode=DELETE; PRAGMA cache_size=1; BEGIN IMMEDIATE');
          db.exec('CREATE TABLE spill(data TEXT); INSERT INTO spill VALUES (hex(zeroblob(1000000)))');
          process.exit(0);`;
        execFileSync(process.execPath, ['-e', write, logPath()]);
        const rollback = await readFile(`${logPath()}-journal`);
        expect(rollback.subarray(0, 8).toString('hex')).toBe(
          'd9d505f920a163d7',
        );
      },
    ],
    [
      'a damaged log',
      'unavailable',
      (): Promise<void> => edit('w5/commit-log.sqlite', 'not a database'),
    ],
    [
      'a log that lives elsewhere',
      'w5/commit-log.sqlite',
      (): Promise<void> => alias('w5/commit-log.sqlite'),
    ],
    [
      'log history without its log',
      'W5 history exists without its log',
      async (): Promise<void> => {
        await rm(old('w5'), { recursive: true });
        await edit('w5/commit-log.sqlite-wal', 'rollback evidence');
      },
    ],
  ])('refuses %s', async (_label, expected, arrange) => {
    if (windows && _label === 'a log that lives elsewhere') return;
    await seedSaved();
    await arrange();
    const before = await snapshot(old('w5'));
    installed();
    expect(await blockers()).toContain(expected);
    expect(await snapshot(old('w5'))).toEqual(before);
    await expect(run()).rejects.toMatchObject({ reason: 'recovery-required' });
    expect(await text(old('preferences.json'))).toBe('{"theme":"dark"}');
    expect(await exists(identity.destination)).toBe(false);
  });

  (windows ? it.skip : it)('refuses log folders that are links', async () => {
    await seedSaved();
    installed();
    for (const folder of ['w5', 'workspaces']) {
      await rename(old(folder), join(home, folder));
      await symlink(join(home, folder), old(folder));
      await expect(run()).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      await rm(old(folder));
      await rename(join(home, folder), old(folder));
    }
    const outside = await put(join(home, 'outside.sqlite'), 'not ours');
    for (const sidecar of ['-wal', '-shm', '-journal']) {
      const path = old(`w5/commit-log.sqlite${sidecar}`);
      await symlink(outside, path);
      await expect(run()).rejects.toMatchObject({
        reason: 'recovery-required',
      });
      expect(await text(outside)).toBe('not ours');
      await rm(path);
    }
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
  });

  it('drops a failed save only when named, and keeps a copy of it', async () => {
    await seedSaved();
    const lost = '{"version":1,"worktrees":[],"pending":true}';
    const operation = 'w5.worktree_list.write';
    const backup = 'workspaces/index.json.bak';
    await recorded(backup, workspaceIndex());
    await put(old(backup), workspaceIndex());
    const first = await failedSave(operation, lost);
    const second = await failedSave('core.worktree.update', undefined, true);
    const abandon = (...abandonCommits: number[]): void =>
      installed({ abandonCommits });
    abandon();
    const listed = await blockers();
    for (const part of [
      operation,
      'paths=["workspaces/fixture/worktrees.json"]',
      'reason="ENOSPC: disk full"',
      `--abandon-commit ${first}`,
      `--abandon-commit ${second}`,
    ])
      expect(listed).toContain(part);
    abandon(first);
    if (windows) {
      await expect(run()).rejects.toThrow('macOS/Linux');
      return;
    }
    expect(await blockers()).not.toContain(`--abandon-commit ${first}`);
    for (const unknown of [first + 100, 1]) {
      abandon(first, unknown);
      await expect(run()).rejects.toThrow('does not match');
    }
    const pending = async (): Promise<number[]> =>
      (await diagnoseW5State(identity.source)).commits.map(
        ({ commitId }) => commitId,
      );
    abandon(first, second);
    await writeFile(old(backup), workspaceIndex('By hand'));
    expect(await blockers()).toContain('log-mismatch: index.json.bak');
    await writeFile(old(backup), workspaceIndex());
    expect(await blockers()).toBe('');
    const { open } = fs;
    const full = jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (String(args[0]).includes('abandoned-w5-commits-'))
        jest.spyOn(file, 'sync').mockRejectedValue(new Error('disk full'));
      return file;
    });
    try {
      await expect(run()).rejects.toThrow('disk full');
    } finally {
      full.mockRestore();
    }
    expect(await pending()).toEqual([first, second]);
    const earlier = await readdir(identity.coordination);
    const interrupt = jest.spyOn(
      W5CommitLogHost.prototype,
      'abandonRecoveryRequiredCommit',
    );
    try {
      const original = interrupt.getMockImplementation();
      if (!original) throw new Error('Missing original abandon implementation');
      interrupt.mockImplementation(async function (
        this: W5CommitLogHost,
        id,
      ): Promise<void> {
        if (id === second) throw new Error('interrupted second abandon');
        await original.call(this, id);
      });
      await expect(run()).rejects.toThrow('interrupted second abandon');
    } finally {
      interrupt.mockRestore();
    }
    expect(await pending()).toEqual([second]);
    expect(await text(old(listFile))).toBe(emptyList);
    await expect(
      diagnoseInternalRootW5(identity.source, [], [first, second]),
    ).rejects.toThrow('does not match');
    const kept = (await readdir(identity.coordination)).filter(
      (name) =>
        name.startsWith('abandoned-w5-commits-') && !earlier.includes(name),
    );
    expect(kept).toHaveLength(1);
    const copy = join(identity.coordination, kept[0] ?? '');
    expect((await lstat(copy)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await text(copy))).toMatchObject({
      source: identity.source,
      commits: [
        {
          commit: { commit_id: first, operation },
          files: [{ path: old(listFile), contents: lost }],
        },
        {
          commit: { commit_id: second },
          receipts: [{ idempotency_key: 'core.worktree.update' }],
        },
      ],
    });
    abandon(second);
    await run();
    expect(await pending()).toEqual([]);
    for (const root of [identity.source, identity.destination])
      expect(JSON.parse(await text(join(root, listFile)))).toMatchObject({
        worktrees: [],
      });
    expect(await text(old(listFile))).toBe(emptyList);
    expect(JSON.parse(await text(copy))).toHaveProperty(
      'commits.1.commit.commit_id',
      second,
    );
  });

  it('names every failed save, however many there are', async () => {
    await seedSaved();
    const failed = await withLog((log) =>
      Array.from({ length: 45 }, () => {
        const { commitId } = log.commit({
          operation: 'w5.worktree_list.write',
          advance: [],
          files: [],
          outcome: {},
        });
        log.markCommitRecoveryRequired(commitId, { error: 'ENOSPC' });
        return commitId;
      }),
    );
    installed();
    const printed = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    await blockers();
    const said = printed.mock.calls.map(([line]) => String(line)).join('');
    for (const id of failed) expect(said).toContain(`--abandon-commit ${id}\n`);
  });

  it.each([
    ['before it starts', false],
    ['once it has claimed the folder', true],
  ])(
    'explains why settling saves failed %s, releasing the folder and keeping the save',
    async (_label, claimed) => {
      await seedSaved();
      await createPrivateMigrationDirectory(old('runtime'), host);
      await uncertain();
      const claims = ['w5-maintenance.json', 'startup-claim.json'].map((name) =>
        old('runtime', name),
      );
      const failure = new Error(
        `Queue deadline\r\n\u0000\u0085\u202e${'x'.repeat(2000)}`,
      );
      worker = newWorker({
        recoverW5: async (root, qualification): Promise<void> => {
          await settleInternalRootW5(
            root,
            w5Worker,
            {
              ...qualification,
              assertCold: async (): Promise<void> => {
                await qualification.assertHeld();
                if (!claimed || (await exists(claims[0] ?? ''))) throw failure;
              },
            },
            { ownedChildPath, windowsProcessPath },
          );
        },
      });
      const refusal: unknown = await run().catch((error: unknown) => error);
      if (!(refusal instanceof InternalRootMigrationRefused)) throw refusal;
      expect(refusal.reason).toBe('recovery-required');
      expect(refusal.recovery).toContain('Queue deadline');
      expect(refusal.recovery).toContain(
        'Preserve the original root and run W5 offline diagnosis there.',
      );
      expect(refusal.recovery.length).toBeLessThan(1400);
      expect(refusal.recovery).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      for (const path of [...claims, identity.destination])
        expect(await exists(path)).toBe(false);
      expect(
        await withLog((log) =>
          log.listReservations().map(({ reservationId }) => reservationId),
        ),
      ).toEqual(['uncertain']);
    },
  );

  (windows ? it.skip : it)(
    'never drops a save that may have created a worktree',
    async () => {
      await seedSaved();
      const update = await failedSave('core.worktree.update', undefined, true);
      const create = await failedSave('core.worktree.create', undefined, true);
      installed({ abandonCommits: [update, create] });
      await expect(run()).rejects.toThrow('operation-excluded');
      expect((await diagnoseW5State(identity.source)).commits).toHaveLength(2);
    },
  );

  (windows ? it.skip : it)(
    'settles saves in a folder too deep for its own socket',
    async () => {
      home = join(home, 'x'.repeat(110));
      await mkdir(home, { mode: 0o700 });
      identity = internalRootIdentity(home, canopy);
      await seedSaved();
      const endpoints = createPlatformEndpointServices(
        process.platform === 'darwin' ? 'darwin' : 'linux',
      );
      if (endpoints.semantics !== 'filesystem-socket')
        throw new Error('Expected a socket');
      const { alias: short } = endpoints.address({
        dataRoot: identity.source,
        endpointName: 'core',
      });
      installed();
      try {
        await expect(run()).resolves.toMatchObject({ kind: 'complete' });
      } finally {
        if (short) await rm(short.link, { force: true });
      }
    },
  );
});

describe('recording project files edited outside the app', () => {
  const contents =
    '{"version":1,"worktrees":[{"id":"new","branchName":"new","createdAt":"today"}]}\n';
  const file = { kind: 'worktrees', workspaceId: 'fixture' } as const;
  const present = (
    bytes: string | Buffer,
    workspaceId = 'fixture',
  ): W5CaptureResult['files'] => [
    {
      ...file,
      workspaceId,
      state: 'present',
      base64: Buffer.from(bytes).toString('base64'),
    },
  ];
  const log: W5CaptureResult['log'] = {
    logId: '00000000-0000-4000-8000-000000000001',
    commitId: 1,
    retainedCommits: 1,
    unresolvedCommits: 0,
    schemaVersion: 8,
    revisions: { 'worktrees:fixture': 2, 'worktree:fixture/removed': 3 },
    files: [],
    chains: [],
    resourceRevisionEligibility: 'unproven',
  };
  const commit = jest.fn<Promise<W5CommitOutcome>, [unknown]>(() =>
    Promise.resolve({ status: 'applied', commitId: 2, revisions: {} }),
  );
  const pass = (): Promise<void> => Promise.resolve();
  const record = (
    change: Partial<W5CaptureResult> = {},
    held: () => Promise<void> = pass,
    flush: () => Promise<void> = pass,
  ): Promise<unknown> =>
    adoptInternalRootW5Metadata(
      {
        root: '/data/workspaces',
        capture: () =>
          Promise.resolve({
            files: present(contents),
            discovery: 'not-requested',
            log,
            ...change,
          }),
        commit,
      },
      {
        files: [{ path: 'fixture/worktrees.json', reason: 'log-mismatch' }],
        commits: [],
        reservations: [],
        logIssue: null,
        destructiveJournalArtifactCount: 0,
      },
      held,
      flush,
    );
  beforeEach(() => commit.mockClear());

  it('makes every worktree it adds or removes look changed', async () => {
    await record();
    const advance: unknown = expect.arrayContaining([
      { kind: 'worktrees', workspaceId: 'fixture' },
      { kind: 'worktree', workspaceId: 'fixture', worktreeId: 'removed' },
      { kind: 'worktree', workspaceId: 'fixture', worktreeId: 'new' },
    ]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(
      expect.objectContaining({
        advance,
        files: [
          {
            path: '/data/workspaces/fixture/worktrees.json',
            contents,
            previousFingerprint: fingerprintW5File(contents),
          },
        ],
      }),
    );
  });

  const fail = (): Promise<void> => Promise.reject(new Error('lost'));
  it.each<[string, () => Promise<unknown>]>([
    [
      'is gone',
      (): Promise<unknown> => record({ files: [{ ...file, state: 'absent' }] }),
    ],
    [
      'cannot be read safely',
      (): Promise<unknown> =>
        record({
          files: [{ ...file, state: 'unreadable', reason: 'unsafe-path' }],
        }),
    ],
    [
      'belongs to another project',
      (): Promise<unknown> => record({ files: present(contents, 'other') }),
    ],
    [
      'is not JSON',
      (): Promise<unknown> => record({ files: present('not json') }),
    ],
    [
      'is not text',
      (): Promise<unknown> => record({ files: present(Buffer.from([0xff])) }),
    ],
    [
      'has another save waiting',
      (): Promise<unknown> => record({ log: { ...log, unresolvedCommits: 1 } }),
    ],
    [
      'cannot be flushed to disk',
      (): Promise<unknown> => record({}, pass, fail),
    ],
    ['may be in use from the start', (): Promise<unknown> => record({}, fail)],
    [
      'may be in use once it was read',
      (): Promise<unknown> =>
        record(
          {},
          jest.fn(pass).mockResolvedValueOnce().mockImplementation(fail),
        ),
    ],
  ])('records nothing when the file %s', async (_label, attempt) => {
    await expect(attempt()).rejects.toThrow();
    expect(commit).not.toHaveBeenCalled();
  });
});

describe('file tabs that were open', () => {
  const at = '2026-11-12T00:00:00.000Z';
  const message: PersistedChatMessage = {
    id: 'message',
    role: 'user',
    timestamp: 1,
    blocks: [{ type: 'text', text: 'keep this transcript' }],
  };
  const fileTab = (id: string, filePath: string): PersistedChatTab => ({
    id,
    title: id,
    kind: 'file',
    createdAt: at,
    filePath,
    fileDiffContext: { path: 'notes.txt', source: 'uncommitted' },
    messages: [message],
  });
  const tabsUnder = (root: string): PersistedChatTab[] => [
    fileTab('inside', join(root, 'notes.txt')),
    fileTab('outside', join(home, 'external.txt')),
    fileTab('similar', `${identity.source}-other/notes.txt`),
  ];
  const archiveUnder = (root: string): object => ({
    tab: fileTab('archived', join(root, 'notes.txt')),
    archivedAt: at,
    turnCount: 7,
    unread: true,
  });
  const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
  const live = (root: string): string =>
    line({ version: 1, activeTabId: 'inside', tabs: tabsUnder(root) });
  const archived = (root: string): string =>
    line({ version: 1, archived: [archiveUnder(root)] });
  const history = (root: string): string =>
    line({
      version: 1,
      projectId: 'fixture',
      chatId: 'inside',
      archivedAt: at,
      tab: tabsUnder(root)[0],
    });
  const changes = (root: string): string =>
    [
      [{ type: 'tab.created', tab: tabsUnder(root)[0] }],
      [
        {
          type: 'tab.metadata_patched',
          tabId: 'inside',
          patch: { filePath: join(root, 'notes.txt') },
        },
      ],
      [
        { type: 'tab.removed', tabId: 'inside' },
        { type: 'archive.upserted', entry: archiveUnder(root) },
      ],
    ]
      .map((mutations, index) =>
        line({
          v: 1,
          revision: index + 1,
          mutationId: `change-${index}`,
          occurredAt: at,
          source: 'migration',
          mutations,
        }),
      )
      .join('');
  const legacyFiles = (): [string, (root: string) => string][] =>
    [
      'workspaces/fixture',
      'app-workspaces/app-advisor',
      'workspaces/fixture/chat-import-one',
      'workspaces/fixture/split-recovery/one',
    ]
      .flatMap((root): [string, (root: string) => string][] => [
        [`${root}/chats/home.json`, live],
        [`${root}/chat-archives/home.json`, archived],
        [`${root}/chat-journals/home.jsonl`, changes],
      ])
      .concat([
        ['workspaces/fixture/archived-containers/one/chats.json', live],
        [
          'workspaces/fixture/archived-containers/one/chat-archives.json',
          archived,
        ],
        [
          'workspaces/fixture/archived-containers/one/chat-journal.jsonl',
          changes,
        ],
        ['workspaces/fixture/chat-history/one/conversation.json', history],
        [
          'workspaces/fixture/chat-import-one/chat-history/one/conversation.json',
          history,
        ],
        ['standalone-chat/default/chat-tabs.json', live],
        ['standalone-chat/default/history/one/conversation.json', history],
        ['standalone-chat/projects/fixture/chat-tabs.json', live],
        [
          'standalone-chat/projects/fixture/history/one/conversation.json',
          history,
        ],
        ['plan-explore-chats/plan.json', live],
        ['code-review-chats/review.json', live],
      ])
      .flatMap(([path, contents]) => [
        [path, contents],
        [`${path}.bak`, contents],
      ]);

  async function* stream<T>(...items: T[]): AsyncGenerator<T> {
    for (const item of items) yield await Promise.resolve(item);
  }
  const savedChat = ({
    messages,
    ...metadata
  }: PersistedChatTab): ChatMigrationEntry => ({
    metadata,
    messages: stream(...messages),
  });
  const asDaemon = { writerPrincipal: 'daemon' } as const;
  const chatFormat = { enableFormat4: true, deltaJournal: {}, ...asDaemon };
  async function saveTabs(workspace: string, format: number): Promise<void> {
    const store = new ChatStorageV2(old(workspace), 'home');
    const saved = (): ReturnType<Parameters<ChatStorageV2['migrate']>[0]> =>
      Promise.resolve({
        revision: 0,
        index: { activeTabId: 'inside', runtimeByChatId: {} },
        recovery: {
          receipts: [],
          mutationIds: [],
          removedTabIds: [],
          removedArchiveEntryIds: [],
          removedMessageIds: [],
        },
        chats: stream<ChatMigrationEntry>(
          ...tabsUnder(identity.source).map(savedChat),
          {
            ...savedChat(fileTab('archived', old('notes.txt'))),
            archive: { archivedAt: at, turnCount: 7, unread: true },
          },
        ),
      });
    await store.migrate(saved, undefined, asDaemon);
    const backend = new ChatStateV2Backend(store, chatFormat);
    if (format >= 3) await backend.promoteToDeltaJournal();
    if (format === 4) await backend.promoteToFormat4();
    backend.releaseJournal();
    await backend.disposeArtifactMaintenance();
  }
  async function readTabs(workspace: string): Promise<unknown> {
    const backend = new ChatStateV2Backend(
      new ChatStorageV2(workspace, 'home'),
      chatFormat,
    );
    try {
      const { tabsFile, archivesFile } = await backend.state({
        chatIds: ['inside', 'archived'],
        fullTranscript: true,
      });
      return { tabs: tabsFile.tabs, archived: archivesFile.archived };
    } finally {
      backend.releaseJournal();
      await backend.disposeArtifactMaintenance();
    }
  }
  const storedTabs = (root: string): unknown => ({
    tabs: [
      { filePath: join(root, 'notes.txt'), messages: [message] },
      { filePath: join(home, 'external.txt') },
      { filePath: `${identity.source}-other/notes.txt` },
    ],
    archived: [archiveUnder(root)],
  });
  const repairTabs = (): ReturnType<
    typeof repairCompletedInternalRootFileTabs
  > => repairCompletedInternalRootFileTabs({ identity, worker, host });

  it.each([
    ['during the move', true],
    ['by the repair command after an older move', false],
  ])('point at the new folder, %s', async (_label, during) => {
    await seed({
      'notes.txt': 'notes',
      'workspaces/fixture/archived-containers/.DS_Store': 'stray',
      'standalone-chat/projects/.DS_Store': 'stray',
      'workspaces/fixture/chats/untouched.json': JSON.stringify(
        { version: 1, tabs: [], activeTabId: null },
        null,
        2,
      ),
    });
    const stores = [
      ['workspaces/fixture', 2],
      ['app-workspaces/app-advisor', 3],
      ['workspaces/fixture/chat-history/one', 4],
      ['workspaces/fixture/split-recovery/one', 4],
      ['workspaces/fixture/chat-import-one', 4],
      ['standalone-chat/default/history/one', 4],
      ['standalone-chat/projects/fixture', 4],
    ] as const;
    for (const [workspace, format] of stores) await saveTabs(workspace, format);
    const files = legacyFiles();
    for (const [path, contents] of files)
      await put(old(path), contents(identity.source));
    const before = await snapshot(identity.source);
    if (during) repairs = withInternalRootFileTabRepairs(repairs, host);
    await run();
    if (!during)
      expect(await repairTabs()).toEqual({
        canonicalTabs: stores.length * 2,
        legacyFiles: files.length,
      });
    for (const [path, contents] of files)
      expect([path, await text(moved(path))]).toEqual([
        path,
        contents(identity.destination),
      ]);
    for (const [workspace] of stores)
      expect(await readTabs(moved(workspace))).toMatchObject(
        Object(storedTabs(identity.destination)),
      );
    const repaired = await snapshot(identity.destination);
    expect(await repairTabs()).toEqual({ canonicalTabs: 0, legacyFiles: 0 });
    expect(await snapshot(identity.destination)).toEqual(repaired);
    expect(await snapshot(identity.source)).toEqual(before);
  });

  it.each(['live-index.json', 'archive-index.json', 'recovery-index.json'])(
    'finish being repaired after a stop while saving %s',
    async (index) => {
      await seed();
      await saveTabs('', 2);
      await run();
      const { rename: move } = fs;
      const fault = jest
        .spyOn(fs, 'rename')
        .mockImplementation((from, to) =>
          String(to).endsWith(index)
            ? Promise.reject(new Error('power cut'))
            : move(from, to),
        );
      await expect(repairTabs()).rejects.toThrow('power cut');
      fault.mockRestore();
      await repairTabs();
      expect(await readTabs(identity.destination)).toMatchObject(
        Object(storedTabs(identity.destination)),
      );
      const damaged = await put(
        moved('chat-storage-v2/home/metadata-journal.jsonl'),
        '{"v":2}',
      );
      await expect(repairTabs()).rejects.toThrow('Invalid v2 metadata journal');
      expect(await text(damaged)).toBe('{"v":2}');
    },
  );

  it('are repaired only in a finished move and only where they are readable', async () => {
    await seed({ 'chats/home.json': '{"version":9,"tabs":[]}' });
    await expect(repairTabs()).rejects.toThrow(
      'requires a completed migration',
    );
    worker = crashAfter(worker, 'publish');
    await expect(run()).rejects.toThrow('power cut');
    await expect(repairTabs()).rejects.toThrow(
      'requires a completed migration',
    );
    await run();
    await expect(
      rewriteInternalRootFileTabs(identity, identity.source, host),
    ).rejects.toThrow('Unsafe or unreadable');
    const unknown = await snapshot(home);
    await expect(repairTabs()).rejects.toThrow('Unsafe or unreadable');
    expect(await snapshot(home)).toEqual(unknown);
    if (windows) return;
    const outside = await put(join(home, 'chats.json'), live(identity.source));
    await rm(moved('chats/home.json'));
    await symlink(outside, moved('chats/home.json'));
    await expect(repairTabs()).rejects.toThrow('Unsafe or unreadable');
    expect(await text(outside)).toBe(live(identity.source));
  });
});

describe('saved pipeline runs', () => {
  const executions = 'pipeline-executions';
  const script = `
name: Retained run
on: dispatch
jobs:
  work:
    steps:
      - id: gather
        run: echo done
      - id: next
        run: pwd
`;
  const packageManifest: PipelinePackageManifestV1 = {
    version: 1,
    pipelineContentHash: createHash('sha256').update(script).digest('hex'),
    resources: [],
    bindings: [],
    environmentRequirements: [],
    totalFiles: 0,
    totalBytes: 0,
  };
  const digest = computePipelinePackageDigestSync(packageManifest);
  function savedRun(
    root: string,
    version: number,
    foreignLog?: string,
  ): object {
    const prose = `See ${old('worktrees/one')}`;
    const output = join(root, executions, 'retained');
    const cwd = join(root, 'worktrees/one');
    const pipeline = normalizePipeline(parsePipelineText(script));
    const report_outputs = {
      report_file: join(output, 'report.md'),
      report_json_file: join(output, 'report.json'),
    };
    const step = {
      status: 'success',
      outputs: { path: join(output, 'report.md'), prose },
      dynamic_env: {},
      log_file: foreignLog ?? join(output, 'gather.log'),
      resolved_run: prose,
      report_outputs,
      agent_recovery: {
        version: 2,
        reason_id: '00000000-0000-4000-8000-000000000001',
        action: 'agent-prompt',
        provider: 'claude',
        harness: 'claude',
        had_agent_activity: true,
        session_id: 'retained-session',
        strategy: 'continue_session',
        recovery_count: 1,
        paused_at: archivedAt,
        transcript_file: join(output, 'transcript.jsonl'),
        failure_message: prose,
      },
      agent_recovery_history: [
        {
          reason: {
            id: '00000000-0000-4000-8000-000000000001',
            kind: 'action_paused',
            code: 'action_requested_pause',
            detected_at: archivedAt,
            source: {
              job_id: 'work',
              step_id: 'gather',
              attempt: 0,
              iteration: 1,
            },
          },
          strategy: 'continue_session',
          recovery_number: 1,
          started_at: archivedAt,
          completed_at: archivedAt,
          status: 'success',
          log_file: join(output, 'recovery.log'),
        },
      ],
    };
    const steps = { gather: step };
    const result = {
      status: 'paused',
      outputs: { path: cwd },
      report_outputs,
      steps: {
        ...steps,
        next: { status: 'pending', outputs: {}, dynamic_env: {} },
      },
      retry_history: [
        {
          attempt: 0,
          status: 'failure',
          steps,
          iteration_history: [{ iteration: 1, status: 'failure', steps }],
        },
      ],
      iteration_history: [{ iteration: 1, status: 'success', steps }],
    };
    const work = pipeline.jobs.work;
    return {
      version,
      id: 'retained',
      pipeline_id: 'retained-workflow',
      ...(version === 10 && {
        pipeline_package_snapshot: {
          digest,
          pipelineContentHash: packageManifest.pipelineContentHash,
          cachedPackagePath: join(output, 'pipeline-package'),
          bindings: packageManifest.bindings,
          capturedAt: archivedAt,
        },
      }),
      pipeline_snapshot:
        version === 7
          ? { ...pipeline, jobs: { work: { ...work, foreach: ['repo'] } } }
          : pipeline,
      status: 'paused',
      started_at: archivedAt,
      cwd,
      repo_path: cwd,
      execution_checkout_root: cwd,
      pipeline_file_dir: cwd,
      global_workspace_dir: cwd,
      scope: 'directory',
      target: { scope: 'directory', path: cwd },
      env: { CANOPY_OUTPUT_DIR: output, UNRELATED: prose },
      inputs: {
        path: cwd,
        nested: { files: [join(output, 'report.md')] },
        prose,
        sibling: `${identity.source}-other/file`,
      },
      report_outputs,
      event_data: {
        task_ready: {
          task_path: join(output, 'task.md'),
          plan_path: join(cwd, 'plan.md'),
        },
      },
      jobs: {
        work:
          version === 7
            ? {
                ...result,
                steps: {},
                children: [
                  {
                    ...result,
                    id: 'child-000000',
                    index: 0,
                    item: 'repo',
                    name: 'work (repo)',
                  },
                ],
              }
            : result,
      },
      job_definitions: {
        work: { ...work, physical_job_id: 'work', logical_job_id: 'work' },
      },
      job_groups: {
        work: {
          job_id: 'work',
          kind: 'single',
          expansion: 'expanded',
          variant_job_ids: ['work'],
          status: 'paused',
        },
      },
      pending_pauses: [],
      status_reasons: [],
    };
  }
  const file = `${executions}/retained.json`;
  const repairRuns = (): ReturnType<
    typeof repairCompletedInternalRootPipelineRecords
  > => repairCompletedInternalRootPipelineRecords({ identity, worker, host });

  it.each([7, 10])(
    'can be opened after the move (version %i)',
    async (version) => {
      const raw = JSON.stringify(savedRun(identity.source, version), null, 2);
      await seed({
        [file]: raw,
        [`${executions}/retained/report.md`]: 'saved report',
        [`${executions}/retained/transcript.jsonl`]: '{}',
        [`${executions}/retained/gather.log`]: 'old log',
        [`${executions}/retained/task.md`]: 'saved task',
        ...(version === 10 && {
          [`${executions}/retained/pipeline-package/manifest.json`]:
            JSON.stringify(packageManifest),
          [`${executions}/retained/pipeline-package/.pipeline-package-digest`]:
            digest,
        }),
        'worktrees/one/plan.md': 'saved plan',
      });
      repairs = crashAfter(realRepairs(), 'repair');
      await expect(run()).rejects.toThrow('power cut');
      repairs = realRepairs();
      await run();
      const expected: unknown = JSON.parse(
        JSON.stringify(savedRun(identity.destination, version)),
      );
      const copy = moved(file);
      expect(JSON.parse(await text(copy))).toEqual(expected);
      expect(await text(old(file))).toBe(raw);
      process.env.CANOPY_DATA_DIR = identity.destination;
      const folder = moved(executions);
      expect(await listExecutionSummaries(folder)).toMatchObject([
        { id: 'retained' },
      ]);
      const loaded = await loadExecutionState('retained', folder);
      if (!loaded) throw new Error('The run was lost');
      expect(
        await readExecutionArtifact(loaded, { kind: 'report', format: 'text' }),
      ).toMatchObject({ content: 'saved report' });
      expect(
        await readExecutionArtifact(loaded, { kind: 'plan' }),
      ).toMatchObject({ content: 'saved plan' });

      expect(await repairRuns()).toEqual({ inspected: 1, updated: 0 });
      await writeFile(copy, raw);
      expect(await repairRuns()).toEqual({ inspected: 1, updated: 1 });
      expect(JSON.parse(await text(copy))).toEqual(expected);
      expect(await text(`${copy}.before-root-rebase`)).toBe(raw);
      const cwd = moved('worktrees/one');
      const handle = await resumePipeline('retained', {
        cwd,
        runtime: {
          executionsDir: folder,
          tempRootDir: join(home, 'tmp'),
          bundledActionsDir: resolve(
            'packages/desktop-shared/resources/actions',
          ),
          getProjectActionsDir: (repo): string => join(repo, '.canopy/actions'),
          getProjectPipelinesDir: (repo): string =>
            join(repo, '.canopy/pipelines'),
          isModelBlockedByOrgPolicy: (): Promise<boolean> =>
            Promise.resolve(false),
          isOrgModelPolicyActive: (): Promise<boolean> =>
            Promise.resolve(false),
        },
      });
      const resumed = await handle.waitForCompletion();
      expect(resumed).toMatchObject({
        status: 'success',
        cwd,
        repo_path: cwd,
        execution_checkout_root: cwd,
        target: { scope: 'directory', path: cwd },
        event_data: {
          task_ready: { task_path: moved(executions, 'retained/task.md') },
        },
      });
      if (version === 10)
        expect(resumed.pipeline_package_snapshot).toEqual({
          digest,
          pipelineContentHash: packageManifest.pipelineContentHash,
          cachedPackagePath: moved(executions, 'retained/pipeline-package'),
          bindings: packageManifest.bindings,
          capturedAt: archivedAt,
        });
      const job = version === 7 ? '__matrix__work__0' : 'work';
      const log = resumed.jobs[job].steps.next.log_file;
      if (!log) throw new Error('Resumed step did not write a log');
      expect(await text(log)).toContain(cwd);
      expect(await text(old(file))).toBe(raw);
      await writeFile(
        copy,
        JSON.stringify(
          savedRun(identity.destination, version, join(home, 'foreign.log')),
        ),
      );
      await relocateInternalRootPipelineRecords(
        identity,
        identity.destination,
        host,
      );
      await expect(loadExecutionState('retained', folder)).rejects.toThrow(
        'escapes the execution output directory',
      );
      const other = raw.replace('Retained run', 'Other run');
      for (const [contents, message] of [
        [other, 'Conflicting pipeline preimage'],
        ['broken', 'Unreadable pipeline execution record'],
        ['{"id":"other"}', 'Invalid pipeline execution record'],
      ] as const) {
        await writeFile(copy, contents);
        await expect(repairRuns()).rejects.toThrow(message);
        expect(await text(copy)).toBe(contents);
      }
      expect(await text(`${copy}.before-root-rebase`)).toBe(raw);
    },
  );

  it('finish a move an older version had copied without fixing them, then fix them', async () => {
    const raw = JSON.stringify(savedRun(identity.source, 10));
    await seed({ [file]: raw });
    const current = realRepairs();
    repairs = {
      ...current,
      repair: async (context): Promise<InternalRootRepairResult> => {
        const result = await current.repair(context);
        await writeFile(join(context.workingRoot, file), raw);
        await rename(
          join(
            context.workingRoot,
            `.pipeline-record-relocation-${context.transactionId}.json`,
          ),
          join(home, 'newer-evidence'),
        );
        return result;
      },
    };
    jest.spyOn(worker, 'publish').mockRejectedValueOnce(new Error('power cut'));
    await expect(run()).rejects.toThrow('power cut');
    expect((await journal())?.phase).toBe('publishing');
    repairs = realRepairs();
    await run();
    expect(await text(moved(file))).toBe(raw);
    expect(await repairRuns()).toEqual({ inspected: 1, updated: 1 });
    expect(JSON.parse(await text(moved(file)))).toEqual(
      JSON.parse(JSON.stringify(savedRun(identity.destination, 10))),
    );
  });
});

describe('the list of what can be cleaned up', () => {
  const reportCleanup = (
    applied = false,
  ): ReturnType<typeof reportInternalRootCleanup> =>
    reportInternalRootCleanup(identity, applied, host);
  const reportPath = (): string =>
    join(identity.coordination, 'cleanup-candidates.json');
  const leftover =
    'cleanup-candidates.json.12345678-1234-4234-8234-123456789abc.tmp';
  const row = (id: string, extra = {}): object => ({
    id,
    branchName: id,
    createdAt: 'today',
    ...extra,
  });
  const sidecars = [
    'workspaces/fixture/worktree-data',
    'workspaces/fixture/attachments',
    'workspaces/fixture/script-runs',
    'workspaces/fixture/cost',
    'chat-plugins/fixture',
  ];

  it('names leftovers with their size and deletes nothing, before or after the move', async () => {
    await seed({
      'workspaces/index.json': JSON.stringify({
        version: 1,
        workspaces: [
          { id: 'fixture', name: 'Fixture', type: 'multi-repo', color: 'blue' },
          { id: 'cowork', name: 'Cowork', type: 'cowork', color: 'blue' },
        ],
      }),
      'workspaces/fixture/workspace.json': '{"version":1}',
      'workspaces/cowork/workspace.json': '{"version":1}',
      'workspaces/fixture/worktrees.json': JSON.stringify({
        version: 1,
        worktrees: [
          row('live'),
          row('no-checkout'),
          row('external', { path: home }),
        ],
      }),
      'workspaces/fixture/worktrees/live/file': 'a live checkout',
    });
    await lifecycleRecord();
    const managed = await repository(old('repos/managed'));
    const deleted = join(home, 'deleted');
    await git(managed, 'worktree', 'add', '-b', 'deleted', deleted);
    await rm(deleted, { recursive: true });
    const listed: Record<string, [string, string]> = {
      '.DS_Store': ['os-metadata', 'safe to drop'],
      'workspaces/.DS_Store': ['os-metadata', 'safe to drop'],
      'workspaces/notes.txt': [
        'unrecognized-workspace-file',
        'review before deleting',
      ],
      'w5/old.log': ['unrecognized-w5-file', 'review before deleting'],
      'workspaces/old project/chats/chat.json': [
        'unindexed-workspace',
        'review before deleting',
      ],
      'chat-plugins/removed/gone/plugin.json': [
        'orphaned-worktree-data',
        'review before deleting',
      ],
    };
    for (const folder of sidecars)
      for (const id of ['gone', 'no-checkout'])
        listed[`${folder}/${id}/payload`] = [
          'orphaned-worktree-data',
          'review before deleting',
        ];
    const kept = [
      ...sidecars.flatMap((folder) =>
        ['live', 'external', 'crow'].map((id) => `${folder}/${id}/payload`),
      ),
      'workspaces/cowork/worktree-data/entry/chat.json',
      'app-workspaces/app-advisor/worktree-data/chat/chat.json',
      'chat-plugins/app-advisor/chat/plugin.json',
      'chat-plugins/cowork/entry/plugin.json',
    ];
    for (const path of [...Object.keys(listed), ...kept])
      await put(old(path), `contents of ${path}`);
    const before = await snapshot(identity.source);
    const report = await reportCleanup();
    expect(await snapshot(identity.source)).toEqual(before);
    expect(report.warnings).toEqual([]);

    const entryFor = (
      path: string,
    ): (typeof report.entries)[number] | undefined =>
      report.entries.find(({ path: entry }) => old(path).startsWith(entry));
    for (const [path, [category, disposition]] of Object.entries(listed))
      expect([path, entryFor(path)]).toMatchObject([
        path,
        {
          category,
          disposition,
          bytes: Buffer.byteLength(`contents of ${path}`),
          copy: 'old-root',
          restoreSource: identity.source,
        },
      ]);
    for (const path of kept)
      expect([path, entryFor(path)]).toEqual([path, undefined]);
    expect(
      entryFor('workspaces/fixture/archived-containers/crow/payload'),
    ).toMatchObject({
      category: 'inert-archive-staging',
    });
    expect(
      report.entries.filter((entry) => entry.worktreePath === deleted),
    ).toMatchObject([{ category: 'prunable-git-worktree' }]);
    expect(report.reclaimableBytes).toBe(
      report.entries.reduce((sum, { bytes }) => sum + bytes, 0),
    );
    for (const total of report.totals) {
      const matching = report.entries.filter(
        ({ category }) => category === total.category,
      );
      expect(total).toMatchObject({
        entries: matching.length,
        bytes: matching.reduce((sum, { bytes }) => sum + bytes, 0),
      });
    }
    const printed = formatInternalRootCleanupReport(report);
    expect(printed).toContain('Removal is your choice.');
    for (const entry of report.entries) {
      expect(printed).toContain(`Path: ${JSON.stringify(entry.path)}`);
      expect(printed).toContain(`${entry.disposition} | ${entry.bytes} bytes`);
    }
    expect(JSON.parse(await text(reportPath()))).toEqual(report);

    await run();
    const copy = await snapshot(identity.destination);
    const after = await reportCleanup(true);
    expect(await snapshot(identity.source)).toEqual(before);
    expect(await snapshot(identity.destination)).toEqual(copy);
    for (const entry of report.entries)
      expect(after.entries).toEqual(
        expect.arrayContaining([
          entry,
          {
            ...entry,
            path: moved(relative(identity.source, entry.path)),
            copy: 'new-root',
          },
        ]),
      );
    expect(after.reclaimableBytes).toBe(report.reclaimableBytes * 2);
  });

  const plugin = 'chat-plugins/removed/entry/plugin.json';
  const project = 'workspaces/removed';
  const rows = (...worktrees: object[]): string =>
    JSON.stringify({ version: 1, worktrees });
  const aliased = async (path: string): Promise<void> => {
    await rename(old(path), old('set-aside'));
    await symlink(old('set-aside'), old(path), windows ? 'junction' : 'dir');
  };
  it.each<[string, Record<string, string>, boolean, (() => Promise<void>)?]>([
    [
      'a worktree elsewhere on disk',
      { [`${project}/worktrees.json`]: rows(row('entry', { path: tmpdir() })) },
      false,
    ],
    [
      'a live checkout',
      { [`${project}/worktrees/entry/file`]: 'checkout' },
      false,
    ],
    [
      'an archive',
      { [`${project}/archived-containers/entry/container.json`]: 'unreadable' },
      false,
    ],
    [
      'a shared-work project',
      { [`${project}/workspace.json`]: '{"version":1,"type":"cowork"}' },
      false,
    ],
    [
      'saved shared work',
      { [`${project}/work-entries.json`]: '{"version":1,"entries":[]}' },
      false,
    ],
    [
      'an unreadable project',
      { [`${project}/workspace.json`]: 'corrupt' },
      true,
    ],
    [
      'an unreadable project list',
      { 'workspaces/index.json': 'corrupt' },
      true,
    ],
    [
      'an unreadable worktree list',
      { [`${project}/worktrees.json`]: 'corrupt' },
      true,
    ],
    [
      'a worktree list with a broken row',
      { [`${project}/worktrees.json`]: rows(row('entry'), { id: 'other' }) },
      true,
    ],
    [
      'a worktree listed twice',
      {
        [`${project}/worktrees.json`]: rows(
          row('entry'),
          row('entry', { path: tmpdir() }),
        ),
      },
      true,
    ],
    [
      'a worktree still being created',
      {
        [`${project}/worktrees.json`]: rows(
          row('entry', { setupPhase: 'git-pending' }),
        ),
      },
      true,
    ],
    [
      'an archive being restored',
      {
        [`${project}/worktree-data/entry/archive-recovery-evidence/one/payload`]:
          'evidence',
      },
      true,
    ],
    [
      'a linked project folder',
      {},
      true,
      (): Promise<void> => aliased(project),
    ],
    [
      'a linked plugin folder',
      {},
      false,
      (): Promise<void> => aliased('chat-plugins/removed'),
    ],
  ])(
    'never offers up data that belongs to %s',
    async (
      _label,
      files,
      warns,
      arrange = (): Promise<void> => Promise.resolve(),
    ) => {
      await seed({
        'workspaces/index.json': '{"version":1,"workspaces":[]}',
        [`${project}/workspace.json`]: '{"version":1,"type":"multi-repo"}',
        [plugin]: 'plugin data',
        ...files,
      });
      await arrange();
      const report = await reportCleanup();
      const paths = report.entries.map(({ path }) => path);
      expect(paths.filter((path) => path.includes('chat-plugins'))).toEqual([]);
      expect(report.warnings.length > 0).toBe(warns);
      expect(await text(old(plugin))).toBe('plugin data');
    },
  );

  it.each([
    'app-advisor',
    'plan-explore-chat',
    'code-review-chat',
    'pipeline-editor',
    'shared-container-viewer',
  ])('never offers up plugins of the built-in %s chats', async (id) => {
    await seed({ [`chat-plugins/${id}/entry/plugin.json`]: 'plugin data' });
    expect(await reportCleanup()).toMatchObject({
      entries: [],
      warnings: [],
    });
  });

  it('replaces a list from before abandoned archives were counted', async () => {
    await seed();
    const report = await reportCleanup();
    const abandoned = { category: 'abandoned-archive', entries: 0, bytes: 0 };
    expect(report.totals).toContainEqual(abandoned);
    const older = JSON.stringify({
      ...report,
      totals: report.totals.filter(
        ({ category }) => category !== 'abandoned-archive',
      ),
    });
    for (const apply of [false, true]) {
      await writeFile(reportPath(), older);
      await expect(run({ apply })).resolves.toMatchObject({
        kind: apply ? 'complete' : 'inventory',
      });
      expect((await reportCleanup(apply)).totals).toContainEqual(abandoned);
    }
    expect(startup).not.toThrow();
  });

  it('keeps the previous list when a new one cannot be saved', async () => {
    await seed();
    await reportCleanup();
    const previous = await text(reportPath());
    await put(old('workspaces/notes.txt'), 'something new to list');
    const { open } = fs;
    const full = jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (String(args[0]).startsWith(`${reportPath()}.`))
        jest.spyOn(file, 'sync').mockRejectedValue(new Error('disk full'));
      return file;
    });
    await expect(reportCleanup()).rejects.toThrow('disk full');
    full.mockRestore();
    expect(await text(reportPath())).toBe(previous);
    expect(await readdir(identity.coordination)).toHaveLength(2);
    const release = await worker.coordinate(identity);
    await expect(reportCleanup()).rejects.toMatchObject({
      reason: 'coordination-held',
    });
    await release();
    await expect(run()).resolves.toMatchObject({ kind: 'complete' });
  });

  it.each([
    [
      'listing',
      (): Promise<InternalRootMigrationResult> => run({ apply: false }),
      false,
    ],
    ['moving', (): Promise<InternalRootMigrationResult> => run(), true],
    [
      'rebuilding',
      (): Promise<InternalRootMigrationResult> => run({ rebuild: true }),
      true,
    ],
    ['starting empty', (): Promise<unknown> => freshStart(), true],
  ])(
    'does not stand in the way of %s, even half written',
    async (_label, act, starts) => {
      await seed();
      await reportCleanup();
      const staged = await put(join(identity.coordination, leftover), '{"ver');
      await act();
      expect(await text(staged)).toBe('{"ver');
      if (starts) expect(startup).not.toThrow();
      else expect(startup).toThrow('required');
      await reportCleanup(starts);
      expect(await exists(staged)).toBe(false);
    },
  );

  it.each<[string, (path: string) => Promise<unknown>, string?]>([
    [
      'an unknown file',
      (path): Promise<string> => put(path, 'keep'),
      'cleanup-candidates.json.not-ours.tmp',
    ],
    [
      'a report from a newer version',
      (path): Promise<string> => put(path, '{"version":99}'),
      'cleanup-candidates.json',
    ],
    ['a folder', (path): Promise<void> => mkdir(path, { mode: 0o700 })],
    [
      'a file shared with another name',
      async (path): Promise<void> =>
        link(await put(join(home, 'shared'), 'keep'), path),
    ],
    [
      'an oversized file',
      async (path): Promise<void> => {
        await put(path, '');
        await fs.truncate(path, 16 * 1024 * 1024 + 1);
      },
    ],
    ...(windows
      ? []
      : [
          [
            'a file others can read',
            (path: string): Promise<string> => put(path, 'keep', 0o644),
          ] satisfies [string, (path: string) => Promise<unknown>],
          [
            'a link',
            async (path: string): Promise<void> =>
              symlink(await put(join(home, 'target'), 'keep'), path),
          ] satisfies [string, (path: string) => Promise<unknown>],
        ]),
  ])(
    'refuses to start or move when its place holds %s',
    async (_label, arrange, name = leftover) => {
      await seed();
      await createPrivateMigrationDirectory(identity.coordination, host);
      const path = join(identity.coordination, name);
      await arrange(path);
      const before = await lstat(path);
      expect(startup).toThrow('unsupported');
      await expect(run()).rejects.toMatchObject({
        reason: 'journal-unsupported',
      });
      expect((await lstat(path)).ino).toBe(before.ino);
      expect(await exists(identity.destination)).toBe(false);
    },
  );

  (windows ? it.skip : it)('never follows links', async () => {
    await seed();
    const outside = await put(join(home, 'outside/.DS_Store'), 'not yours');
    await symlink(dirname(outside), old('linked'));
    expect((await reportCleanup()).entries).toEqual([]);
    await rm(reportPath());
    await symlink(outside, reportPath());
    await expect(reportCleanup()).rejects.toThrow('Unsafe cleanup report path');
    expect(await text(outside)).toBe('not yours');
  });
});

describe('proving nothing else is using the data', () => {
  const brands = [canopy, unstoppableCode];
  const reporter =
    'Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler';
  const processes =
    (
      table: string,
      known: { displayName: string; cliName: string }[] = brands,
    ) =>
    (): void =>
      assertInternalRootColdProcesses(table, 100, 90, known);
  const shell = '100 90 /path/to/node\n90 1 /bin/zsh\n';

  it('refuses while either app, its command or a helper runs', () => {
    for (const other of ['/usr/bin/python3', '/usr/libexec/git-core/git'])
      expect(processes(`${shell}50 1 ${other}`)).not.toThrow();
    for (const { cliName, displayName } of brands)
      for (const executable of [
        cliName,
        `${cliName}d`,
        displayName,
        `${displayName} (Internal)`,
        `${displayName} Helper (Renderer)`,
        `/Applications/${displayName} (Internal).app/${reporter}`,
      ]) {
        expect(processes(`${shell}50 1 ${executable}`)).toThrow(
          'writer-active',
        );
        expect(processes(`100 90 /path/to/node\n90 1 ${executable}`)).toThrow(
          'writer-active',
        );
      }
    expect(processes('unreadable')).toThrow();
    expect(processes('90 1 /bin/zsh')).toThrow('Incomplete');
  });

  it('gives a command that stops only the leftover crash reporter', () => {
    const brand = { displayName: "Brand's [test]+", cliName: 'test-brand' };
    const executable = `/Applications/Owner's apps/${brand.displayName}.app/${reporter}`;
    let command = '';
    try {
      processes(`${shell}55 1 ${executable}`, [brand])();
    } catch (error) {
      if (!(error instanceof InternalRootMigrationRefused)) throw error;
      command = error.recovery.split('run: ')[1] ?? '';
    }
    expect(command).toMatch(/^pkill -f '/);
    if (windows) return;
    const pattern = execFileSync(
      '/bin/sh',
      ['-c', `printf '%s' ${command.slice('pkill -f '.length)}`],
      { encoding: 'utf8' },
    );
    expect(
      execFileSync('grep', ['-E', '--', pattern], {
        encoding: 'utf8',
        input: `${executable} --database=/tmp\n/Applications/Other.app/${reporter}\n${command}\n`,
      }),
    ).toBe(`${executable} --database=/tmp\n`);
  });

  const posix = windows ? describe.skip : describe;
  posix('from the open-file listing', () => {
    const roots = ['/example/source', '/example/repo/.git'];
    const self = 'p100\0fcwd\0n/elsewhere\0\n';
    const check =
      (output: string, warnings = '', affected = roots) =>
      (): void =>
        assertInternalRootColdOpenFiles(
          output,
          warnings,
          affected,
          new Set([100, 101]),
        );
    const skipped = (path: string): string =>
      `lsof: WARNING: can't stat() apfs file system ${path}\n      Output information may be incomplete.\n`;

    it('names every other program inside an affected folder', () => {
      const users =
        'p200\0ccloudflared\0fcwd\0n/example/source/entry\0f3\0n/example/source/other\0' +
        'p300\0cnode\0f3\0n/example/repo/.git/file\0';
      const refusal =
        'Process 200 (cloudflared) has an open file or working directory under an affected tree: "/example/source/entry". ' +
        'Process 300 (node) has an open file or working directory under an affected tree: "/example/repo/.git/file".';
      for (const output of [self + users, users, `${self}${users}pbad\0`])
        expect(check(output)).toThrow(refusal);
      for (const harmless of [
        'p200\0fcwd\0n/example/source-other\0',
        'p101\0f3\0n/example/source/file\0',
      ])
        expect(check(self + harmless)).not.toThrow();
    });

    it('refuses a listing it cannot trust', () => {
      expect(check('')).toThrow('Incomplete');
      expect(check(`${self}pbad\0`)).toThrow('Invalid lsof PID');
      expect(check(self, 'permission denied')).toThrow();
      expect(check(self, skipped('/example/source'))).toThrow();
      expect(check(self, skipped('/unrelated-volume'))).not.toThrow();
    });

    it.each(['EACCES', 'EPERM', 'ENOENT', 'EIO'])(
      'judges a path it cannot read (%s) by the nearest folder it can',
      async (code) => {
        const affected = join(home, 'affected');
        const outside = join(home, 'outside');
        await mkdir(affected);
        await mkdir(outside);
        await symlink(affected, join(home, 'alias'));
        const observe = storageObservation.observeStoragePathSync;
        jest
          .spyOn(storageObservation, 'observeStoragePathSync')
          .mockImplementation((path) => {
            if (path.includes('/protected'))
              throw Object.assign(new Error('Cannot look'), { code });
            return observe(path);
          });
        for (const [folder, blocked] of [
          [outside, false],
          [join(home, 'alias'), true],
        ] as const) {
          const path = join(folder, 'protected/nested/file');
          for (const run of [
            check(`${self}p200\0f3\0n${path} (deleted)\0`, '', [affected]),
            check(self, skipped(path), [affected]),
          ])
            if (code === 'EIO') expect(run).toThrow('Cannot look');
            else if (blocked) expect(run).toThrow('writer-active');
            else expect(run).not.toThrow();
        }
      },
    );
  });

  it('refuses while the background service answers', async () => {
    await seed();
    await mkdir(old('runtime'), { mode: 0o700 });
    const endpoint = windows
      ? createPlatformEndpointServices('win32').address({
          dataRoot: identity.source,
          endpointName: 'core',
        })
      : undefined;
    const server = createServer((socket) => socket.destroy());
    server.listen(
      endpoint?.kind === 'named-pipe'
        ? endpoint.path
        : old('runtime/core.sock'),
    );
    await once(server, 'listening');
    const stopped = (): Promise<void> =>
      windows
        ? assertInternalRootNativeDaemonStopped(identity.source, 'win32')
        : assertInternalRootDaemonStopped(identity.source);
    await expect(stopped()).rejects.toThrow('writer-active');
    server.close();
    await once(server, 'close');
    await expect(stopped()).resolves.toBeUndefined();
  });

  it('refuses while another copy of the app or a repair is registered', async () => {
    await seed();
    const now = Math.floor(Date.now() / 1000);
    const startIdentity = `darwin:v1:200:${now}`;
    const id = '12345678-1234-4234-8234-123456789abc';
    const options = {
      dataRoot: identity.source,
      inspect: (): Promise<{
        state: 'running';
        pid: number;
        startIdentity: string;
      }> =>
        Promise.resolve({ state: 'running' as const, pid: 200, startIdentity }),
      secureFiles: windows
        ? hostPlatformServices(createPlatformEndpointServices('win32'))
            .secureFiles
        : {
            permissions: (): Promise<{ state: 'private' }> =>
              Promise.resolve({ state: 'private' as const }),
          },
    };
    await put(
      old(`runtime/hosts/${id}.json`),
      encodeMemberRecord({
        pid: 200,
        startEstimateMs: now * 1000,
        hostKind: 'cli',
      }),
    );
    await put(
      old('runtime/w5-maintenance.json'),
      encodeMaintenanceRecord({ pid: 200, startIdentity, token: id }),
    );
    expect(await listW5HostPeers(options)).toEqual(['cli']);
    expect(await inspectW5MaintenanceOwner(options)).toBe(true);
    const stopped = {
      ...options,
      inspect: (): Promise<{ state: 'absent' }> =>
        Promise.resolve({ state: 'absent' as const }),
    };
    expect(await listW5HostPeers(stopped)).toEqual([]);
    expect(await inspectW5MaintenanceOwner(stopped)).toBe(false);
  });

  it('ends the permission to settle saves with the step that needed it', async () => {
    await seed();
    let permission: InternalRootColdRecovery | undefined;
    worker = newWorker({
      recoverW5: async (_root, qualification) => {
        permission = qualification;
        await qualification.assertHeld();
      },
    });
    await run();
    if (!permission) throw new Error('Expected a permission');
    await expect(settleW5()(identity.source, permission)).rejects.toMatchObject(
      { reason: 'recovery-required' },
    );
    expect(await exists(old('runtime'))).toBe(false);
  });

  it('needs a known Windows user before it moves anything', async () => {
    await seed();
    jest
      .spyOn(corePlatform, 'hostLocalAuthorityObservation')
      .mockImplementation((principal) => ({
        platform: 'win32',
        getuid: (): undefined => undefined,
        windowsPrincipal: principal,
      }));
    for (const principal of [
      undefined,
      (): Promise<string> => Promise.resolve('not-a-sid'),
      (): Promise<never> => Promise.reject(new Error('unavailable')),
    ]) {
      repairs = realRepairs({ windowsPrincipal: principal });
      await expect(run()).rejects.toThrow();
      expect(await exists(identity.destination)).toBe(false);
    }
    repairs = realRepairs({
      windowsPrincipal: () => Promise.resolve('S-1-5-21-1-2-3-1001'),
    });
    await run();
    expect(
      JSON.parse(await text(moved('internal-root-authority.json'))),
    ).toMatchObject({
      brandId: 'canopy',
      installationId: (await journal())?.transactionId,
      from: { canonicalDataRoot: identity.source },
      to: { canonicalDataRoot: identity.destination },
    });
  });

  it('refuses instead of copying slowly when the disk cannot clone', async () => {
    await seed();
    if (!windows)
      worker = newWorker({
        cloneTree: () =>
          Promise.reject(
            new InternalRootMigrationRefused('clone-unavailable', 'APFS only'),
          ),
      });
    if (windows) await expect(run()).resolves.toMatchObject({});
    else
      await expect(run()).rejects.toMatchObject({
        reason: 'clone-unavailable',
      });
    expect(await text(old('preferences.json'))).toBe('{"theme":"dark"}');
  });
});

describe('the migration command', () => {
  const missingAddon = 'Owned child processes are unavailable on this host.';
  async function command(
    ...args: string[]
  ): Promise<{ code: unknown; stdout: string; stderr: string }> {
    const guard = await put(
      join(temporaryHome, 'no-electron.cjs'),
      `require('node:module').registerHooks({
        resolve(specifier, context, next) {
          if (/^(electron|@electron-toolkit)/.test(specifier))
            throw new Error('Loaded Electron: ' + specifier);
          return next(specifier, context);
        },
      });`,
    );
    const environment: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TSX_TSCONFIG_PATH: resolve('tsconfig.json'),
    };
    delete environment.NODE_OPTIONS;
    const script = join(
      __dirname,
      '../../../../scripts/internal-root-migration.ts',
    );
    return new Promise((settle) => {
      execFile(
        process.execPath,
        ['--require', guard, '--import', 'tsx', script, ...args],
        { env: environment, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout, stderr) =>
          settle({ code: error?.code ?? 0, stdout, stderr }),
      );
    });
  }

  it.each([canopy, unstoppableCode])(
    'lists what moving $displayName would do and writes only that list',
    async (brand) => {
      identity = internalRootIdentity(home, brand);
      await seed();
      const before = await snapshot(identity.source);
      const listed = await command(
        `--brand=${brand.id}`,
        '--inventory',
        '--declare-internal',
      );
      expect(await snapshot(identity.source)).toEqual(before);
      expect(await exists(identity.destination)).toBe(false);
      if (process.platform !== 'darwin' && listed.stderr.includes(missingAddon))
        return;
      expect(listed.stderr).toContain('Removal is your choice.');
      const cleanupCandidates: unknown = JSON.parse(
        await text(join(identity.coordination, 'cleanup-candidates.json')),
      );
      expect(JSON.parse(listed.stdout)).toMatchObject({
        kind: 'inventory',
        identity,
        journal: null,
        cleanupCandidates,
      });
      expect(await readdir(identity.coordination)).toEqual([
        'cleanup-candidates.json',
        'coordination.sqlite',
      ]);
    },
  );

  it.each([
    ['--apply', 'source-missing'],
    ['--repair-file-tabs', 'recovery-required'],
  ])('refuses %s when there is nothing to move', async (mode, reason) => {
    const { code, stdout, stderr } = await command('--brand=canopy', mode);
    expect([code, stdout]).toEqual([1, '']);
    if (process.platform === 'darwin' || !stderr.includes(missingAddon))
      expect(
        JSON.parse(stderr.trimEnd().split('\n').pop() ?? ''),
      ).toMatchObject({ kind: 'refused', reason });
    expect(stderr).not.toContain('Loaded Electron');
    expect(await exists(identity.destination)).toBe(false);
  });
});

defineComposedMigrationCases({ wholeHost: false });

describe('migration command options', () => {
  const folder = join(tmpdir(), 'chosen folder');
  const other = join(tmpdir(), 'other-folder');
  const parse = (
    ...args: string[]
  ): ReturnType<typeof parseInternalRootMigrationOptions> =>
    parseInternalRootMigrationOptions(['--brand=canopy', ...args]);

  it('accepts a restart with every opt-in and each stand-alone repair', () => {
    expect(
      parse(
        '--apply',
        '--restart',
        '--abandon-archive',
        'fixture/crow',
        '--abandon-archive=fixture/gnat-2',
        '--abandon-commit',
        '80724',
        '--abandon-commit=80725',
        '--abandon-checkout',
        folder,
        `--abandon-checkout=${other}`,
      ),
    ).toMatchObject({
      apply: true,
      restart: true,
      rebuild: false,
      abandonArchives: ['fixture/crow', 'fixture/gnat-2'],
      abandonCommits: [80724, 80725],
      abandonCheckouts: [folder, other],
    });
    expect(parse('--inventory', '--abandon-commit=7')).toMatchObject({
      apply: false,
      abandonCommits: [7],
    });
    expect(parse('--repair-file-tabs').repairFileTabs).toBe(true);
    expect(parse('--repair-pipeline-records')).toMatchObject({
      repairPipelineRecords: true,
      copyClaudeTranscripts: false,
    });
    expect(
      parse(
        '--copy-claude-transcripts',
        `--claude-config-dir=${folder}`,
        `--claude-config-dir=${other}`,
      ),
    ).toMatchObject({
      apply: false,
      copyClaudeTranscripts: true,
      claudeConfigDirs: [folder, other],
    });
  });

  const modes = [
    '--apply',
    '--inventory',
    '--skip-migration',
    '--abandon-commit=1',
    '--repair-pipeline-records',
  ];
  it.each([
    ...[
      ...modes,
      '--rebuild',
      '--restart',
      '--declare-internal',
      '--copy-claude-transcripts',
      `--claude-config-dir=${folder}`,
      '--abandon-archive=fixture/crow',
      `--abandon-checkout=${folder}`,
    ].map((flag) => ['--repair-file-tabs', flag]),
    ...[...modes, '--claude-config-dir=relative', '--claude-config-dir='].map(
      (flag) => ['--copy-claude-transcripts', flag],
    ),
    ...[
      '--source-dir=/selected',
      '--apply',
      '--inventory',
      '--declare-internal',
      '--rebuild',
      '--restart',
      '--abandon-commit=1',
      '--abandon-checkout=/one',
      '--abandon-archive=fixture/crow',
    ].map((flag) => ['--skip-migration', flag]),
    ['--repair-pipeline-records', `--claude-config-dir=${folder}`],
    ['--restart'],
    ['--inventory', '--restart'],
    ['--apply', '--restart', '--rebuild'],
    ['--apply', '--apply'],
    ['--source-dir='],
    ['--source-dir=/one', '--source-dir=/two'],
    ['--abandon-checkout'],
    ['--abandon-checkout='],
    ['--abandon-checkout=relative/path'],
    ['--abandon-checkout=/one', '--abandon-checkout=/one'],
    ['--abandon-archive'],
    ['--abandon-archive='],
    ['--abandon-archive', '../crow'],
    ['--abandon-archive', 'fixture/crow', '--abandon-archive=fixture/crow'],
    ['--abandon-commit'],
    ...['', '0', '-1', '1.5', '01', '9007199254740992', 'oops'].map((id) => [
      `--abandon-commit=${id}`,
    ]),
    ['--abandon-commit=1', '--abandon-commit', '1'],
  ])('refuses conflicting or malformed options %j %j %j', (...args) => {
    expect(() => parse(...args)).toThrow('Usage:');
  });

  it('keeps the abandonments a transaction started with', () => {
    const frozen = ['fixture/crow', 'fixture/gnat-2'];
    for (const requested of [[], ['fixture/gnat-2', 'fixture/crow']])
      expect(selectInternalRootArchiveAbandonments(requested, frozen)).toEqual(
        frozen,
      );
    for (const requested of [['fixture/crow'], ['fixture/sunbird']])
      expect(() =>
        selectInternalRootArchiveAbandonments(requested, frozen),
      ).toThrow('all original opt-ins (fixture/crow, fixture/gnat-2)');
    expect(() =>
      selectInternalRootArchiveAbandonments(['fixture/crow'], []),
    ).toThrow('already frozen');
    expect(selectInternalRootArchiveAbandonments(['fixture/crow'])).toEqual([
      'fixture/crow',
    ]);
    const checkouts = [folder, other];
    expect(
      selectInternalRootArchiveAbandonments([], checkouts, 'Checkout'),
    ).toEqual(checkouts);
    expect(() =>
      selectInternalRootArchiveAbandonments([folder], checkouts, 'Checkout'),
    ).toThrow('Checkout abandonment is already frozen');
  });
});

registerMainHostedInputHistorySuite();

describe('Claude transcripts after the move', () => {
  let root: string;
  let source: string;
  let destination: string;
  let config: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'claude-move-')));
    source = join(root, 'A');
    destination = join(root, 'B');
    config = join(root, 'config');
    await mkdir(source);
    await mkdir(destination);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const line = (uuid: string, cwd?: string): string =>
    `${JSON.stringify({ cwd, sessionId: 'session', type: 'user', uuid })}\n`;
  const copy = (
    configDirs = [config],
  ): ReturnType<typeof copyInternalRootClaudeTranscripts> =>
    copyInternalRootClaudeTranscripts({ source, destination, configDirs });
  const delivered = (
    attemptId: string,
    cwd: string,
    configDir?: string,
  ): ReturnType<typeof readClaudeDeliveryHistory> =>
    readClaudeDeliveryHistory({
      sessionId: 'session',
      attemptId,
      rowId: 'row',
      rowAttemptCount: 1,
      previousRun: true,
      cwd,
      configDir,
    });
  function claudeSlug(cwd: string): string {
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    if (slug.length <= 200) return slug;
    const hash = [...Array(cwd.length).keys()].reduce(
      (value, at) => (Math.imul(value, 31) + cwd.charCodeAt(at)) | 0,
      0,
    );
    return `${slug.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
  }

  it('copies each chat beside its new folder once, leaving originals and newer copies alone', async () => {
    const configs = [config, join(root, 'workspace-config')];
    const oldCwd = join(source, 'under_score');
    const cwd = join(destination, 'under_score');
    await mkdir(cwd);
    const body = line('before-move', oldCwd);
    const garbled = `not-json\n{}\n${body}`;
    for (const configDir of configs) {
      const old = join(configDir, 'projects', claudeSlug(oldCwd));
      const next = join(configDir, 'projects', claudeSlug(cwd));
      await put(join(old, 'session.jsonl'), body);
      await put(join(old, 'session/subagents/agent.jsonl'), 'sidecar');
      await put(join(old, 'garbled.jsonl'), garbled);
      await put(join(old, 'newer.jsonl'), line('old', oldCwd));
      await put(join(old, 'newer/do-not-copy'), 'old');
      await put(join(next, 'newer.jsonl'), 'newer copy');
      await put(join(old, 'gone.jsonl'), line('x', join(source, 'gone')));
      await put(join(old, 'outside.jsonl'), line('x', join(root, 'A-sibling')));
      await put(join(old, 'empty.jsonl'), '');
    }
    expect(await copy(configs)).toMatchObject({
      copied: 4,
      skippedExisting: 2,
      skippedMissingDestination: 2,
      skippedOutsideSource: 2,
      errors: [],
    });
    for (const configDir of configs) {
      const old = join(configDir, 'projects', claudeSlug(oldCwd));
      const next = join(configDir, 'projects', claudeSlug(cwd));
      for (const project of [old, next]) {
        expect(await text(join(project, 'session.jsonl'))).toBe(body);
        expect(await text(join(project, 'session/subagents/agent.jsonl'))).toBe(
          'sidecar',
        );
      }
      expect(await text(join(next, 'garbled.jsonl'))).toBe(garbled);
      expect((await readdir(next)).sort()).toEqual([
        'garbled.jsonl',
        'newer.jsonl',
        'session',
        'session.jsonl',
      ]);
      expect(await text(join(next, 'newer.jsonl'))).toBe('newer copy');
      expect(await delivered('before-move', cwd, configDir)).toBe('found');
      await appendFile(join(next, 'session.jsonl'), line('after-move'));
      await appendFile(join(old, 'session.jsonl'), line('old-only'));
    }
    expect(await copy(configs)).toMatchObject({ copied: 0, errors: [] });
    for (const configDir of configs) {
      expect(await delivered('after-move', cwd, configDir)).toBe('found');
      expect(await delivered('old-only', cwd, configDir)).toBe('not-found');
    }
  });

  it('is never stopped as stuck while files are still being copied', async () => {
    await put(
      join(config, 'projects', claudeSlug(source), 'session.jsonl'),
      line('before-move', source),
    );
    const files = ['one', 'two', 'three'];
    for (const name of files)
      await put(
        join(config, 'projects', claudeSlug(source), 'session', name),
        'sidecar',
      );
    let now = 0;
    let heartbeat = (): void => undefined;
    const wait = (): void => {
      now += 6 * 60_000;
      heartbeat();
    };
    const { copyFile } = fs;
    const schedule = global.setInterval;
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('stopped as stuck');
    });
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    jest
      .spyOn(global, 'setInterval')
      .mockImplementation((callback, every, ...args) => {
        heartbeat = (): void => callback(...args);
        return schedule(callback, every, ...args);
      });
    jest.spyOn(fs, 'copyFile').mockImplementation(async (...args) => {
      await copyFile(...args);
      wait();
    });
    await expect(
      runInternalRootMigrationPhase('Copying', () => copy()),
    ).resolves.toMatchObject({ copied: 1, errors: [] });
    expect(now).toBeGreaterThanOrEqual(files.length * 6 * 60_000);
    expect(exit).not.toHaveBeenCalled();
  });

  it.each([
    ['a 200-character path', 200, 'work'],
    ['a 230-character path', 230, 'work'],
    ['a 280-character path', 280, 'work'],
    ['an accented path', 0, 'cafe\u0301'],
    ['a long accented path', 280, 'cafe\u0301'],
  ])(
    'files the copy where Claude looks for %s',
    async (_label, length, name) => {
      const base = join(destination, 'under_score', name);
      const cwd = join(base, 'y'.repeat(Math.max(1, length - base.length - 1)));
      const oldCwd = join(source, relative(destination, cwd));
      await mkdir(cwd, { recursive: true });
      const projects = join(config, 'projects');
      const slug = claudeSlug(
        process.platform === 'darwin' ? cwd.normalize('NFC') : cwd,
      );
      const old = join(projects, claudeSlug(oldCwd));
      await put(join(old, 'session.jsonl'), line('kept', oldCwd));
      await put(join(old, 'earlier.jsonl'), line('kept', oldCwd));
      const legacy = cwd.replace(/[^A-Za-z0-9_-]/g, '-');
      const hasLegacy = legacy !== slug && legacy.length <= 255;
      if (hasLegacy)
        await put(join(projects, legacy, 'earlier.jsonl'), 'legacy');
      expect(await copy()).toMatchObject({
        copied: hasLegacy ? 1 : 2,
        errors: [],
      });
      expect(await text(join(projects, slug, 'session.jsonl'))).toBe(
        line('kept', oldCwd),
      );
      if (hasLegacy) {
        await put(join(projects, legacy, 'session.jsonl'), line('legacy-only'));
        expect(await delivered('legacy-only', cwd, config)).toBe('not-found');
      }
      expect(await delivered('kept', cwd, config)).toBe('found');
      expect(await copy()).toMatchObject({ copied: 0, errors: [] });
    },
  );

  it.each<NodeJS.Platform>(['darwin', 'linux', 'win32'])(
    'names the project folder as Claude does on %s',
    async (platform) => {
      const provider = (cwd: string): string =>
        claudeSlug(platform === 'darwin' ? cwd.normalize('NFC') : cwd);
      for (const cwd of ['/tmp/cafe\u0301', `/${'long/'.repeat(45)}cafe\u0301`])
        expect(currentClaudeProjectSlug(cwd, platform)).toBe(provider(cwd));
      const target = join(root, 'cafe\u0301');
      const alias = join(root, 'alias');
      await mkdir(target);
      await symlink(target, alias, 'dir');
      const physical = await realpath(alias);
      const candidates = await claudeProjectDirCandidates(alias, platform);
      expect(candidates[0]).toBe(
        provider(platform === 'linux' ? alias : physical),
      );
      expect(candidates).toContain(claudeSlug(physical));
    },
  );

  it.each(['external', 'internal', 'dangling'])(
    'follows an %s alias to the old folder',
    async (kind) => {
      const alias = join(kind === 'internal' ? source : root, 'alias');
      await symlink(kind === 'dangling' ? join(root, 'gone') : source, alias);
      const cwd = join(
        destination,
        kind === 'internal' ? 'alias/work' : 'work',
      );
      await mkdir(cwd, { recursive: true });
      const body = line('kept', join(alias, 'work'));
      const original = await put(
        join(config, 'projects/old/session.jsonl'),
        body,
      );
      const report = await copy();
      expect(report.copied).toBe(kind === 'dangling' ? 0 : 1);
      expect(report.errors).toHaveLength(kind === 'dangling' ? 1 : 0);
      if (kind !== 'dangling')
        expect(await delivered('kept', cwd, config)).toBe('found');
      expect(await text(original)).toBe(body);
    },
  );

  (process.platform === 'darwin' ? it : it.skip)(
    'recognizes the old folder spelled in another case where the disk does',
    async () => {
      const other = join(root, 'a');
      const cwd = join(destination, 'work');
      await mkdir(cwd);
      await put(
        join(config, 'projects/old/session.jsonl'),
        line('kept', join(other, 'work')),
      );
      const same = await exists(other);
      expect(await copy()).toMatchObject({
        copied: same ? 1 : 0,
        skippedOutsideSource: same ? 0 : 1,
        errors: [],
      });
      if (same) expect(await delivered('kept', cwd, config)).toBe('found');
    },
  );

  it('publishes nothing for a chat with an unsafe sidecar until it is repaired', async () => {
    const old = join(config, 'projects/old');
    const next = join(config, 'projects', claudeSlug(destination));
    await put(join(old, 'session.jsonl'), line('kept', source));
    await mkdir(join(old, 'session'));
    await symlink(join(root, 'missing'), join(old, 'session/link'));
    const configs = [config, join(root, 'absent')];
    expect((await copy(configs)).errors).toHaveLength(1);
    expect(existsSync(join(next, 'session.jsonl'))).toBe(false);
    await rm(join(old, 'session/link'));
    await put(join(old, 'session/file'), 'repaired');
    expect(await copy(configs)).toMatchObject({ copied: 1, errors: [] });
    expect(await text(join(next, 'session/file'))).toBe('repaired');
  });

  it.each([
    ['the old folder itself', '', false],
    ['a folder inside it', 'custom-config', false],
    ['an alias to a folder inside it', 'custom-config', true],
  ])(
    'refuses to write into %s and names the moved folder to select',
    async (_label, suffix, alias) => {
      const inside = join(source, suffix);
      const moved = join(destination, suffix);
      const selected = alias ? join(root, 'config-alias') : inside;
      const body = line('kept', source);
      for (const configDir of [inside, config])
        await put(
          join(configDir, 'projects', claudeSlug(source), 'session.jsonl'),
          body,
        );
      if (alias) await symlink(inside, selected);
      const refused = await copy([selected, config]);
      expect(refused.copied).toBe(1);
      const message: unknown = expect.stringContaining(
        `--claude-config-dir=${JSON.stringify(moved)}`,
      );
      expect(refused.errors).toEqual([
        { path: join(selected, 'projects'), message },
      ]);
      expect(await readdir(join(inside, 'projects'))).toEqual([
        claudeSlug(source),
      ]);
      await cp(inside, moved, { recursive: true });
      expect(await copy([moved])).toMatchObject({ copied: 1, errors: [] });
      expect(await delivered('kept', destination, moved)).toBe('found');
    },
  );

  it('answers a delivery check from the current copy, and only guesses when it is certain', async () => {
    const cwd = join(destination, 'missing');
    const projects = join(config, 'projects');
    await mkdir(join(projects, 'old'), { recursive: true });
    expect(await delivered('kept', cwd, config)).toBe('unreadable');
    await put(join(projects, 'old/session.jsonl'), line('kept'));
    expect(await delivered('kept', cwd, config)).toBe('found');
    expect(await delivered('absent', cwd, config)).toBe('not-found');
    await put(join(projects, 'other/session.jsonl'), line('kept'));
    expect(await delivered('kept', cwd, config)).toBe('unreadable');
    const current = join(projects, claudeSlug(cwd), 'session.jsonl');
    await put(current, 'invalid-json');
    expect(await delivered('kept', cwd, config)).toBe('unreadable');

    await writeFile(current, line('current'));
    for (let start = 0; start < 10_001; start += 500)
      await Promise.all(
        Array.from({ length: 500 }, (_, index) =>
          writeFile(join(projects, `padding-${start + index}`), ''),
        ),
      );
    expect(await delivered('current', cwd, config)).toBe('found');
    expect(await delivered('kept', cwd, config)).toBe('not-found');
    expect(
      await findClaudeCodeSessionTranscriptInProjectsDir(
        projects,
        'session.jsonl',
        cwd,
      ),
    ).toBe(current);
    await rm(current);
    expect(await delivered('current', cwd, config)).toBe('unreadable');
  });

  describe('with CLAUDE_CONFIG_DIR set', () => {
    const original = process.env.CLAUDE_CONFIG_DIR;
    afterEach(() => {
      jest.restoreAllMocks();
      if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = original;
    });

    it.each(['relative config ', ''])(
      'reads the literal value %j from the chat folder',
      async (value) => {
        process.env.CLAUDE_CONFIG_DIR = value;
        const transcript = await put(
          join(root, value, 'projects', claudeSlug(root), 'session.jsonl'),
          line('kept'),
        );
        expect(
          await resolveClaudeCodeSessionTranscriptPath('session', root),
        ).toBe(transcript);
        expect(await delivered('kept', root)).toBe('found');
      },
    );
  });
});
