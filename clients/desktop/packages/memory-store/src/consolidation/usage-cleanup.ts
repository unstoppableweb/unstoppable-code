import { access, readdir } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  memoryFileIdentity,
  topicIdentity,
} from '@canopy/memory-consolidation/topic-identity';
import { assertMemoryAccessContained } from '../memory-files';
import { deleteUsageEntries } from '../usage';

const TOPICS_PREFIX = 'topics/';

function isSafeFileKey(scopeDir: string, fileKey: string): boolean {
  const relativePath = relative(scopeDir, join(scopeDir, fileKey));
  return (
    relativePath.length > 0 &&
    !isAbsolute(relativePath) &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${sep}`)
  );
}

function isDefinitiveAbsenceError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function fileKeyExists(
  scopeDir: string,
  fileKey: string,
): Promise<boolean> {
  if (!isSafeFileKey(scopeDir, fileKey)) {
    return false;
  }
  try {
    const path = join(scopeDir, fileKey);
    await assertMemoryAccessContained(scopeDir, path);
    await access(path);
    return true;
  } catch (error) {
    return !isDefinitiveAbsenceError(error);
  }
}

async function topicIdentities(scopeDir: string): Promise<Set<string> | null> {
  try {
    const path = join(scopeDir, 'topics');
    await assertMemoryAccessContained(scopeDir, path);
    const names = await readdir(path);
    return new Set(names.map(topicIdentity));
  } catch (error) {
    return isDefinitiveAbsenceError(error) ? new Set() : null;
  }
}

/**
 * Deletes usage rows whose files are gone. Topic rows are keyed by topic
 * identity (case-folded), so a topic row is stale only when no file in
 * `topics/` has that identity.
 */
export async function deleteStaleUsageRows(
  scopeDir: string,
  fileKeys: Iterable<string>,
  shouldContinue?: () => boolean | Promise<boolean>,
): Promise<void> {
  const staleKeys: string[] = [];
  let topics: Set<string> | null | undefined;
  for (const fileKey of Array.from(fileKeys)) {
    const identity = memoryFileIdentity(fileKey);
    const topicName = identity.startsWith(TOPICS_PREFIX)
      ? identity.slice(TOPICS_PREFIX.length)
      : null;
    if (
      topicName !== null &&
      !topicName.includes('/') &&
      isSafeFileKey(scopeDir, fileKey)
    ) {
      topics ??= await topicIdentities(scopeDir);
      if (topics !== null && !topics.has(topicName)) staleKeys.push(fileKey);
      continue;
    }
    if (!(await fileKeyExists(scopeDir, fileKey))) {
      staleKeys.push(fileKey);
    }
  }
  if (staleKeys.length === 0) {
    return;
  }
  if (shouldContinue && !(await shouldContinue())) return;
  await deleteUsageEntries(scopeDir, staleKeys, shouldContinue);
}
