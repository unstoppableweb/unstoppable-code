import type { DiffStats } from '@canopy/desktop-shared/types';
import {
  parseGitNameStatusZ,
  parseGitNumstatZ,
  parseGitPathListZ,
  type GitChangeSetSample,
  type GitReadOutcome,
} from '@canopy/core-runtime/node/git';
import { parseDiffShortstat } from './git';
import { legacyEstimate, legacyOutput } from './legacy-changed-files';
import { quoteGitPath } from './git-quote';
import { MAX_UNTRACKED_FILES } from './untracked-line-estimate';

export interface LegacyDiffStatsReads {
  readonly shortstat: () => Promise<GitReadOutcome>;
  readonly quotePath: boolean | null;
}

export async function legacyDiffStats(
  repoPath: string,
  sample: GitChangeSetSample,
  { shortstat, quotePath }: LegacyDiffStatsReads,
): Promise<DiffStats> {
  const totals = sampleShortstatTotals(sample) ?? (await readTotals(shortstat));
  const untrackedOutput =
    quotePath === null
      ? ''
      : legacyOutput(sample.untracked, (stdout) =>
          parseGitPathListZ(stdout).map((path) =>
            quoteGitPath(path, quotePath),
          ),
        );
  if (!untrackedOutput) return totals;
  const files = untrackedOutput
    .split('\n')
    .filter(Boolean)
    .slice(0, MAX_UNTRACKED_FILES);
  const estimates = await legacyEstimate(sample)(repoPath, files);
  return {
    insertions: estimates.reduce(
      (total, estimate) => total + estimate.insertions,
      totals.insertions,
    ),
    deletions: totals.deletions,
  };
}

async function readTotals(
  shortstat: LegacyDiffStatsReads['shortstat'],
): Promise<DiffStats> {
  const outcome = await shortstat();
  if (!outcome.ok) throw outcome.error;
  return parseDiffShortstat(outcome.stdout);
}

export function nameStatusNeedsShortstat(stdout: string): boolean {
  let added = false;
  let deleted = false;
  for (const { code } of parseGitNameStatusZ(stdout)) {
    if (code.startsWith('R') || code.startsWith('C')) return true;
    added ||= code.startsWith('A');
    deleted ||= code.startsWith('D');
  }
  return added && deleted;
}

function sampleShortstatTotals(sample: GitChangeSetSample): DiffStats | null {
  const { nameStatus, numstat } = sample;
  if (!nameStatus.ok || !numstat.ok) return null;
  if (nameStatusNeedsShortstat(nameStatus.stdout)) return null;
  let insertions = 0;
  let deletions = 0;
  for (const record of parseGitNumstatZ(numstat.stdout)) {
    if (record.previousPath !== undefined) return null;
    insertions += Number.parseInt(record.added, 10) || 0;
    deletions += Number.parseInt(record.deleted, 10) || 0;
  }
  return { insertions, deletions };
}

export function untrackedListingNeedsQuotePath(stdout: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[^\u0000-\u007f]/.test(stdout);
}
