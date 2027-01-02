import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';

import {
  createNamespaceBackupRecord,
  namespaceBackupPathError,
  type NamespaceBackupRecord,
} from '../../../storage/backup-record';
import {
  backupRecordReference,
  storageRecordsFolder,
  type OwnerFlipRecordRead,
} from '../../../storage/owner-records';
import { STORAGE_OWNERSHIP } from '../../../storage/storage-ownership.generated';
import type {
  StorageOwnershipRow,
  StorageTransitionOwner,
} from '../../../storage/writer-authority';
import {
  FileSetBackupError,
  copyFileSet,
  fileSetDigest,
  fileSetManifest,
  isOccupied,
  resolveInsideDataRoot,
  syncFile,
  whenMissing,
  type FileSetManifest,
} from '../../file-set-backup';
import {
  persistNamespaceBackupRecord,
  readOwnerFlipRecord,
  writeOwnerFlipRecord,
} from '../../storage-records';
import {
  PIPELINE_DEFINITIONS_BACKUP_MEMBERS,
  type PipelineDefinitionsBackupMember,
} from './definitions-backup-members';
import { INTENT_FILE } from './install-journal';

export { PIPELINE_DEFINITIONS_BACKUP_MEMBERS };

export const PIPELINE_DEFINITIONS_ROLLBACK_MIGRATION =
  'restorePipelineDefinitionsBackup';

const INSTALL_INTENTS_DIR = 'pipeline-install-intents';
const COPY_NAME = 'data';
const STAGING_PREFIX = '.pipeline-definitions-restore-';
const RESTORE_JOURNAL = 'restore-journal.json';
const WRITER_LOCK_DIR = 'locks/pipeline-definitions';
const WRITER_LOCK_MAX_WAIT_MS = 5_000;
const WRITER_LOCK_TIMEOUT = 'The workflow definitions are being written.';

export interface PipelineDefinitionsWriterLock {
  ensurePrivateLockDirectory(directory: string): Promise<void>;
  withOwnerLockFile<T>(
    lockPath: string,
    operation: () => Promise<T>,
    options: {
      readonly maxWaitMs: number;
      readonly timeoutMessage: string;
    },
  ): Promise<T>;
}

interface FamilyOptions {
  readonly dataRoot: string;
  readonly isOutsideCheckouts: (dataRootRelativePath: string) => boolean;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  readonly flushRequiresWriteHandle: boolean;
  readonly quiesce: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly lock: PipelineDefinitionsWriterLock;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly clock?: () => number;
}

export interface PipelineDefinitionsBackupOptions extends FamilyOptions {
  readonly backupPath: string;
}

export interface PipelineDefinitionsNewerLoss {
  readonly backupPath: string;
  readonly rows: readonly string[];
}

export interface PipelineDefinitionsRestoreOptions extends FamilyOptions {
  readonly acceptNewerLoss?: {
    readonly confirmedBy: 'person';
    readonly log: (loss: PipelineDefinitionsNewerLoss) => void;
  };
  readonly owner?: StorageTransitionOwner;
}

export interface PipelineDefinitionsRestoreResult {
  readonly restored: readonly string[];
  readonly unchanged: readonly string[];
  readonly setAside: readonly string[];
}

interface RowPlan {
  readonly member: PipelineDefinitionsBackupMember;
  readonly copy: string;
  readonly manifest: FileSetManifest;
  readonly resume?: {
    readonly aside: string;
    readonly placed: readonly string[];
  };
}

interface RowProgress {
  started(namespaceId: string, aside: string): Promise<void>;
  placing(namespaceId: string, name: string): Promise<void>;
  asideAdded(namespaceId: string, aside: string): Promise<void>;
  finished(namespaceId: string): Promise<void>;
}

async function freshAside(
  root: string,
  path: string,
  clock: () => number,
): Promise<string> {
  const base = `${path}.pre-restore-${String(clock())}`;
  let aside = base;
  for (let n = 1; await isOccupied(hostPath(root, aside)); n += 1)
    aside = `${base}-${String(n)}`;
  return aside;
}

function unverified(message: string): FileSetBackupError {
  return new FileSetBackupError('BACKUP_UNVERIFIED', message);
}

type Flush = (folder: string) => Promise<void>;

function confirmedFlush(syncDirectory: FamilyOptions['syncDirectory']): Flush {
  return async (folder) => {
    if ((await syncDirectory(folder)) !== 'flushed')
      throw unverified('A folder flush was not confirmed.');
  };
}

async function isFolder(path: string): Promise<boolean> {
  return (
    (await lstat(path).catch(whenMissing(undefined)))?.isDirectory() === true
  );
}

function hostPath(root: string, relative: string): string {
  return join(root, ...relative.split(posix.sep));
}

interface Move {
  readonly from?: string;
  readonly to: string;
  readonly created?: string;
}

function flushOrder(moves: readonly Move[]): string[] {
  const folders = new Set<string>();
  const edges: (readonly [earlier: string, then: string])[] = [];
  for (const { from, to, created } of moves) {
    folders.add(to);
    if (from !== undefined && from !== to) edges.push([to, from]);
    if (created !== undefined) edges.push([dirname(created), created]);
    for (const folder of [from, created && dirname(created)])
      if (folder !== undefined) folders.add(folder);
  }
  const order: string[] = [];
  while (order.length < folders.size) {
    const next = [...folders].find(
      (folder) =>
        !order.includes(folder) &&
        edges.every(
          ([earlier, then]) => then !== folder || order.includes(earlier),
        ),
    );
    if (next === undefined)
      throw unverified('The restore has no safe order to flush its moves.');
    order.push(next);
  }
  return order;
}

interface MovePlan {
  record(...moves: readonly Move[]): void;
  flush(): Promise<void>;
}

function movePlan(flush: Flush): MovePlan {
  const pending: Move[] = [];
  return {
    record: (...moves) => {
      pending.push(...moves);
    },
    flush: async () => {
      for (const folder of flushOrder(pending))
        if (await isFolder(folder)) await flush(folder);
      pending.length = 0;
    },
  };
}

function rowMoves(
  root: string,
  member: PipelineDefinitionsBackupMember,
  asides: readonly string[],
  staging: string | undefined,
): Move[] {
  const live = hostPath(root, member.path);
  if (member.kind === 'file')
    return [{ from: staging && hostPath(root, staging), to: dirname(live) }];
  const moves: Move[] = [{ to: live, created: live }];
  for (const aside of asides) {
    const path = hostPath(root, aside);
    moves.push({ from: live, to: path, created: path });
  }
  if (staging !== undefined)
    moves.push({
      from: hostPath(root, `${staging}/${member.namespaceId}`),
      to: live,
    });
  return moves;
}

function isEmpty(manifest: FileSetManifest): boolean {
  return (
    manifest.kind === 'absent' ||
    (manifest.kind === 'directory' &&
      manifest.directories.length === 0 &&
      manifest.files.length === 0)
  );
}

function holdsBackup(
  member: PipelineDefinitionsBackupMember,
  current: FileSetManifest,
  backup: FileSetManifest,
): boolean {
  return (
    fileSetDigest(current) === fileSetDigest(backup) ||
    (member.kind === 'directory' && isEmpty(current) && isEmpty(backup))
  );
}

const RETURNABLE: readonly StorageTransitionOwner[] = ['legacy', 'daemon'];

interface OwnerReturn {
  readonly from: StorageTransitionOwner;
  readonly owner: StorageTransitionOwner;
  readonly workPackage: string;
}

function ownerRefused(namespaceId: string, why: string): FileSetBackupError {
  return new FileSetBackupError(
    'OWNER_RECORD',
    `The ${namespaceId} owner record ${why}. Nothing was restored.`,
  );
}

function ownerReturn(
  namespaceId: string,
  read: OwnerFlipRecordRead,
  thisBackup: string,
  owner: StorageTransitionOwner | undefined,
): OwnerReturn | 'returned' | undefined {
  if (read.kind === 'absent') return undefined;
  if (read.kind === 'unreadable')
    throw ownerRefused(namespaceId, `can't be read (${read.reason})`);
  const { fromOwner, toOwner, workPackage, backupRecord } = read.record;
  if (owner === undefined)
    throw ownerRefused(
      namespaceId,
      `names ${toOwner}; name the owner to return the row to`,
    );
  if (!RETURNABLE.includes(owner))
    throw ownerRefused(namespaceId, `can't be returned to ${owner}`);
  const ours = backupRecord === thisBackup;
  if (toOwner === owner)
    return ours && fromOwner === 'offline' ? 'returned' : undefined;
  if (toOwner === 'offline' && ours && RETURNABLE.includes(fromOwner))
    return { from: fromOwner, owner, workPackage };
  if (RETURNABLE.includes(toOwner))
    return { from: toOwner, owner, workPackage };
  throw ownerRefused(
    namespaceId,
    `names ${toOwner}, which a restore doesn't return from`,
  );
}

function assertRequiredBeforeFlip(rows: readonly StorageOwnershipRow[]): void {
  for (const member of PIPELINE_DEFINITIONS_BACKUP_MEMBERS) {
    const row = rows.find((candidate) => candidate.id === member.namespaceId);
    if (
      row?.backupPolicy !== 'required_before_flip' ||
      row.backupShape !== 'namespace_backup'
    )
      throw new FileSetBackupError(
        'NOT_REQUIRED_BEFORE_FLIP',
        `${member.namespaceId} is not a required_before_flip namespace_backup row.`,
      );
  }
}

async function assertNoInstallInFlight(root: string): Promise<void> {
  const names = await readdir(join(root, INSTALL_INTENTS_DIR)).catch(
    whenMissing<string[]>([]),
  );
  if (names.some((name) => INTENT_FILE.test(name)))
    throw new FileSetBackupError(
      'NOT_QUIESCED',
      'A workflow install is still in flight.',
    );
}

async function underWriterLock<T>(
  options: Pick<FamilyOptions, 'dataRoot' | 'lock'>,
  operation: () => Promise<T>,
): Promise<T> {
  const directory = hostPath(options.dataRoot, WRITER_LOCK_DIR);
  await options.lock.ensurePrivateLockDirectory(directory);
  try {
    return await options.lock.withOwnerLockFile(
      join(directory, 'writer.lock'),
      operation,
      {
        maxWaitMs: WRITER_LOCK_MAX_WAIT_MS,
        timeoutMessage: WRITER_LOCK_TIMEOUT,
      },
    );
  } catch (error) {
    if (error instanceof Error && error.message === WRITER_LOCK_TIMEOUT)
      throw new FileSetBackupError('NOT_QUIESCED', WRITER_LOCK_TIMEOUT);
    throw error;
  }
}

async function ownEntries(
  live: string,
  member: PipelineDefinitionsBackupMember,
): Promise<string[]> {
  const names = await readdir(live).catch(whenMissing<string[]>([]));
  return names.filter((name) => !member.exclude.includes(name)).sort();
}

async function putInPlace(
  root: string,
  plans: readonly RowPlan[],
  options: Pick<
    FamilyOptions,
    'syncDirectory' | 'flushRequiresWriteHandle' | 'clock'
  >,
  restore?: {
    readonly progress: RowProgress;
    readonly staging: string;
    readonly moves: MovePlan;
  },
): Promise<void> {
  const clock = options.clock ?? Date.now;
  const flush = confirmedFlush(options.syncDirectory);
  const staging = hostPath(
    root,
    restore?.staging ?? `${STAGING_PREFIX}${randomUUID()}`,
  );
  const moves = restore?.moves ?? movePlan(flush);
  const flushDirty = (): Promise<void> => moves.flush();
  const journal = async (step: () => Promise<void>): Promise<void> => {
    await flushDirty();
    await step();
  };
  const move = async (from: string, to: string): Promise<void> => {
    await rename(from, to);
    moves.record({ from: dirname(from), to: dirname(to) });
  };
  const makeFolder = async (folder: string): Promise<void> => {
    await mkdir(folder, { recursive: true });
    moves.record({ to: dirname(folder), created: folder });
  };
  const removeFolder = async (folder: string): Promise<void> => {
    await rmdir(folder);
    moves.record({ to: dirname(folder) });
  };
  await mkdir(staging);
  if (restore !== undefined) await flush(dirname(staging));
  try {
    for (const { member, copy, manifest, resume } of plans) {
      const live = hostPath(root, member.path);
      const staged = join(staging, member.namespaceId);
      const folders = await copyFileSet(
        copy,
        staged,
        manifest,
        options.flushRequiresWriteHandle,
      );
      if (
        fileSetDigest(await fileSetManifest(staged)) !== fileSetDigest(manifest)
      )
        throw unverified('The staged copy does not match its backup.');
      for (const folder of folders) await flush(folder);
      const placed = new Set(resume?.placed ?? []);
      const aside =
        resume?.aside ?? (await freshAside(root, member.path, clock));
      const asidePath = hostPath(root, aside);
      await journal(async () => {
        await restore?.progress.started(member.namespaceId, aside);
      });
      const place = async (
        from: string,
        to: string,
        name: string,
      ): Promise<void> => {
        await journal(async () => {
          await restore?.progress.placing(member.namespaceId, name);
        });
        await move(from, to);
      };
      if (member.kind === 'file') {
        if (!placed.has('') && (await isOccupied(live)))
          await move(live, asidePath);
        if (manifest.kind !== 'absent' && !(await isOccupied(live)))
          await place(staged, live, '');
      } else {
        const occupant = await lstat(live).catch(whenMissing(undefined));
        if (occupant !== undefined && !occupant.isDirectory())
          await move(live, asidePath);
        const current = (await ownEntries(live, member))
          .filter((name) => !placed.has(name))
          .sort((a, b) =>
            a === member.commitLast ? -1 : b === member.commitLast ? 1 : 0,
          );
        if (current.length > 0) {
          await makeFolder(asidePath);
          let extra: string | undefined;
          for (const name of current) {
            let target = asidePath;
            if (
              resume !== undefined &&
              (await isOccupied(join(asidePath, name)))
            ) {
              if (extra === undefined) {
                const added = await freshAside(root, member.path, clock);
                await makeFolder(hostPath(root, added));
                await journal(async () => {
                  await restore?.progress.asideAdded(member.namespaceId, added);
                });
                extra = added;
              }
              target = hostPath(root, extra);
            }
            await move(join(live, name), join(target, name));
            if (name === member.commitLast) await flushDirty();
          }
          await flushDirty();
        }
        if (manifest.kind === 'directory') {
          await makeFolder(live);
          const incoming = (await readdir(staged)).sort((a, b) =>
            a === member.commitLast ? 1 : b === member.commitLast ? -1 : 0,
          );
          for (const name of incoming) {
            if (placed.has(name) && (await isOccupied(join(live, name))))
              continue;
            if (name === member.commitLast) await flush(live);
            await place(join(staged, name), join(live, name), name);
          }
        } else if (
          (await readdir(live).catch(whenMissing(undefined)))?.length === 0
        )
          await removeFolder(live);
      }
      if (await isFolder(live)) await flush(live);
      await flush(dirname(live));
      if (
        !holdsBackup(
          member,
          await fileSetManifest(live, member.exclude),
          manifest,
        )
      )
        throw unverified(
          `The restored ${member.namespaceId} does not match its backup.`,
        );
      await journal(async () => {
        await restore?.progress.finished(member.namespaceId);
      });
    }
  } finally {
    if (restore === undefined)
      await rm(staging, { recursive: true, force: true });
  }
}

export async function backupPipelineDefinitions(
  options: PipelineDefinitionsBackupOptions,
): Promise<readonly NamespaceBackupRecord[]> {
  const clock = options.clock ?? Date.now;
  const flush = confirmedFlush(options.syncDirectory);
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  assertRequiredBeforeFlip(rows);
  const recordPath = (member: PipelineDefinitionsBackupMember): string =>
    `${options.backupPath}/${member.namespaceId}`;
  for (const path of [
    options.backupPath,
    ...PIPELINE_DEFINITIONS_BACKUP_MEMBERS.map(recordPath),
  ]) {
    const pathError = namespaceBackupPathError(
      path,
      options.isOutsideCheckouts,
    );
    if (pathError !== undefined) throw unverified(pathError);
  }
  return options.quiesce(() =>
    underWriterLock(options, async () => {
      const root = options.dataRoot;
      const base = await resolveInsideDataRoot(root, options.backupPath);
      if (await isOccupied(base))
        throw unverified('The backup path already exists.');
      await assertNoInstallInFlight(root);
      const createdAt = new Date(clock()).toISOString();
      const sources: RowPlan[] = [];
      for (const member of PIPELINE_DEFINITIONS_BACKUP_MEMBERS)
        sources.push({
          member,
          manifest: await fileSetManifest(
            hostPath(root, member.path),
            member.exclude,
          ),
          copy: join(base, member.namespaceId, COPY_NAME),
        });
      const realRoot = await realpath(root);
      try {
        const folders = new Set<string>();
        for (const { member, manifest, copy } of sources) {
          await mkdir(join(base, member.namespaceId), { recursive: true });
          folders.add(join(base, member.namespaceId));
          const source = hostPath(root, member.path);
          for (const folder of await copyFileSet(
            source,
            copy,
            manifest,
            options.flushRequiresWriteHandle,
          ))
            folders.add(folder);
        }
        for (const folder of folders) await flush(folder);
        await flush(base);
        for (
          let folder = base;
          folder !== realRoot && folder !== dirname(folder);
          folder = dirname(folder)
        )
          await flush(dirname(folder));
        for (const { member, manifest, copy } of sources) {
          const now = await fileSetManifest(
            hostPath(root, member.path),
            member.exclude,
          );
          if (fileSetDigest(now) !== fileSetDigest(manifest))
            throw new FileSetBackupError(
              'NOT_QUIESCED',
              `${member.namespaceId} changed while it was copied.`,
            );
          if (
            fileSetDigest(await fileSetManifest(copy)) !==
            fileSetDigest(manifest)
          )
            throw unverified(
              `The ${member.namespaceId} copy does not match the row it was taken from.`,
            );
        }
        const scratch = `${base}.restore-test-${randomUUID()}`;
        await mkdir(scratch);
        try {
          await putInPlace(scratch, sources, options);
          for (const { member, manifest } of sources) {
            const restored = await fileSetManifest(
              hostPath(scratch, member.path),
              member.exclude,
            );
            if (fileSetDigest(restored) !== fileSetDigest(manifest))
              throw unverified(
                `The restored ${member.namespaceId} does not match the row it was taken from.`,
              );
          }
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
        const restoreTestedAt = new Date(
          Math.max(clock(), Date.parse(createdAt)),
        ).toISOString();
        return sources.map(({ member, manifest }) => {
          const digest = fileSetDigest(manifest);
          const row = rows.find(
            (candidate) => candidate.id === member.namespaceId,
          );
          return createNamespaceBackupRecord(
            {
              namespaceId: member.namespaceId,
              backupPath: recordPath(member),
              sourceRevision: `sha256:${digest}`,
              schemaVersion: row?.schemaVersion ?? 'none',
              createdAt,
              verifiedBy: { algorithm: 'sha256', digest },
              rollbackMigration: PIPELINE_DEFINITIONS_ROLLBACK_MIGRATION,
              restoreTestedAt,
            },
            { rows, isOutsideCheckouts: options.isOutsideCheckouts },
          );
        });
      } catch (error) {
        await rm(base, { recursive: true, force: true });
        throw error;
      }
    }),
  );
}

function journalRows(
  records: readonly NamespaceBackupRecord[],
): readonly (readonly string[])[] {
  return records
    .map(({ namespaceId, verifiedBy }) => [namespaceId, verifiedBy.digest])
    .sort();
}

type RowJournal =
  | {
      readonly status: 'pending';
      readonly before: FileSetManifest;
      readonly asides: readonly string[];
    }
  | {
      readonly status: 'in_progress';
      readonly before: FileSetManifest;
      readonly asides: readonly string[];
      readonly aside: string;
      readonly staging: string;
      readonly placed: readonly string[];
      readonly moving: string | null;
    }
  | {
      readonly status: 'done';
      readonly digest: string;
      readonly asides: readonly string[];
    };

interface Journal {
  readonly staging: readonly string[];
  readonly rows: ReadonlyMap<string, RowJournal>;
}

function isFields(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function manifestOf(value: unknown): FileSetManifest | undefined {
  if (!isFields(value)) return undefined;
  if (value.kind === 'absent') return { kind: 'absent' };
  if (
    value.kind === 'file' &&
    typeof value.bytes === 'number' &&
    typeof value.sha256 === 'string'
  )
    return { kind: 'file', bytes: value.bytes, sha256: value.sha256 };
  if (
    value.kind !== 'directory' ||
    !Array.isArray(value.directories) ||
    !Array.isArray(value.files)
  )
    return undefined;
  const directories = value.directories.filter(
    (entry): entry is string => typeof entry === 'string',
  );
  const files = value.files.flatMap((entry: unknown) =>
    isFields(entry) &&
    typeof entry.path === 'string' &&
    typeof entry.bytes === 'number' &&
    typeof entry.sha256 === 'string'
      ? [{ path: entry.path, bytes: entry.bytes, sha256: entry.sha256 }]
      : [],
  );
  return files.length === value.files.length &&
    directories.length === value.directories.length
    ? { kind: 'directory', directories, files }
    : undefined;
}

function stringsOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter(
    (entry): entry is string => typeof entry === 'string',
  );
  return strings.length === value.length ? strings : undefined;
}

const STAGING_NAME = /^\.pipeline-definitions-restore-[0-9a-f-]{36}$/;

function isAsideOf(
  aside: string,
  member: PipelineDefinitionsBackupMember,
): boolean {
  const suffix = aside.slice(`${member.path}.pre-restore-`.length);
  return (
    aside.startsWith(`${member.path}.pre-restore-`) &&
    /^\d+(-\d+)?$/.test(suffix)
  );
}

function rowJournalOf(
  value: unknown,
  member: PipelineDefinitionsBackupMember,
  staging: readonly string[],
): RowJournal | undefined {
  if (!isFields(value)) return undefined;
  const asides = stringsOf(value.asides);
  if (asides === undefined || asides.some((aside) => !isAsideOf(aside, member)))
    return undefined;
  if (value.status === 'done')
    return typeof value.digest === 'string'
      ? { status: 'done', digest: value.digest, asides }
      : undefined;
  const before = manifestOf(value.before);
  if (before === undefined) return undefined;
  if (value.status === 'pending') return { status: 'pending', before, asides };
  const placed = stringsOf(value.placed);
  const moving =
    value.moving === null || typeof value.moving === 'string'
      ? value.moving
      : undefined;
  return value.status === 'in_progress' &&
    moving !== undefined &&
    (moving === null || placed?.includes(moving) === true) &&
    typeof value.aside === 'string' &&
    isAsideOf(value.aside, member) &&
    typeof value.staging === 'string' &&
    staging.includes(value.staging) &&
    placed !== undefined
    ? {
        status: 'in_progress',
        before,
        asides,
        aside: value.aside,
        staging: value.staging,
        placed,
        moving,
      }
    : undefined;
}

async function readJournal(
  path: string,
  rows: readonly (readonly string[])[],
): Promise<Journal | undefined> {
  const text = await readFile(path, 'utf8').catch(whenMissing(undefined));
  if (text === undefined) return undefined;
  const another = unverified('Another restore from this backup is unfinished.');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw another;
  }
  if (
    !isFields(value) ||
    value.version !== 1 ||
    JSON.stringify(value.rows) !== JSON.stringify(rows) ||
    !isFields(value.state)
  )
    throw another;
  const staging = stringsOf(value.staging);
  if (staging === undefined || staging.some((name) => !STAGING_NAME.test(name)))
    throw another;
  const journal = new Map<string, RowJournal>();
  for (const member of PIPELINE_DEFINITIONS_BACKUP_MEMBERS) {
    const parsed = rowJournalOf(
      value.state[member.namespaceId],
      member,
      staging,
    );
    if (parsed === undefined) throw another;
    journal.set(member.namespaceId, parsed);
  }
  if (Object.keys(value.state).length !== journal.size) throw another;
  return { staging, rows: journal };
}

function topLevelEntries(manifest: FileSetManifest): Map<string, string> {
  if (manifest.kind === 'absent') return new Map();
  if (manifest.kind === 'file') return new Map([['', manifest.sha256]]);
  const parts = new Map<string, string[]>();
  const add = (path: string, part: string): void => {
    const [name = ''] = path.split('/');
    parts.set(name, [...(parts.get(name) ?? []), part]);
  };
  for (const folder of manifest.directories) add(folder, `d ${folder}`);
  for (const file of manifest.files)
    add(file.path, `f ${file.path} ${file.sha256}`);
  return new Map(
    [...parts].map(([name, entry]) => [name, entry.sort().join('\n')]),
  );
}

function isRestoreProgress(progress: {
  readonly current: FileSetManifest;
  readonly aside: FileSetManifest;
  readonly staged: FileSetManifest;
  readonly before: FileSetManifest;
  readonly backup: FileSetManifest;
  readonly placed: readonly string[];
  readonly moving: string | null;
}): boolean {
  const earlier = topLevelEntries(progress.before);
  const restored = topLevelEntries(progress.backup);
  const live = topLevelEntries(progress.current);
  const setAside = topLevelEntries(progress.aside);
  const staged = topLevelEntries(progress.staged);
  const placed = new Set(progress.placed);
  if (placed.size !== progress.placed.length) return false;
  for (const [name, entry] of live)
    if ((placed.has(name) ? restored : earlier).get(name) !== entry)
      return false;
  for (const [name, entry] of setAside)
    if (earlier.get(name) !== entry) return false;
  for (const [name, entry] of earlier)
    if (
      setAside.get(name) !== entry &&
      (placed.has(name) || live.get(name) !== entry)
    )
      return false;
  for (const name of placed)
    if (
      !restored.has(name) ||
      (!live.has(name) &&
        (name !== progress.moving || staged.get(name) !== restored.get(name)))
    )
      return false;
  return true;
}

async function writeJournal(
  path: string,
  text: string,
  flush: Flush,
  writeHandle: boolean,
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { flag: 'wx' });
  await syncFile(temporary, writeHandle);
  await rename(temporary, path);
  await flush(dirname(path));
}

export async function restorePipelineDefinitionsBackup(
  records: readonly NamespaceBackupRecord[],
  options: PipelineDefinitionsRestoreOptions,
): Promise<PipelineDefinitionsRestoreResult> {
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  const flush = confirmedFlush(options.syncDirectory);
  const verified = records.map((record) =>
    createNamespaceBackupRecord(record, {
      rows,
      isOutsideCheckouts: options.isOutsideCheckouts,
    }),
  );
  const byRow = new Map(verified.map((record) => [record.namespaceId, record]));
  const parents = new Set(
    verified.map((record) => posix.dirname(record.backupPath)),
  );
  const [parent] = parents;
  if (
    parent === undefined ||
    parents.size !== 1 ||
    verified.length !== PIPELINE_DEFINITIONS_BACKUP_MEMBERS.length ||
    byRow.size !== verified.length ||
    PIPELINE_DEFINITIONS_BACKUP_MEMBERS.some(
      ({ namespaceId }) => !byRow.has(namespaceId),
    ) ||
    verified.some(
      (record) =>
        record.rollbackMigration !== PIPELINE_DEFINITIONS_ROLLBACK_MIGRATION ||
        record.verifiedBy.algorithm !== 'sha256',
    )
  )
    throw unverified(
      'These records are not one pipeline definitions backup this build reads.',
    );
  return options.quiesce(() =>
    underWriterLock(options, async () => {
      const root = options.dataRoot;
      await assertNoInstallInFlight(root);
      const base = await resolveInsideDataRoot(root, parent);
      const journal = join(base, RESTORE_JOURNAL);
      const rows = journalRows(verified);
      const journalled = await readJournal(journal, rows);
      const moves = movePlan(flush);
      const state = new Map<string, RowJournal>();
      const plans: RowPlan[] = [];
      const unchanged: string[] = [];
      const newer: string[] = [];
      const resumed = new Map<string, readonly string[]>();
      for (const member of PIPELINE_DEFINITIONS_BACKUP_MEMBERS) {
        const record = byRow.get(member.namespaceId);
        if (record === undefined) throw unverified('A record is missing.');
        const copy = await resolveInsideDataRoot(
          root,
          `${record.backupPath}/${COPY_NAME}`,
        );
        const manifest = await fileSetManifest(copy);
        const digest = record.verifiedBy.digest;
        if (fileSetDigest(manifest) !== digest)
          throw unverified(
            `The ${member.namespaceId} copy does not match its record.`,
          );
        const current = await fileSetManifest(
          hostPath(root, member.path),
          member.exclude,
        );
        const row = journalled?.rows.get(member.namespaceId);
        const asides = row?.asides ?? [];
        if (row !== undefined)
          moves.record(
            ...rowMoves(
              root,
              member,
              asides,
              row.status === 'in_progress' ? row.staging : undefined,
            ),
          );
        if (holdsBackup(member, current, manifest)) {
          unchanged.push(member.namespaceId);
          state.set(member.namespaceId, { status: 'done', digest, asides });
          continue;
        }
        if (row?.status === 'in_progress') {
          const progress = {
            current,
            aside: await fileSetManifest(hostPath(root, row.aside)),
            staged: await fileSetManifest(
              hostPath(root, `${row.staging}/${member.namespaceId}`),
            ),
            before: row.before,
            backup: manifest,
            placed: row.placed,
            moving: row.moving,
          };
          if (isRestoreProgress(progress)) {
            const live = topLevelEntries(current);
            const placed = row.placed.filter(
              (name) => name !== row.moving || live.has(name),
            );
            resumed.set(member.namespaceId, placed);
            state.set(member.namespaceId, row);
            plans.push({
              member,
              copy,
              manifest,
              resume: { aside: row.aside, placed },
            });
            continue;
          }
        } else if (
          row?.status === 'pending' &&
          fileSetDigest(current) === fileSetDigest(row.before)
        ) {
          state.set(member.namespaceId, row);
          plans.push({ member, copy, manifest });
          continue;
        }
        if (row !== undefined || !isEmpty(current))
          newer.push(member.namespaceId);
        state.set(member.namespaceId, {
          status: 'pending',
          before: current,
          asides,
        });
        plans.push({ member, copy, manifest });
      }
      const returns = new Map<string, OwnerReturn>();
      const returned: string[] = [];
      for (const record of verified) {
        const back = ownerReturn(
          record.namespaceId,
          await readOwnerFlipRecord(root, record.namespaceId),
          backupRecordReference(record.namespaceId, record.verifiedBy.digest),
          options.owner,
        );
        if (back === 'returned') returned.push(record.namespaceId);
        else if (back !== undefined) returns.set(record.namespaceId, back);
      }
      if (newer.length > 0) {
        if (options.acceptNewerLoss?.confirmedBy !== 'person')
          throw new FileSetBackupError(
            'NEWER_STATE',
            `Changed since the backup: ${newer.join(', ')}. Nothing was restored.`,
          );
        options.acceptNewerLoss.log({ backupPath: parent, rows: newer });
      }
      const recordOptions = {
        syncDirectory: options.syncDirectory,
        isOutsideCheckouts: options.isOutsideCheckouts,
        ownership: options.ownership,
      };
      const flip = async (
        record: NamespaceBackupRecord,
        { workPackage }: OwnerReturn,
        fromOwner: StorageTransitionOwner,
        toOwner: StorageTransitionOwner,
      ): Promise<void> => {
        const { namespaceId, verifiedBy } = record;
        const flippedAt = new Date((options.clock ?? Date.now)());
        await writeOwnerFlipRecord(
          root,
          {
            namespaceId,
            fromOwner,
            toOwner,
            workPackage,
            backupDigest: verifiedBy.digest,
            flippedAt: flippedAt.toISOString(),
          },
          recordOptions,
        );
      };
      for (const record of verified) {
        const back = returns.get(record.namespaceId);
        if (back === undefined) continue;
        await persistNamespaceBackupRecord(root, record, recordOptions);
        await flip(record, back, back.from, 'offline');
      }
      const returnOwners = async (): Promise<void> => {
        for (const record of verified) {
          const back = returns.get(record.namespaceId);
          if (back !== undefined)
            await flip(record, back, 'offline', back.owner);
        }
        for (const namespaceId of returned) {
          const folder = hostPath(root, storageRecordsFolder(namespaceId));
          await flush(folder);
          await flush(dirname(folder));
          await flush(root);
        }
      };
      const staging = [...(journalled?.staging ?? [])];
      const save = async (): Promise<void> => {
        await moves.flush();
        await writeJournal(
          journal,
          JSON.stringify({
            version: 1,
            rows,
            staging,
            state: Object.fromEntries(state),
          }),
          flush,
          options.flushRequiresWriteHandle,
        );
      };
      const update = async (
        namespaceId: string,
        next: (row: RowJournal) => RowJournal,
      ): Promise<void> => {
        const row = state.get(namespaceId);
        if (row === undefined) throw unverified('A row is missing.');
        state.set(namespaceId, next(row));
        await save();
      };
      if (plans.length > 0) {
        const current = `${STAGING_PREFIX}${randomUUID()}`;
        staging.push(current);
        await save();
        await putInPlace(root, plans, options, {
          staging: current,
          moves,
          progress: {
            started: (namespaceId, aside) =>
              update(namespaceId, (row) => {
                if (row.status === 'done') throw unverified('A row is done.');
                return {
                  status: 'in_progress',
                  before: row.before,
                  asides: row.asides.includes(aside)
                    ? row.asides
                    : [...row.asides, aside],
                  aside,
                  staging: current,
                  placed: resumed.get(namespaceId) ?? [],
                  moving: null,
                };
              }),
            placing: (namespaceId, name) =>
              update(namespaceId, (row) => {
                if (row.status !== 'in_progress')
                  throw unverified('A row has not started.');
                return {
                  ...row,
                  placed: [...row.placed.filter((n) => n !== name), name],
                  moving: name,
                };
              }),
            asideAdded: (namespaceId, aside) =>
              update(namespaceId, (row) => {
                if (row.status !== 'in_progress')
                  throw unverified('A row has not started.');
                return { ...row, asides: [...row.asides, aside] };
              }),
            finished: (namespaceId) =>
              update(namespaceId, (row) => {
                const record = byRow.get(namespaceId);
                if (record === undefined)
                  throw unverified('A record is missing.');
                return {
                  status: 'done',
                  digest: record.verifiedBy.digest,
                  asides: row.asides,
                };
              }),
          },
        });
      }
      const setAside: string[] = [];
      for (const member of PIPELINE_DEFINITIONS_BACKUP_MEMBERS)
        for (const aside of state.get(member.namespaceId)?.asides ?? [])
          if (await isOccupied(hostPath(root, aside))) setAside.push(aside);
      if (journalled !== undefined || plans.length > 0) {
        for (const member of PIPELINE_DEFINITIONS_BACKUP_MEMBERS) {
          const row = journalled?.rows.get(member.namespaceId);
          moves.record(
            ...rowMoves(
              root,
              member,
              state.get(member.namespaceId)?.asides ?? [],
              row?.status === 'in_progress' ? row.staging : undefined,
            ),
          );
        }
        await moves.flush();
        await flush(root);
        await returnOwners();
        for (const name of staging)
          await rm(hostPath(root, name), { recursive: true, force: true });
        if (staging.length > 0) await flush(root);
        await rm(journal, { force: true });
        await flush(base);
      } else await returnOwners();
      return {
        restored: plans.map(({ member }) => member.namespaceId),
        unchanged,
        setAside,
      };
    }),
  );
}
