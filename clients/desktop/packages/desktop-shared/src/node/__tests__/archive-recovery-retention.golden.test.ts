import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type * as ArchiveFilesystem from 'node:fs/promises';
import fsPromises, {
  chmod,
  link,
  lstat,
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
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as archiveDirectoryFlush from '@canopy/core-platform/directory-flush';
import * as archiveHostPlatform from '@canopy/core-platform/host-platform';
import { migrateInternalRoot } from '@canopy/core-runtime/node/internal-root-migration';
import * as archiveDurability from '@canopy/execution-engine/node/lib/atomic-file';
import canopy from '../../../../../brands/canopy/brand.json';
import {
  type ArchiveRecoveryPreparation,
  type ArchiveRecoveryReceipt,
  ArchiveRecoveryRefusedError,
  ArchiveRecoveryStore,
  archiveRecoveryDigest,
  inventoryArchiveRecoveryTree,
} from '../archive-recovery-store';
import { createInternalRootMigrationWorker } from '../internal-root-migration';
import { freezeInternalRootArchiveRecovery } from '../internal-root-migration/archive-recovery';
import { internalRootIdentity } from '../internal-root-migration/filesystem';
import { createInternalRootRelocationRepairs } from '../internal-root-migration/repairs';
import { desktopW5Durability } from '../w5-commit-log/durability';

const archiveFilesystem =
  jest.requireActual<typeof ArchiveFilesystem>('node:fs/promises');
const slotName = `${archiveRecoveryDigest(JSON.stringify(['ws', 'tree']))}.json`;
const createdAt = '2026-11-01T00:00:00.000Z';

let root: string;
let store: ArchiveRecoveryStore;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archive-hold-')));
  store = new ArchiveRecoveryStore(root);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const preparation = (
  change: Partial<ArchiveRecoveryPreparation> = {},
): ArchiveRecoveryPreparation => ({
  workspaceId: 'ws',
  worktreeId: 'tree',
  operationId: randomUUID(),
  action: 'release',
  revision: 'a'.repeat(64),
  createdAt,
  copies: [],
  repositories: [],
  sourceRecord: {},
  capture: 'none',
  ...change,
});

const archiveRecord = (operationId: string): Record<string, unknown> => ({
  version: 1,
  operationId,
  operation: 'worktree-archive',
  state: 'recovery-required',
  workspaceId: 'ws',
  worktreeId: 'tree',
  createdAt,
  directoryIdentity: '1:123:0',
  steps: [{ phase: 'git-capture', state: 'failed' }],
  ownedPaths: [],
});

const journalPath = (name: string, base = root): string =>
  join(base, 'w5/destructive-lifecycles', name);

async function writeJournals(
  record: Record<string, unknown>,
  names = [`${String(record.operationId)}.json`],
  base = root,
): Promise<
  Pick<ArchiveRecoveryPreparation, 'operationId' | 'copies' | 'sourceRecord'>
> {
  const contents = JSON.stringify(record);
  await mkdir(dirname(journalPath('any', base)), { recursive: true });
  for (const name of names) await writeFile(journalPath(name, base), contents);
  const digest = archiveRecoveryDigest(contents);
  return {
    operationId: String(record.operationId),
    copies: names.map((name) => ({ name, contents, digest })),
    sourceRecord: record,
  };
}

async function stage(
  input: ArchiveRecoveryPreparation,
  files: Record<string, string | Buffer> = { 'only-copy': 'unique' },
): Promise<string> {
  const staging = store.stagingPath(input);
  await mkdir(staging, { recursive: true });
  for (const [name, contents] of Object.entries(files))
    await writeFile(join(staging, name), contents);
  return staging;
}

const receiptPath = (receipt: ArchiveRecoveryReceipt, from = store): string =>
  join(from.directory(receipt), 'receipt.json');

async function save(
  receipt: ArchiveRecoveryReceipt,
  change: Partial<ArchiveRecoveryReceipt> = {},
  from = store,
): Promise<ArchiveRecoveryReceipt> {
  const saved = { ...receipt, ...change };
  await writeFile(receiptPath(saved, from), JSON.stringify(saved));
  return saved;
}

async function retain(
  receipt: ArchiveRecoveryReceipt,
  from = store,
): Promise<ArchiveRecoveryReceipt> {
  return from.resetStaging(await from.publishRetention(receipt));
}

const gone = (path: string): Promise<void> =>
  expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });

it('offers and admits a resolution without writing anything, then records exactly what was saved', async () => {
  const input = preparation();
  await expect(store.readOfferPreparation(input)).resolves.toEqual({
    existing: null,
  });
  expect((await store.readAdmittedPreparation(input)).receipt.staging).toBe(
    null,
  );
  const large = Buffer.from(
    Array.from({ length: 196_625 }, (_, index) => index % 251),
  );
  const files = { empty: Buffer.alloc(0), large };
  const staging = await stage(input, files);
  const { receipt, existing } = await store.readAdmittedPreparation(input);
  expect(existing).toBeNull();
  await gone(store.directory(input));
  expect(await store.prepare(input)).toEqual(receipt);
  expect(await store.read('ws', input.operationId)).toEqual(receipt);
  expect(receipt.staging?.entries).toEqual(
    Object.entries(files).map(([path, contents]) => ({
      path,
      kind: 'file',
      size: contents.length,
      digest: archiveRecoveryDigest(contents),
    })),
  );
  expect(await readFile(join(staging, 'large'))).toEqual(large);
});

it('refuses to prepare over a file that took the place of the saved folder', async () => {
  const input = preparation();
  const staging = store.stagingPath(input);
  await mkdir(dirname(staging), { recursive: true });
  await writeFile(staging, 'foreign occupant');
  await expect(store.readOfferPreparation(input)).rejects.toThrow('canonical');
  await expect(store.prepare(input)).rejects.toThrow('canonical');
  expect(await readFile(staging, 'utf8')).toBe('foreign occupant');
});

it.each(['added', 'swapped for a link'])(
  'refuses to resolve when a saved file is %s while the files are read',
  async (change) => {
    const input = preparation();
    const saved = join(await stage(input), 'only-copy');
    const access = fsPromises.access;
    let changed = false;
    jest.spyOn(fsPromises, 'access').mockImplementation(async (...args) => {
      await access(...args);
      if (changed || args[0] !== saved) return;
      changed = true;
      if (change === 'added') return writeFile(`${saved}-2`, 'late bytes');
      await rename(saved, join(root, 'moved'));
      await symlink(join(root, 'moved'), saved);
    });
    await expect(
      change === 'added'
        ? store.readOfferPreparation(input)
        : store.prepare(input),
    ).rejects.toThrow();
    expect(await store.read('ws', input.operationId)).toBeNull();
    expect(await readFile(saved, 'utf8')).toBe('unique');
  },
);

it.each([false, true])(
  'recovers from a crash that left a temporary receipt (published = %s)',
  async (published) => {
    const input = preparation();
    const directory = store.directory(input);
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, `.receipt.json.123.${randomUUID()}.tmp`);
    if (published)
      await link(receiptPath(await store.prepare(input)), temporary);
    else
      await writeFile(
        temporary,
        JSON.stringify({ ...input, stage: 'completed' }),
        { mode: 0o600 },
      );
    expect(await store.list('ws')).toHaveLength(published ? 1 : 0);
    await store.assertWorkspaceNormalizable('ws');
    await lstat(temporary);
    await store.normalize('ws', input.operationId);
    await store.normalize('ws', input.operationId);
    expect((await store.prepare(input)).stage).toBe('prepared');
    expect(await readdir(directory)).toEqual(['receipt.json']);
  },
);

it.each(['a linked receipt', 'an unknown file'])(
  'never tidies away %s',
  async (left) => {
    const receipt = await store.prepare(preparation());
    const directory = store.directory(receipt);
    if (left === 'an unknown file')
      await writeFile(join(directory, 'unknown'), 'not disposable');
    else await link(receiptPath(receipt), join(root, 'outside'));
    const before = await readdir(directory);
    for (const attempt of [
      (): Promise<unknown> => store.assertWorkspaceNormalizable('ws'),
      (): Promise<unknown> => store.normalize('ws', receipt.operationId),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(
        ArchiveRecoveryRefusedError,
      );
    expect(await readdir(directory)).toEqual(before);
  },
);

it('does not follow saved links, and reports a corrupt receipt instead of hiding it', async () => {
  const staging = await stage(preparation(), {});
  await symlink(join(root, 'missing-target'), join(staging, 'link'));
  expect((await inventoryArchiveRecoveryTree(staging))?.entries).toEqual([
    expect.objectContaining({ path: 'link', kind: 'symlink' }),
  ]);
  await expect(
    inventoryArchiveRecoveryTree(join(staging, 'link')),
  ).rejects.toThrow();
  const receipt = await store.prepare(preparation());
  await writeFile(receiptPath(receipt), '{}');
  await expect(store.list('ws')).rejects.toThrow();
});

async function cancelledArchive(
  proof: ((id: string) => Record<string, unknown>) | null,
  cancel = true,
): Promise<{
  receipt: ArchiveRecoveryReceipt;
  record: Record<string, unknown>;
}> {
  const record = archiveRecord(randomUUID());
  const source = await writeJournals(record);
  let receipt = await store.prepare(preparation(source));
  if (cancel) receipt = await store.cancel(receipt);
  await rm(journalPath(`${receipt.operationId}.json`));
  if (proof)
    await writeJournals({
      ...record,
      state: 'completed',
      steps: [{ phase: 'git-capture', state: 'done' }],
      ...proof(receipt.operationId),
    });
  return { receipt, record };
}

const supersedes = (id: string): Record<string, unknown> => ({
  operationId: randomUUID(),
  supersedesArchives: [id],
});
const discards = (id: string): Record<string, unknown> => ({
  operationId: randomUUID(),
  operation: 'worktree-delete',
  steps: [
    { phase: `discard:supersede:${id}`, state: 'done' },
    { phase: 'discard:retire-superseded', state: 'done' },
  ],
});

it.each<[string, boolean, ((id: string) => Record<string, unknown>) | null]>([
  ['the archive then finished', true, (): Record<string, unknown> => ({})],
  ['a later archive replaced it', true, supersedes],
  [
    'a later deletion replaced it',
    true,
    (id): { operation: string } => ({
      ...supersedes(id),
      operation: 'worktree-delete',
    }),
  ],
  [
    'a later archive replaced it on a remounted disk',
    process.platform === 'darwin',
    (id): { directoryIdentity: string } => ({
      ...supersedes(id),
      directoryIdentity: '2:123:0',
    }),
  ],
  [
    'another folder was archived later',
    false,
    (id): { directoryIdentity: string } => ({
      ...supersedes(id),
      directoryIdentity: '1:124:0',
    }),
  ],
  ['the task was discarded', true, discards],
  [
    'the discard has not finished',
    false,
    (id): { state: string } => ({
      ...discards(id),
      state: 'recovery-required',
    }),
  ],
  [
    'another folder was discarded',
    false,
    (id): { directoryIdentity: string } => ({
      ...discards(id),
      directoryIdentity: '1:123:1',
    }),
  ],
  ['nothing says so', false, null],
  [
    'the same operation became a deletion',
    false,
    (): { operation: string } => ({ operation: 'worktree-delete' }),
  ],
  [
    'only the project was deleted',
    false,
    (id): { operation: string } => ({
      ...supersedes(id),
      operation: 'workspace-delete',
    }),
  ],
])(
  'forgets a cancelled recovery only once it is settled: %s -> %s',
  async (_name, settled, proof) => {
    const { receipt } = await cancelledArchive(proof);
    await store.assertWorkspaceNormalizable('ws');
    expect(await store.read('ws', receipt.operationId)).toEqual(receipt);
    await store.normalizeWorkspace('ws');
    await store.normalizeWorkspace('ws');
    expect(await store.read('ws', receipt.operationId)).toEqual(
      settled ? null : receipt,
    );
    if (settled) return gone(store.directory(receipt));
    await expect(freezeInternalRootArchiveRecovery(root)).rejects.toMatchObject(
      { reason: 'repair-refused' },
    );
  },
);

it.each([
  'the original record is still there',
  'its own copies disagree',
  'it holds saved files',
  'it was never cancelled',
])('keeps a recovery when %s', async (reason) => {
  const { receipt, record } = await cancelledArchive(
    supersedes,
    reason !== 'it was never cancelled',
  );
  if (reason === 'the original record is still there')
    await writeJournals(record);
  if (reason === 'its own copies disagree') {
    const completed = { ...record, state: 'completed' };
    await writeJournals(completed);
    await writeJournals({ ...completed, steps: [] }, [slotName]);
  }
  if (reason === 'it holds saved files')
    await mkdir(store.payloadPath(receipt));
  await store.normalizeWorkspace('ws');
  expect(await store.read('ws', receipt.operationId)).toEqual(receipt);
});

it('finishes forgetting a settled recovery after a crash', async () => {
  const { receipt } = await cancelledArchive(() => ({}));
  const unlink = archiveFilesystem.unlink;
  const crash = jest
    .spyOn(archiveFilesystem, 'unlink')
    .mockImplementationOnce(async (path) => {
      await unlink(path);
      throw new Error('crashed');
    });
  await expect(store.normalizeWorkspace('ws')).rejects.toThrow('crashed');
  crash.mockRestore();
  await store.normalizeWorkspace('ws');
  await gone(store.directory(receipt));
});

it('refuses to move the data folder while a recovery is unfinished', async () => {
  const receipt = await store.prepare(preparation());
  for (const unfinished of [
    'prepared',
    'retention-intent',
    'retained',
    'reset-intent',
    'staging-reset',
    'withdrawal-intent',
    'withdrawn',
  ] as const) {
    await save(receipt, { stage: unfinished });
    await expect(freezeInternalRootArchiveRecovery(root)).rejects.toThrow(
      `unfinished receipt ${receipt.operationId} at ${unfinished}`,
    );
  }
});

const toleratesDeviceDrift =
  process.platform === 'darwin' ||
  (process.platform === 'linux' && statSync(tmpdir()).birthtimeMs !== 0);

const identityOf = async (path: string): Promise<string> => {
  const info = await lstat(path);
  return `${info.dev}:${info.ino}:${info.birthtimeMs}`;
};
const drift = (identity: string, field: number): string =>
  identity
    .split(':')
    .map((value, index) =>
      index === field ? `${BigInt(Math.trunc(Number(value))) + 1n}` : value,
    )
    .join(':');

it.each<[string, 'files' | 'repository', number, boolean]>([
  ['held files on a remounted disk', 'files', 0, toleratesDeviceDrift],
  ['held files whose folder was replaced', 'files', 1, false],
  ['held files whose folder was recreated', 'files', 2, false],
  ['a repository on a remounted disk', 'repository', 0, toleratesDeviceDrift],
  ['a repository that was replaced', 'repository', 1, false],
  ['a repository that was recreated', 'repository', 2, false],
])(
  'recognizes %s before moving or deleting anything',
  async (_name, changed, field, accepted) => {
    const commonDir = join(root, 'repository:with-colon');
    await mkdir(commonDir);
    const recorded = await identityOf(commonDir);
    const input = preparation({
      repositories: [
        {
          repoId: 'repo',
          referenceRepoPath: commonDir,
          commonDir,
          identity: `${commonDir}:${changed === 'files' ? recorded : drift(recorded, field)}`,
          refs: [{ name: 'refs/app/tree', objectId: 'a'.repeat(40) }],
        },
      ],
    });
    await stage(input);
    let receipt = await retain(await store.prepare(input));
    const { staging } = receipt;
    receipt = await save(receipt, {
      stage: 'completed',
      ...(staging &&
        changed === 'files' && {
          staging: { ...staging, identity: drift(staging.identity, field) },
        }),
    });
    const move = expect(freezeInternalRootArchiveRecovery(root));
    if (accepted) await move.resolves.toEqual(expect.any(String));
    else await move.rejects.toMatchObject({ reason: 'repair-refused' });
    if (changed === 'files') {
      const deletion = expect(store.beginDeletion(receipt));
      if (accepted) await deletion.resolves.toBeDefined();
      else await deletion.rejects.toThrow('Retained payload changed.');
    }
    expect(
      await readFile(join(store.payloadPath(receipt), 'only-copy'), 'utf8'),
    ).toBe('unique');
  },
);

it('deletes held files only while they are exactly what was saved, and resumes a partial deletion', async () => {
  const input = preparation();
  await stage(input, { a: 'original', b: 'two' });
  let receipt = await retain(await store.prepare(input));
  receipt = await save(receipt, { stage: 'completed' });
  const saved = join(store.payloadPath(receipt), 'a');
  const open = fsPromises.open;
  const fault = jest
    .spyOn(fsPromises, 'open')
    .mockImplementation(async (...args) => {
      const file = await open(...args);
      if (args[0] === saved)
        jest
          .spyOn(file, 'read')
          .mockRejectedValueOnce(new Error('Injected payload read'));
      return file;
    });
  await expect(store.beginDeletion(receipt)).rejects.toThrow('Injected');
  fault.mockRestore();
  await writeFile(saved, 'replaced');
  await expect(store.beginDeletion(receipt)).rejects.toThrow(
    'Retained payload changed.',
  );
  expect(await store.read('ws', input.operationId)).toEqual(receipt);
  expect(await readFile(saved, 'utf8')).toBe('replaced');
  await writeFile(saved, 'original');
  await expect(store.deletePayload(receipt)).rejects.toThrow('intent');
  receipt = await store.beginDeletion(receipt);
  await rm(saved);
  receipt = await new ArchiveRecoveryStore(root).deletePayload(receipt);
  await gone(store.payloadPath(receipt));
  expect((await store.read('ws', input.operationId))?.retention).toBe(
    'deleted',
  );
});

it('cancels only while nothing has moved, and keeps a newer record in the same place', async () => {
  const record = archiveRecord(randomUUID());
  const input = preparation(await writeJournals(record));
  const name = `${input.operationId}.json`;
  const original = JSON.stringify(record);
  const staging = await stage(input);
  let receipt = await store.prepare(input);
  await rm(journalPath(name));
  await expect(store.cancel(receipt)).rejects.toThrow();
  await writeFile(journalPath(name), original);
  receipt = await store.cancel(receipt);
  expect(receipt.cancelled).toBe(true);
  expect(await readFile(journalPath(name), 'utf8')).toBe(original);
  expect(await readFile(join(staging, 'only-copy'), 'utf8')).toBe('unique');
  receipt = await store.publishRetention(await store.restartCancelled(receipt));
  receipt = await store.writeStage(receipt, 'reset-intent');
  await rename(staging, store.payloadPath(receipt));
  expect((await store.inspect(receipt)).reset).toBe('performed');
  await expect(store.cancel(receipt)).rejects.toThrow();
  receipt = await store.resetStaging(receipt);
  receipt = await store.writeStage(receipt, 'withdrawal-intent');
  const retired = join(store.directory(receipt), 'journals');
  await mkdir(retired);
  await rename(journalPath(name), join(retired, name));
  const newer = JSON.stringify({ ...record, operationId: randomUUID() });
  await writeFile(journalPath(name), newer);
  receipt = await store.withdrawJournals(receipt);
  expect(receipt.stage).toBe('withdrawn');
  expect(await readFile(journalPath(name), 'utf8')).toBe(newer);
  await rm(store.payloadPath(receipt), { recursive: true });
  expect((await store.writeStage(receipt, 'completed')).stage).toBe(
    'completed',
  );
});

it.each(['old', 'new'])(
  'moves saved files out of the reusable place and resumes after a crash before their %s folder is flushed',
  async (folder) => {
    const input = preparation();
    const staging = await stage(input);
    const receipt = await store.publishRetention(await store.prepare(input));
    const unflushed = dirname(
      folder === 'old' ? staging : store.payloadPath(receipt),
    );
    const flush = archiveDurability.syncDirectory;
    const crash = jest
      .spyOn(archiveDurability, 'syncDirectory')
      .mockImplementation((path) =>
        path === unflushed ? Promise.reject(new Error('crashed')) : flush(path),
      );
    await expect(store.resetStaging(receipt)).rejects.toThrow('crashed');
    crash.mockRestore();
    const [interrupted] = await store.list('ws');
    if (!interrupted) throw new Error('Missing reset intent');
    expect(interrupted.stage).toBe('reset-intent');
    const resumed = await store.resetStaging(interrupted);
    expect(resumed.stage).toBe('staging-reset');
    expect(
      await readFile(join(store.payloadPath(resumed), 'only-copy'), 'utf8'),
    ).toBe('unique');
    await gone(staging);
  },
);

it('never treats missing saved files as moved, nor moves replaced ones', async () => {
  const input = preparation();
  const staging = await stage(input);
  const receipt = await store.publishRetention(await store.prepare(input));
  await rm(staging, { recursive: true });
  await expect(store.resetStaging(receipt)).rejects.toThrow();
  await stage(input, { 'only-copy': 'replacement' });
  await expect(store.resetStaging(receipt)).rejects.toThrow();
  expect(await readFile(join(staging, 'only-copy'), 'utf8')).toBe(
    'replacement',
  );
});

it('retires every copy of the record after a crash, but none once a newer one took a place', async () => {
  const record = archiveRecord(randomUUID());
  const own = `${String(record.operationId)}.json`;
  const input = preparation(await writeJournals(record, [slotName, own]));
  let receipt = await retain(await store.prepare(input));
  receipt = await store.writeStage(receipt, 'withdrawal-intent');
  const newer = JSON.stringify({ ...record, operationId: randomUUID() });
  await writeFile(journalPath(slotName), newer);
  await expect(store.withdrawJournals(receipt)).rejects.toThrow();
  expect(await readFile(journalPath(slotName), 'utf8')).toBe(newer);
  expect(await readFile(journalPath(own), 'utf8')).toBe(JSON.stringify(record));
  const retired = join(store.directory(receipt), 'journals');
  await writeJournals(record, [slotName]);
  await rename(journalPath(slotName), join(retired, slotName));
  receipt = await new ArchiveRecoveryStore(root).withdrawJournals(receipt);
  expect(receipt.stage).toBe('withdrawn');
  expect((await readdir(retired)).sort()).toEqual([slotName, own].sort());
  await gone(journalPath(own));
});

describe('moving the data folder', () => {
  let nativeBuild: string | undefined;
  let ownedChildPath: string | undefined;
  beforeAll(async () => {
    if (process.platform !== 'linux') return;
    nativeBuild = await mkdtemp(join(tmpdir(), 'migration-native-'));
    ownedChildPath = join(nativeBuild, 'core-owned-child.node');
    execFileSync(
      process.execPath,
      [resolve('scripts/build-owned-child.mjs'), '--out', ownedChildPath],
      { stdio: 'pipe' },
    );
  }, 60_000);
  afterAll(async () => {
    if (nativeBuild) await rm(nativeBuild, { recursive: true, force: true });
  });

  const priorHome = process.env.HOME;
  let identity: ReturnType<typeof internalRootIdentity>;
  let source: ArchiveRecoveryStore;
  let objectId: string;
  const ref = 'refs/app/archived-containers/ws/tree/repo';
  const repairs = createInternalRootRelocationRepairs({
    durability: desktopW5Durability,
  });
  const git = (repo: string, ...args: string[]): string =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  const createRepository = async (path: string): Promise<void> => {
    await mkdir(path);
    git(path, 'init', '-q', '-b', 'main');
    git(path, 'config', 'user.name', 'Fixture');
    git(path, 'config', 'user.email', 'fixture@example.invalid');
    git(path, 'commit', '--allow-empty', '-m', 'seed');
  };
  const sourceRepo = (): string => join(identity.source, 'repository');

  beforeEach(async () => {
    process.env.HOME = root;
    identity = internalRootIdentity(root, canopy);
    source = new ArchiveRecoveryStore(identity.source);
    store = source;
    await mkdir(identity.source, { recursive: true, mode: 0o700 });
    await mkdir(join(identity.source, 'workspaces/ws'), { recursive: true });
    await createRepository(sourceRepo());
    objectId = git(sourceRepo(), 'rev-parse', 'HEAD');
    git(sourceRepo(), 'update-ref', ref, objectId);
  });
  afterEach(() => {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
  });

  async function prepareHold({
    names = [slotName],
    checkout,
    staged = true,
    refs = true,
  }: {
    names?: string[];
    checkout?: string;
    staged?: boolean;
    refs?: boolean;
  } = {}): Promise<ArchiveRecoveryReceipt> {
    const operationId = randomUUID();
    const commonDir = join(sourceRepo(), '.git');
    const record = {
      ...archiveRecord(operationId),
      steps: [],
      directoryIdentity: await identityOf(
        join(identity.source, 'workspaces/ws'),
      ),
      ownedPaths: checkout
        ? [{ path: checkout, identity: await identityOf(checkout) }]
        : [],
    };
    const input = preparation({
      ...(await writeJournals(
        record,
        [`${operationId}.json`, ...names].sort(),
        identity.source,
      )),
      action: checkout ? 'keep-worktree' : 'release',
      capture: 'partial',
      repositories: [
        {
          repoId: 'repo',
          referenceRepoPath: sourceRepo(),
          commonDir,
          identity: `${commonDir}:${await identityOf(commonDir)}`,
          refs: refs ? [{ name: ref, objectId }] : [],
        },
      ],
    });
    if (staged) await stage(input);
    return source.prepare(input);
  }

  const complete = async (
    receipt: ArchiveRecoveryReceipt,
    from: ArchiveRecoveryStore,
  ): Promise<ArchiveRecoveryReceipt> =>
    from.writeStage(
      await from.withdrawJournals(await retain(receipt, from)),
      'completed',
    );
  const migrate = (
    change: Partial<typeof repairs> = {},
  ): ReturnType<typeof migrateInternalRoot> =>
    migrateInternalRoot(
      createInternalRootMigrationWorker({
        ownedChildPath,
        recoverW5: () => Promise.resolve(),
        proveCold: () => Promise.resolve(),
      }),
      identity,
      { apply: true, declareInternal: true },
      { ...repairs, ...change },
    );
  const migrateThroughCrash = async (): Promise<ArchiveRecoveryStore> => {
    await expect(
      migrate({
        qualifyPublished: async (context) => {
          await repairs.qualifyPublished(context);
          throw new Error('interrupted after publication');
        },
      }),
    ).rejects.toThrow('interrupted after publication');
    expect(await migrate()).toMatchObject({ kind: 'complete' });
    return new ArchiveRecoveryStore(identity.destination);
  };
  const readHold = async (
    from: ArchiveRecoveryStore,
    { operationId }: ArchiveRecoveryReceipt,
  ): Promise<ArchiveRecoveryReceipt> => {
    const hold = await from.read('ws', operationId);
    if (!hold) throw new Error('Missing hold');
    return hold;
  };
  const expectSourceKept = async (saved: string): Promise<void> => {
    expect(await readFile(join(saved, 'only-copy'), 'utf8')).toBe('unique');
    expect(git(sourceRepo(), 'rev-parse', ref)).toBe(objectId);
  };

  it.each(['complete', 'partly deleted', 'deleted'])(
    'carries a held recovery that is %s to the new folder through a crash',
    async (state) => {
      let receipt = await complete(await prepareHold({ names: [] }), source);
      const deleting = state.endsWith('deleted');
      if (deleting) {
        receipt = await source.beginDeletion(receipt);
        git(sourceRepo(), 'update-ref', '-d', ref, objectId);
        await rm(join(source.payloadPath(receipt), 'only-copy'));
      }
      if (state === 'deleted') receipt = await source.deletePayload(receipt);
      const moved = await migrateThroughCrash();
      let hold = await readHold(moved, receipt);
      const movedRepo = join(identity.destination, 'repository');
      expect(hold.repositories[0]).toMatchObject({
        commonDir: join(state === 'deleted' ? sourceRepo() : movedRepo, '.git'),
        refs: [{ name: ref, objectId }],
      });
      const [copy] = receipt.copies;
      expect(
        await readFile(
          join(moved.directory(hold), 'journals', copy?.name ?? ''),
          'utf8',
        ),
      ).toBe(copy?.contents);
      if (deleting) {
        await gone(join(moved.payloadPath(hold), 'only-copy'));
        expect(git(movedRepo, 'for-each-ref', ref)).toBe('');
      } else {
        expect(
          await readFile(join(moved.payloadPath(hold), 'only-copy'), 'utf8'),
        ).toBe('unique');
        expect(git(movedRepo, 'rev-parse', ref)).toBe(objectId);
      }
      hold = await moved.deletePayload(await moved.beginDeletion(hold));
      expect(hold.retention).toBe('deleted');
      if (!deleting) await expectSourceKept(source.payloadPath(receipt));
    },
    30_000,
  );

  it('refuses to move when another repository takes the place of the recorded one', async () => {
    const receipt = await complete(await prepareHold({ names: [] }), source);
    const other = join(root, 'other-repository');
    const stale = await save(receipt, {
      repositories: receipt.repositories.map((repository) => ({
        ...repository,
        referenceRepoPath: other,
      })),
    });
    await expect(
      migrate({
        prepare: async (context) => {
          const plan = await repairs.prepare(context);
          await createRepository(other);
          return plan;
        },
      }),
    ).rejects.toThrow('reference repository common directory mismatch');
    await gone(identity.destination);
    expect(await readHold(source, receipt)).toEqual(stale);
    await expectSourceKept(source.payloadPath(receipt));
  }, 30_000);

  it.each(['with its checkout', 'without files or commits'])(
    'carries a cancelled recovery %s so it can be started again',
    async (shape) => {
      const checkout = join(identity.source, 'workspaces/ws/worktrees/tree');
      const kept = shape === 'with its checkout';
      if (kept) await mkdir(checkout, { recursive: true });
      const prepared = await prepareHold({
        ...(kept && { checkout }),
        refs: kept,
        staged: kept,
      });
      const receipt = await source.cancel(
        kept ? prepared : await source.publishRetention(prepared),
      );
      const moved = await migrateThroughCrash();
      let hold = await readHold(moved, receipt);
      expect(hold.staging).toEqual(
        await inventoryArchiveRecoveryTree(moved.stagingPath(hold)),
      );
      const commonDir = join(identity.destination, 'repository/.git');
      expect(hold.repositories[0]?.identity).toBe(
        `${commonDir}:${await identityOf(commonDir)}`,
      );
      const review = createHash('sha256');
      for (const copy of hold.copies) {
        const journal = await readFile(
          journalPath(copy.name, identity.destination),
          'utf8',
        );
        expect(copy).toEqual({
          name: copy.name,
          contents: journal,
          digest: archiveRecoveryDigest(journal),
        });
        expect(hold.sourceRecord).toEqual(JSON.parse(journal));
        review.update(`${copy.name}\0${journal}\0`);
      }
      expect(hold.revision).toBe(review.digest('hex'));
      if (kept) {
        const path = join(identity.destination, 'workspaces/ws/worktrees/tree');
        expect(hold.sourceRecord.ownedPaths).toEqual([
          { path, identity: await identityOf(path) },
        ]);
      }
      hold = await complete(await moved.restartCancelled(hold), moved);
      if (!receipt.staging) return gone(moved.payloadPath(hold));
      expect(
        await readFile(join(moved.payloadPath(hold), 'only-copy'), 'utf8'),
      ).toBe('unique');
      await expectSourceKept(source.stagingPath(receipt));
    },
    30_000,
  );

  it.each(['files', 'record'])(
    'refuses to publish the new folder when a cancelled recovery’s copied %s changed',
    async (changed) => {
      const receipt = await source.cancel(await prepareHold());
      const files = changed === 'files';
      await expect(
        migrate({
          repair: async (context) => {
            const result = await repairs.repair(context);
            const copied = new ArchiveRecoveryStore(context.workingRoot);
            const path = files
              ? join(copied.stagingPath(receipt), 'only-copy')
              : journalPath(slotName, context.workingRoot);
            await writeFile(path, `${await readFile(path, 'utf8')}\n`);
            return result;
          },
        }),
      ).rejects.toThrow(
        files
          ? 'changed cancelled staging'
          : 'changed copied cancelled journal',
      );
      await gone(identity.destination);
      expect(await readHold(source, receipt)).toEqual(receipt);
      await expectSourceKept(source.stagingPath(receipt));
    },
    30_000,
  );

  it('carries the tombstone of a deleted project', async () => {
    let receipt = await retain(await prepareHold());
    const [first, second] = receipt.copies;
    if (!first || !second) throw new Error('Missing copies');
    const journals = join(source.directory(receipt), 'journals');
    await mkdir(journals);
    await rename(
      journalPath(first.name, identity.source),
      join(journals, first.name),
    );
    await rm(journalPath(second.name, identity.source));
    await expect(source.withdrawJournals(receipt)).rejects.toThrow();
    receipt = await source.beginProjectDeletionDiscard(
      await readHold(source, receipt),
    );
    git(sourceRepo(), 'update-ref', '-d', ref, objectId);
    receipt = await source.deletePayload(receipt);
    const moved = await migrateThroughCrash();
    const hold = await readHold(moved, receipt);
    expect(hold).toEqual(receipt);
    expect((await moved.inspect(hold)).classification).toMatchObject({
      disposition: 'deleted',
      payloadRule: 'absent',
    });
  }, 30_000);
});

it.each([false, true])(
  'keeps a read-only saved file read-only on Windows (disk failure = %s)',
  async (failing) => {
    const input = preparation();
    const readOnly = join(await stage(input), 'reference.md');
    await writeFile(readOnly, 'kept as it was');
    await chmod(readOnly, 0o444);
    const receipt = await store.prepare(input);
    const hostOs = archiveHostPlatform.hostOperatingSystem;
    const syncTree = archiveDurability.syncTreeDurably;
    const system = jest.spyOn(archiveHostPlatform, 'hostOperatingSystem');
    jest
      .spyOn(archiveDirectoryFlush, 'flushDirectory')
      .mockResolvedValue('flushed');
    jest
      .spyOn(archiveDurability, 'syncTreeDurably')
      .mockImplementation(async (tree) => {
        system.mockReturnValue('win32');
        await syncTree(tree).finally(() => system.mockImplementation(hostOs));
      });
    const flushed: string[] = [];
    const open = archiveFilesystem.open;
    jest
      .spyOn(archiveFilesystem, 'open')
      .mockImplementation(async (...args) => {
        const handle = await open(...args);
        jest.spyOn(handle, 'sync').mockImplementation(() => {
          flushed.push(String(args[0]));
          return failing && args[0] === readOnly
            ? Promise.reject(new Error('disk failure'))
            : Promise.resolve();
        });
        return handle;
      });
    const publish = expect(store.publishRetention(receipt));
    if (failing) await publish.rejects.toThrow('disk failure');
    else await publish.resolves.toBeDefined();
    expect(flushed.filter((path) => path === readOnly)).toHaveLength(1);
    expect((await lstat(readOnly)).mode & 0o777).toBe(0o444);
    expect((await store.list('ws'))[0]?.stage).toBe(
      failing ? 'retention-intent' : 'retained',
    );
  },
);
