import { CHAT_HISTORY_PROFILE_FILE_KEY } from './chat-history-profile';
import type { ConsolidationInputFile } from './input';
import { MAX_UNUSED_DAYS } from './limits';
import { memoryFileIdentity } from './topic-identity';

const DAY_MS = 24 * 60 * 60 * 1_000;

export function parseTimestamp(value: string | null): number {
  if (value === null) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function compareUsageForRetention(
  left: Pick<ConsolidationInputFile, 'fileKey' | 'usage'>,
  right: Pick<ConsolidationInputFile, 'fileKey' | 'usage'>,
): number {
  return (
    right.usage.usageCount - left.usage.usageCount ||
    parseTimestamp(right.usage.lastUsedAt) -
      parseTimestamp(left.usage.lastUsedAt) ||
    left.fileKey.localeCompare(right.fileKey)
  );
}

export function shouldPruneMemoryFile(options: {
  fileKey: string;
  usageCount: number;
  createdAt: string;
  modifiedAt: string;
  trackingSince: string | null;
  now: Date;
}): boolean {
  if (
    options.fileKey === 'MEMORY.md' ||
    (!options.fileKey.startsWith('topics/') &&
      !options.fileKey.startsWith('inbox/')) ||
    options.usageCount !== 0 ||
    memoryFileIdentity(options.fileKey) === CHAT_HISTORY_PROFILE_FILE_KEY
  ) {
    return false;
  }

  const nowMs = options.now.getTime();

  if (options.trackingSince === null) {
    return false;
  }
  const trackingSinceMs = Date.parse(options.trackingSince);
  if (
    !Number.isFinite(trackingSinceMs) ||
    nowMs - trackingSinceMs < MAX_UNUSED_DAYS * DAY_MS
  ) {
    return false;
  }
  const createdAt = Date.parse(options.createdAt);
  const modifiedAt = Date.parse(options.modifiedAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(modifiedAt)) {
    return false;
  }

  const ageMs = nowMs - createdAt;
  const unmodifiedMs = nowMs - modifiedAt;
  return (
    ageMs >= MAX_UNUSED_DAYS * DAY_MS &&
    unmodifiedMs >= MAX_UNUSED_DAYS * DAY_MS
  );
}

const FILE_KEY_BOUNDARY = /[A-Za-z0-9._-]/;

export function lineReferencesFileKey(line: string, fileKey: string): boolean {
  const foldedLine = line.toLowerCase();
  const foldedKey = fileKey.toLowerCase();
  let index = foldedLine.indexOf(foldedKey);
  while (index !== -1) {
    const before = index === 0 ? '' : foldedLine.charAt(index - 1);
    const after = foldedLine.charAt(index + foldedKey.length);
    if (!FILE_KEY_BOUNDARY.test(before) && !FILE_KEY_BOUNDARY.test(after)) {
      return true;
    }
    index = foldedLine.indexOf(foldedKey, index + 1);
  }
  return false;
}

export function stripPrunedIndexLines(
  memoryMd: string,
  prunedTopics: ConsolidationInputFile[],
): string {
  if (prunedTopics.length === 0) {
    return memoryMd;
  }
  const prunedKeys = prunedTopics.map((file) => file.fileKey);
  return memoryMd
    .split('\n')
    .filter(
      (line) => !prunedKeys.some((key) => lineReferencesFileKey(line, key)),
    )
    .join('\n');
}
