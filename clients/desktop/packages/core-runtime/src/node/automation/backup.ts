import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  createNamespaceBackupRecord,
  validateNamespaceBackupRecord,
} from '../../storage/backup-record';
import { STORAGE_OWNERSHIP } from '../../storage/storage-ownership.generated';
import {
  copyFileSet,
  fileSetDigest,
  fileSetManifest,
  isOccupied,
  resolveInsideDataRoot,
} from '../file-set-backup';

const directory = 'backups/automation-owner-v1';
const members = [
  ['automations', 'automations.json', 1],
  ['automation_runs', 'automation-runs', 'none'],
] as const;
const validation = {
  rows: STORAGE_OWNERSHIP,
  isOutsideCheckouts: (path: string): boolean =>
    path.startsWith(directory + '/'),
};
export type FlushAutomationDirectory = (path: string) => Promise<'flushed'>;

// Called under the store queue before any mutation, including startup prune
// and backfill. Publish both records in one rename, never a partial pair.
// `flushRequiresWriteHandle`: the host OS answer (PlatformServices) that a
// file flush needs a write handle, as on Windows.
export async function ensureAutomationBackup(
  root: string,
  flush: FlushAutomationDirectory,
  flushRequiresWriteHandle: boolean,
): Promise<void> {
  const target = await resolveInsideDataRoot(root, directory);
  if (await isOccupied(target)) {
    await verifyBackup(root, target);
    return;
  }
  const parent = join(root, 'backups');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await flush(root);
  const stage = await mkdtemp(join(parent, '.automations-'));
  try {
    for (const [namespaceId, name, schemaVersion] of members) {
      const createdAt = new Date().toISOString();
      const source = join(root, name);
      const copy = join(stage, name);
      const restore = join(stage, 'restore');
      const manifest = await fileSetManifest(source);
      const digest = fileSetDigest(manifest);
      for (const folder of await copyFileSet(
        source,
        copy,
        manifest,
        flushRequiresWriteHandle,
      ))
        await flush(folder);
      const copied = await fileSetManifest(copy);
      await copyFileSet(copy, restore, copied, flushRequiresWriteHandle);
      if (
        [
          copied,
          await fileSetManifest(restore),
          await fileSetManifest(source),
        ].some((value) => fileSetDigest(value) !== digest)
      )
        throw new Error('Automation backup verification failed');
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only the backup copy or a fresh restore directory, never the live namespaces; remove when backups move to the shared namespace backup writer
      await rm(restore, { recursive: true, force: true });
      const record = createNamespaceBackupRecord(
        {
          namespaceId,
          backupPath: directory + '/' + name,
          schemaVersion,
          sourceRevision: digest,
          createdAt,
          restoreTestedAt: new Date().toISOString(),
          verifiedBy: { algorithm: 'sha256', digest },
          rollbackMigration: 'restoreAutomationBackup',
        },
        validation,
      );
      // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only the backup copy or a fresh restore directory, never the live namespaces; remove when backups move to the shared namespace backup writer
      await writeFile(
        join(stage, namespaceId + '.record.json'),
        JSON.stringify(record),
        { mode: 0o600, flush: true },
      );
    }
    await flush(stage);
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only the backup copy or a fresh restore directory, never the live namespaces; remove when backups move to the shared namespace backup writer
    await rename(stage, target);
    await flush(parent);
  } finally {
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only the backup copy or a fresh restore directory, never the live namespaces; remove when backups move to the shared namespace backup writer
    await rm(stage, { recursive: true, force: true });
  }
}

async function verifyBackup(root: string, target: string): Promise<void> {
  for (const [namespaceId, name] of members) {
    const backup = await resolveInsideDataRoot(root, directory + '/' + name);
    const record = validateNamespaceBackupRecord(
      JSON.parse(
        await readFile(join(target, namespaceId + '.record.json'), 'utf8'),
      ),
      validation,
    );
    if (
      !record.ok ||
      record.record.namespaceId !== namespaceId ||
      record.record.rollbackMigration !== 'restoreAutomationBackup' ||
      record.record.backupPath !== directory + '/' + name ||
      record.record.verifiedBy.digest !==
        fileSetDigest(await fileSetManifest(backup))
    )
      throw new Error('Invalid automation backup');
  }
}

// Offline rollback. Restore to a new directory only. Never replace a live
// root, even if a maintenance caller supplies the wrong directory. The
// operator installs the verified pair while both processes are stopped.
export async function restoreAutomationBackup(
  root: string,
  flush: FlushAutomationDirectory,
  flushRequiresWriteHandle: boolean,
): Promise<string> {
  const target = await resolveInsideDataRoot(root, directory);
  await verifyBackup(root, target);
  const restored = await mkdtemp(join(root, '.automation-restore-'));
  try {
    for (const [, name] of members) {
      const from = join(target, name);
      const to = join(restored, name);
      const manifest = await fileSetManifest(from);
      for (const folder of await copyFileSet(
        from,
        to,
        manifest,
        flushRequiresWriteHandle,
      ))
        await flush(folder);
      if (fileSetDigest(await fileSetManifest(to)) !== fileSetDigest(manifest))
        throw new Error('Automation restore verification failed');
    }
    await verifyBackup(root, target);
    await flush(restored);
    await flush(root);
    return restored;
  } catch (error) {
    // eslint-disable-next-line admitted-writers/no-unadmitted-write -- writes only the backup copy or a fresh restore directory, never the live namespaces; remove when backups move to the shared namespace backup writer
    await rm(restored, { recursive: true, force: true });
    throw error;
  }
}
