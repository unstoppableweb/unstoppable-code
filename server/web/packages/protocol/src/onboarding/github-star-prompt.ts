import { isOnboardingObject, normalizeTimestamp } from './shared';

export interface GitHubStarPromptRecord {
  version: 1;
  promptsSent: number;
  shownAt?: string;
  dismissedAt?: string;
  starredAt?: string;
}

export const GITHUB_STAR_PROMPT_THRESHOLD = 5;

const TIMESTAMP_KEYS = ['shownAt', 'dismissedAt', 'starredAt'] as const;

export function normalizeGitHubStarPromptRecord(
  value: unknown,
): GitHubStarPromptRecord | undefined {
  if (
    !isOnboardingObject(value) ||
    value.version !== 1 ||
    typeof value.promptsSent !== 'number' ||
    !Number.isSafeInteger(value.promptsSent) ||
    value.promptsSent < 0
  ) {
    return undefined;
  }
  const result: GitHubStarPromptRecord = {
    version: 1,
    promptsSent: value.promptsSent,
  };
  for (const key of TIMESTAMP_KEYS) {
    const timestamp = normalizeTimestamp(value[key]);
    if (timestamp !== undefined) result[key] = timestamp;
  }
  return result;
}

export function mergeGitHubStarPromptRecords(
  current: GitHubStarPromptRecord,
  incoming: GitHubStarPromptRecord,
): GitHubStarPromptRecord {
  const merged: GitHubStarPromptRecord = {
    ...current,
    promptsSent: Math.max(current.promptsSent, incoming.promptsSent),
  };
  for (const key of TIMESTAMP_KEYS) {
    const timestamp = incoming[key];
    if (
      timestamp !== undefined &&
      (merged[key] === undefined || timestamp > merged[key])
    ) {
      merged[key] = timestamp;
    }
  }
  return merged;
}

export function isGitHubStarPromptRecordRetired(
  record: GitHubStarPromptRecord,
): boolean {
  return record.dismissedAt !== undefined || record.starredAt !== undefined;
}

export const STAR_SOURCE_REPOSITORY_FAILURE_REASONS = [
  'unavailable',
  'not_installed',
  'not_authenticated',
  'failed',
] as const;

export type StarSourceRepositoryFailureReason =
  (typeof STAR_SOURCE_REPOSITORY_FAILURE_REASONS)[number];

export type StarSourceRepositoryResult =
  | { starred: true }
  | { starred: false; reason: StarSourceRepositoryFailureReason };
