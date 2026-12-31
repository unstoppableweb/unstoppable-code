import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertMemoryAccessContained,
  isMemoryMarkdownFileName,
} from './memory-files';
import { listTopicFilenames } from './memory-snapshots';

const ARCHIVE_DIRNAME = '.consolidated';

function isNodeError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

async function listMarkdownFiles(
  scopeDir: string,
  directory: string,
  dataDir?: string,
): Promise<string[]> {
  await assertMemoryAccessContained(scopeDir, directory, dataDir);
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && isMemoryMarkdownFileName(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) return [];
    throw error;
  }
}

/** A file a restore or rebuild replaces, deletes or moves, as a revision sees it. */
export interface MemoryReplacementFile {
  fileKey: string;
  modifiedAt: string;
  sizeBytes: number;
}

/**
 * Every file a restore or rebuild of the scope replaces, deletes or moves:
 * the index, each topic a snapshot keeps and the inbox and import notes,
 * pending or consolidated. By name and file status only, with no lock and no
 * backfill, so a caller holding the scope's write lock can read it (CAN-6005).
 */
export async function listMemoryReplacementFiles(
  scopeDir: string,
  dataDir?: string,
): Promise<MemoryReplacementFile[]> {
  const fileKeys = [
    'MEMORY.md',
    ...(await listTopicFilenames(scopeDir, dataDir)).map(
      (name) => `topics/${name}`,
    ),
  ];
  for (const folder of [
    'inbox',
    `inbox/${ARCHIVE_DIRNAME}`,
    'imported',
    `imported/${ARCHIVE_DIRNAME}`,
  ])
    for (const name of await listMarkdownFiles(
      scopeDir,
      join(scopeDir, folder),
      dataDir,
    ))
      fileKeys.push(`${folder}/${name}`);
  const files: MemoryReplacementFile[] = [];
  for (const fileKey of fileKeys.sort()) {
    try {
      const path = join(scopeDir, fileKey);
      await assertMemoryAccessContained(scopeDir, path, dataDir);
      const entry = await lstat(path);
      if (entry.isFile())
        files.push({
          fileKey,
          modifiedAt: entry.mtime.toISOString(),
          sizeBytes: entry.size,
        });
    } catch (error) {
      if (!isNodeError(error, 'ENOENT')) throw error;
    }
  }
  return files;
}

/**
 * The scope's memory as a rebuild or restore would replace it: every file
 * either changes and when each last changed. Usage counts are not files, so a
 * read never changes it.
 */
export function memoryReplacementRevision(
  files: readonly MemoryReplacementFile[],
): string {
  const entries = files
    .map((file) => [file.fileKey, file.modifiedAt, file.sizeBytes])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
  return createHash('sha256')
    .update(JSON.stringify(entries))
    .digest('hex')
    .slice(0, 32);
}

export { ARCHIVE_DIRNAME, isNodeError, listMarkdownFiles };
