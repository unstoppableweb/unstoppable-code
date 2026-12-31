import { createHash } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import {
  assertMemoryPathContained,
  assertMemoryScopeLockHeld,
  assertMemoryWriteAdmitted,
  ensureOwnerOnlyMemoryDir,
  isNodeError,
  readMemoryFileBytes,
  writeNewMemoryFile,
  assertMemoryAccessContained,
} from '../memory-files';
import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';

function slug(value: string, maximum: number): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maximum)
    .replace(/-+$/g, '');
  return normalized || 'memory';
}

// The digest covers the source revision (path + original-content hash), so a
// changed source always stages under a fresh name: a ledger write that fails
// after staging can leave an orphan, but never an old entry aliasing new
// bytes.
export function stagedFilenameForSource(
  sourcePath: string,
  originalName: string,
  fileHash: string,
): string {
  const extension = extname(originalName);
  const originalStem = basename(originalName, extension);
  const pathSlug = slug(sourcePath.slice(0, -originalName.length), 72);
  const nameSlug = slug(originalStem, 48);
  const digest = createHash('sha256')
    .update(`${sourcePath}\0${fileHash}`)
    .digest('hex')
    .slice(0, 16);
  return `${pathSlug}-${nameSlug}-${digest}.md`;
}

export function prepareStagedMemoryContent(content: string): string {
  const normalizedContent = content.replace(/\r\n?/g, '\n').replace(/\0/g, '');
  return redactMemoryContent(normalizedContent);
}

/**
 * Atomically publishes already-prepared imported memory content verbatim without
 * overwriting unrelated bytes. Callers own normalization and redaction via
 * prepareStagedMemoryContent. With `createOnly`, any existing file at the
 * target path rejects with `EEXIST`; otherwise identical bytes already on disk
 * (for example after a failed ledger write) succeed idempotently while
 * different bytes still reject with `EEXIST`.
 */
export async function stageImportedMemory(options: {
  scopeDir: string;
  sourcePath: string;
  originalName: string;
  fileHash: string;
  content: string;
  previousStagedAs?: string;
  createOnly?: boolean;
}): Promise<string> {
  const filename = stagedFilenameForSource(
    options.sourcePath,
    options.originalName,
    options.fileHash,
  );
  const stagedAs = `imported/${filename}`;
  const targetPath = join(options.scopeDir, stagedAs);
  const expectedBytes = Buffer.from(options.content, 'utf8');
  await ensureOwnerOnlyMemoryDir(options.scopeDir, dirname(targetPath));
  try {
    await writeNewMemoryFile(options.scopeDir, targetPath, options.content);
  } catch (error) {
    if (
      options.createOnly ||
      !isNodeError(error, 'EEXIST') ||
      (await readMemoryFileBytes(targetPath, options.scopeDir))?.equals(
        expectedBytes,
      ) !== true
    ) {
      throw error;
    }
  }
  if (
    options.previousStagedAs !== undefined &&
    options.previousStagedAs !== stagedAs
  ) {
    const previous = join(options.scopeDir, options.previousStagedAs);
    await assertMemoryPathContained(options.scopeDir, dirname(previous));
    await assertMemoryScopeLockHeld();
    await assertMemoryAccessContained(options.scopeDir, previous);
    await assertMemoryWriteAdmitted();
    await unlink(previous).catch((error: unknown) => {
      if (!isNodeError(error, 'ENOENT')) {
        throw error;
      }
    });
  }
  return stagedAs;
}
