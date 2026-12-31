import type { WorktreeSummaryData } from '../types';
import { stableHash } from './stable-hash';

export function worktreeSummaryContentHash(
  summary: WorktreeSummaryData,
): string {
  return stableHash({
    title: summary.title.trim(),
    description: summary.description.trim(),
    highlights: summary.highlights.map((entry) => entry.trim()),
    repos: (summary.repos ?? []).map((repo) => ({
      name: repo.name.trim(),
      description: repo.description.trim(),
    })),
  });
}
