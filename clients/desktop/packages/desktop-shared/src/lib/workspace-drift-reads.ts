import type { WorkspaceDriftSummary } from '../types';

export interface WorkspaceDriftRead {
  readonly key: string;
  readonly summary: WorkspaceDriftSummary | null;
}

export function mergeWorkspaceDriftReads(
  previous: Readonly<Record<string, WorkspaceDriftSummary>>,
  reads: readonly WorkspaceDriftRead[],
): Record<string, WorkspaceDriftSummary> {
  const next: Record<string, WorkspaceDriftSummary> = {};
  for (const { key, summary } of reads) {
    const known = summary ?? previous[key];
    if (known) next[key] = known;
  }
  return next;
}
