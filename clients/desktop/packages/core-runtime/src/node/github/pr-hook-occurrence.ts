import type { PersistedPrSnapshotFileV1 } from '@canopy/protocol/github-pr-state';

const OCCURRENCE = /^github:(.+)#(\d+):/;

export function prHookOccurrenceKey(
  snapshot: PersistedPrSnapshotFileV1,
  triggerName: string,
  savedBefore: string,
): string {
  return `github:${snapshot.repository.fullName}#${snapshot.pr.number}:${triggerName}:after:${savedBefore}`;
}

export function prHookOccurrencePullRequest(
  occurrenceKey: string,
): { repository: string; number: number } | null {
  const match = OCCURRENCE.exec(occurrenceKey);
  return match ? { repository: match[1], number: Number(match[2]) } : null;
}
