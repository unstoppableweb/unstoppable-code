import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  createNamespaceBackupRecord,
  namespaceBackupPathError,
  type NamespaceBackupRecord,
} from '../../storage/backup-record';
import { STORAGE_OWNERSHIP } from '../../storage/storage-ownership.generated';
import type { StorageOwnershipRow } from '../../storage/writer-authority';
import {
  copyFileSet,
  FileSetBackupError,
  fileSetDigest,
  fileSetManifest,
  isOccupied,
  resolveInsideDataRoot,
  syncFile,
  whenMissing,
  type FileSetManifest,
} from '../file-set-backup';
import type { WorkEntryRegistryRow } from './registry';
import type { WorkEntryRepository } from './repository';

export const WORK_ENTRIES_NAMESPACE_ID = 'work_entries';
export const WORK_ENTRIES_ROLLBACK_MIGRATION =
  'restoreWorkEntryRegistriesBackup';
export const WORK_ENTRIES_BACKUPS_FOLDER = 'backups/work-entries';
const CONTAINERS: readonly string[] = ['app-workspaces', 'workspaces'];
const RESTORE_JOURNAL = 'restore-journal.json';
const BACKUP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface RegistryOptions<Row extends WorkEntryRegistryRow> {
  readonly dataRoot: string;
  readonly fileName: string;
  readonly repository: Pick<
    WorkEntryRepository<Row>,
    'transact' | 'installRaw'
  >;
  readonly registryPathOf: (workspaceId: string) => string;
  readonly isOutsideCheckouts: (dataRootRelativePath: string) => boolean;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  readonly flushRequiresWriteHandle: boolean;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly clock?: () => number;
}

export interface WorkEntryBackupOptions<
  Row extends WorkEntryRegistryRow,
> extends RegistryOptions<Row> {
  readonly name: string;
  readonly parse: (text: string) => unknown;
}

export interface WorkEntryNewerLoss {
  readonly backupPath: string;
  readonly files: readonly string[];
}

export interface WorkEntryRestoreOptions<
  Row extends WorkEntryRegistryRow,
> extends RegistryOptions<Row> {
  readonly acceptNewerLoss?: {
    readonly confirmedBy: 'person';
    readonly log: (loss: WorkEntryNewerLoss) => void;
  };
}

export interface WorkEntryRestoreResult {
  readonly restored: readonly string[];
  readonly setAside?: string;
  readonly notInstalled: readonly string[];
}

interface Registry {
  readonly path: string;
  readonly workspaceId: string;
}

type Flush = (folder: string) => Promise<void>;

function unverified(message: string): FileSetBackupError {
  return new FileSetBackupError('BACKUP_UNVERIFIED', message);
}

function confirmedFlush(
  syncDirectory: RegistryOptions<WorkEntryRegistryRow>['syncDirectory'],
): Flush {
  return async (folder) => {
    if ((await syncDirectory(folder)) !== 'flushed')
      throw unverified('A folder flush was not confirmed.');
  };
}

async function flushUpTo(
  from: string,
  top: string,
  flush: Flush,
): Promise<void> {
  for (let folder = from; ; folder = dirname(folder)) {
    await flush(folder);
    if (folder === top || folder === dirname(folder)) return;
  }
}

function hostPath(root: string, relative: string): string {
  return join(root, ...relative.split(posix.sep));
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function fileDigest(path: string): Promise<string | undefined> {
  const manifest = await fileSetManifest(path);
  if (manifest.kind === 'directory')
    throw unverified(`${path} is a folder, not a registry.`);
  return manifest.kind === 'file' ? manifest.sha256 : undefined;
}

function assertFileName(fileName: string): void {
  if (!FILE_NAME.test(fileName))
    throw unverified('The registry file name must be one plain file name.');
}

function assertRequiredBeforeFlip(rows: readonly StorageOwnershipRow[]): void {
  const row = rows.find(({ id }) => id === WORK_ENTRIES_NAMESPACE_ID);
  if (
    row?.backupPolicy !== 'required_before_flip' ||
    row.backupShape !== 'namespace_backup'
  )
    throw new FileSetBackupError(
      'NOT_REQUIRED_BEFORE_FLIP',
      'The work_entries row is not a required_before_flip namespace_backup row.',
    );
}

function isServed(
  registryPathOf: (workspaceId: string) => string,
  { path, workspaceId }: Registry,
): boolean {
  try {
    return registryPathOf(workspaceId) === path;
  } catch {
    return false;
  }
}

async function findRegistries(
  root: string,
  fileName: string,
): Promise<Registry[]> {
  const found: Registry[] = [];
  for (const container of CONTAINERS) {
    const stats = await lstat(join(root, container)).catch(whenMissing(null));
    if (stats === null) continue;
    if (!stats.isDirectory()) throw unverified(`${container} is not a folder.`);
    for (const workspaceId of (await readdir(join(root, container))).sort()) {
      const folder = await lstat(join(root, container, workspaceId)).catch(
        whenMissing(null),
      );
      if (folder?.isSymbolicLink())
        throw unverified(`${container}/${workspaceId} is a symbolic link.`);
      if (!folder?.isDirectory()) continue;
      const path = `${container}/${workspaceId}/${fileName}`;
      const file = await lstat(hostPath(root, path)).catch(whenMissing(null));
      if (file === null) continue;
      if (!file.isFile()) throw unverified(`${path} is not a regular file.`);
      found.push({ path, workspaceId });
    }
  }
  return found;
}

function backedUpRegistries(
  copy: FileSetManifest,
  fileName: string,
): ReadonlyMap<string, Registry & { readonly sha256: string }> | undefined {
  if (copy.kind !== 'directory') return undefined;
  const registries = new Map<string, Registry & { readonly sha256: string }>();
  const folders = new Set<string>();
  for (const { path, sha256: digest } of copy.files) {
    const [container, workspaceId, name, ...rest] = path.split('/');
    if (rest.length > 0 || !CONTAINERS.includes(container) || name !== fileName)
      return undefined;
    registries.set(path, { path, workspaceId, sha256: digest });
    folders.add(container).add(`${container}/${workspaceId}`);
  }
  return isDeepStrictEqual([...copy.directories].sort(), [...folders].sort())
    ? registries
    : undefined;
}

function parsesEqual(
  parse: (text: string) => unknown,
  restored: Uint8Array,
  live: Uint8Array,
): boolean {
  const decode = (bytes: Uint8Array): string =>
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
  try {
    return isDeepStrictEqual(parse(decode(restored)), parse(decode(live)));
  } catch {
    return false;
  }
}

export async function backupWorkEntryRegistries<
  Row extends WorkEntryRegistryRow,
>(options: WorkEntryBackupOptions<Row>): Promise<NamespaceBackupRecord> {
  const clock = options.clock ?? Date.now;
  const flush = confirmedFlush(options.syncDirectory);
  const writeHandle = options.flushRequiresWriteHandle;
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  assertRequiredBeforeFlip(rows);
  assertFileName(options.fileName);
  const backupPath = `${WORK_ENTRIES_BACKUPS_FOLDER}/${options.name}`;
  const pathError = BACKUP_NAME.test(options.name)
    ? namespaceBackupPathError(backupPath, options.isOutsideCheckouts)
    : 'The backup name must be letters, digits, "-" and "_".';
  if (pathError !== undefined) throw unverified(pathError);
  const root = options.dataRoot;
  const base = await resolveInsideDataRoot(root, backupPath);
  if (await isOccupied(base))
    throw unverified('The backup path already exists.');
  const createdAt = new Date(clock()).toISOString();
  const registries = await findRegistries(root, options.fileName);
  const copied = new Map<string, Uint8Array>();
  try {
    await mkdir(base, { recursive: true });
    for (const registry of registries) {
      const copy = async (): Promise<void> => {
        const bytes = await readFile(hostPath(root, registry.path)).catch(
          whenMissing(null),
        );
        if (bytes === null) return;
        const target = hostPath(base, registry.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: 'wx' });
        await syncFile(target, writeHandle);
        copied.set(registry.path, bytes);
      };
      if (isServed(options.registryPathOf, registry))
        await options.repository.transact(registry.workspaceId, copy);
      else await copy();
    }
    const manifest = await fileSetManifest(base);
    if (
      manifest.kind !== 'directory' ||
      manifest.files.length !== copied.size ||
      manifest.files.some(({ path, sha256: digest }) => {
        const bytes = copied.get(path);
        return bytes === undefined || sha256(bytes) !== digest;
      })
    )
      throw unverified('The copy does not match the registries.');
    for (const folder of [...manifest.directories].reverse())
      await flush(hostPath(base, folder));
    await flushUpTo(base, await realpath(root), flush);
    const digest = fileSetDigest(manifest);

    const scratch = `${base}.restore-test-${randomUUID()}`;
    try {
      await copyFileSet(base, scratch, manifest, writeHandle);
      if (fileSetDigest(await fileSetManifest(scratch)) !== digest)
        throw unverified('The restore test does not match the backup.');
      for (const [path, live] of copied) {
        const restored = await readFile(hostPath(scratch, path));
        if (!parsesEqual(options.parse, restored, live))
          throw unverified(`The restore test of ${path} does not parse equal.`);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }

    const row = rows.find(({ id }) => id === WORK_ENTRIES_NAMESPACE_ID);
    return createNamespaceBackupRecord(
      {
        namespaceId: WORK_ENTRIES_NAMESPACE_ID,
        backupPath,
        sourceRevision: `sha256:${digest}`,
        schemaVersion: row?.schemaVersion ?? 'none',
        createdAt,
        verifiedBy: { algorithm: 'sha256', digest },
        rollbackMigration: WORK_ENTRIES_ROLLBACK_MIGRATION,
        restoreTestedAt: new Date(
          Math.max(clock(), Date.parse(createdAt)),
        ).toISOString(),
      },
      { rows, isOutsideCheckouts: options.isOutsideCheckouts },
    );
  } catch (error) {
    await rm(base, { recursive: true, force: true });
    throw error;
  }
}

interface Journal {
  readonly digest: string;
  readonly before: ReadonlyMap<string, string>;
  readonly aside: string;
}

function isFields(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJournal(
  path: string,
  backupPath: string,
  digest: string,
  registries: ReadonlyMap<string, Registry>,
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
  const asidePrefix = `${backupPath}.pre-restore-`;
  if (
    !isFields(value) ||
    value.version !== 1 ||
    value.digest !== digest ||
    !isFields(value.before) ||
    typeof value.aside !== 'string' ||
    !value.aside.startsWith(asidePrefix) ||
    !/^\d+(-\d+)?$/.test(value.aside.slice(asidePrefix.length))
  )
    throw another;
  const before = new Map<string, string>();
  for (const [registry, digestBefore] of Object.entries(value.before)) {
    if (!registries.has(registry) || typeof digestBefore !== 'string')
      throw another;
    before.set(registry, digestBefore);
  }
  return { digest, before, aside: value.aside };
}

async function writeJournal(
  path: string,
  journal: Journal,
  flush: Flush,
  writeHandle: boolean,
): Promise<void> {
  const temporary = `${dirname(path)}.restore-journal-${randomUUID()}.tmp`;
  const { digest, before, aside } = journal;
  await writeFile(
    temporary,
    JSON.stringify({
      version: 1,
      digest,
      before: Object.fromEntries(before),
      aside,
    }),
    { flag: 'wx' },
  );
  await syncFile(temporary, writeHandle);
  await rename(temporary, path);
  await flush(dirname(path));
}

async function hasWorkspaceFolder(
  root: string,
  { path }: Registry,
): Promise<boolean> {
  const [container, workspaceId] = path.split('/');
  for (const folder of [container, `${container}/${workspaceId}`]) {
    const stats = await lstat(hostPath(root, folder)).catch(whenMissing(null));
    if (stats === null) return false;
    if (!stats.isDirectory())
      throw unverified(`${folder} is not a workspace folder.`);
  }
  return true;
}

export async function restoreWorkEntryRegistriesBackup<
  Row extends WorkEntryRegistryRow,
>(
  record: NamespaceBackupRecord,
  options: WorkEntryRestoreOptions<Row>,
): Promise<WorkEntryRestoreResult> {
  const clock = options.clock ?? Date.now;
  const rows = options.ownership ?? STORAGE_OWNERSHIP;
  const flush = confirmedFlush(options.syncDirectory);
  const writeHandle = options.flushRequiresWriteHandle;
  assertFileName(options.fileName);
  const verified = createNamespaceBackupRecord(record, {
    rows,
    isOutsideCheckouts: options.isOutsideCheckouts,
  });
  if (
    verified.namespaceId !== WORK_ENTRIES_NAMESPACE_ID ||
    verified.rollbackMigration !== WORK_ENTRIES_ROLLBACK_MIGRATION ||
    verified.verifiedBy.algorithm !== 'sha256' ||
    posix.dirname(verified.backupPath) !== WORK_ENTRIES_BACKUPS_FOLDER ||
    !BACKUP_NAME.test(posix.basename(verified.backupPath))
  )
    throw unverified(
      'This record is not a Work Entry backup this build reads.',
    );
  const { backupPath } = verified;
  const digest = verified.verifiedBy.digest;
  const root = options.dataRoot;
  const base = await resolveInsideDataRoot(root, backupPath);
  const copy = await fileSetManifest(base, [RESTORE_JOURNAL]);
  const registries = backedUpRegistries(copy, options.fileName);
  if (registries === undefined || fileSetDigest(copy) !== digest)
    throw unverified('The backup does not match its record.');

  const targets: (Registry & { readonly sha256: string })[] = [];
  const notInstalled: string[] = [];
  for (const registry of registries.values()) {
    if (
      isServed(options.registryPathOf, registry) &&
      (await hasWorkspaceFolder(root, registry))
    )
      targets.push(registry);
    else notInstalled.push(registry.path);
  }
  const now = new Map<string, string>();
  for (const { path } of targets) {
    const current = await fileDigest(hostPath(root, path));
    if (current !== undefined) now.set(path, current);
  }
  const pending = targets.filter(
    ({ path, sha256: want }) => now.get(path) !== want,
  );
  const journalPath = join(base, RESTORE_JOURNAL);
  let journal = await readJournal(journalPath, backupPath, digest, registries);
  const restored: string[] = [];
  if (pending.length > 0) {
    const progress = journal?.before;
    if (
      journal === undefined ||
      progress === undefined ||
      !targets.every(
        ({ path, sha256: want }) =>
          now.get(path) === progress.get(path) || now.get(path) === want,
      )
    ) {
      const files = pending
        .filter(({ path }) => now.has(path) || progress?.has(path) === true)
        .map(({ path }) => path);
      if (files.length > 0) {
        if (options.acceptNewerLoss?.confirmedBy !== 'person')
          throw new FileSetBackupError(
            'NEWER_STATE',
            `Changed since the backup: ${files.join(', ')}. Nothing was restored.`,
          );
        options.acceptNewerLoss.log({ backupPath, files });
      }
      const asideBase = `${backupPath}.pre-restore-${String(clock())}`;
      let aside = asideBase;
      for (let n = 1; await isOccupied(hostPath(root, aside)); n += 1)
        aside = `${asideBase}-${String(n)}`;
      journal = { digest, before: now, aside };
      await writeJournal(journalPath, journal, flush, writeHandle);
    }
    const { before } = journal;
    const aside = hostPath(root, journal.aside);
    for (const { path, workspaceId, sha256: want } of pending) {
      const bytes = await readFile(hostPath(base, path));
      if (sha256(bytes) !== want)
        throw unverified(`The backup of ${path} changed during the restore.`);
      const live = hostPath(root, path);
      const setAside = async (): Promise<void> => {
        const current = await fileDigest(live);
        if (current === want) return;
        if (current !== before.get(path))
          throw unverified(`${path} changed while it was being restored.`);
        const kept = hostPath(aside, path);
        if (current === undefined || (await fileDigest(kept)) === current)
          return;
        await mkdir(dirname(kept), { recursive: true });
        await rm(kept, { force: true });
        await writeFile(kept, await readFile(live), { flag: 'wx' });
        await syncFile(kept, writeHandle);
        if ((await fileDigest(kept)) !== current)
          throw unverified(`The set-aside ${path} does not match.`);
        await flushUpTo(dirname(kept), dirname(aside), flush);
      };
      await options.repository.installRaw(workspaceId, bytes, {
        beforeInstall: setAside,
      });
      await flush(dirname(live));
      restored.push(path);
    }
    for (const { path, sha256: want } of targets)
      if ((await fileDigest(hostPath(root, path))) !== want)
        throw unverified('The restored registries do not match the backup.');
  }
  if (journal === undefined) return { restored, notInstalled };
  await rm(journalPath, { force: true });
  await flush(base);
  return (await isOccupied(hostPath(root, journal.aside)))
    ? { restored, setAside: journal.aside, notInstalled }
    : { restored, notInstalled };
}
