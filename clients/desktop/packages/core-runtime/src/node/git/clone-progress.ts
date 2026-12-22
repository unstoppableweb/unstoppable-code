import type { CoreCloneJobPhase as CloneJobPhase } from '@canopy/protocol/canopy-core';
/** One parsed `git clone --progress` status line. */
export interface GitCloneProgressUpdate {
  phase: Exclude<CloneJobPhase, 'starting' | 'finishing'>;
  percent: number | null;
  processed: number | null;
  total: number | null;
  received: string | null;
  throughput: string | null;
}

const PHASE_LABELS: ReadonlyArray<{
  label: string;
  phase: GitCloneProgressUpdate['phase'];
}> = [
  { label: 'Enumerating objects', phase: 'counting' },
  { label: 'Counting objects', phase: 'counting' },
  { label: 'Compressing objects', phase: 'compressing' },
  { label: 'Receiving objects', phase: 'receiving' },
  { label: 'Resolving deltas', phase: 'resolving' },
  { label: 'Updating files', phase: 'checkout' },
  { label: 'Checking out files', phase: 'checkout' },
  // Git LFS smudging during checkout.
  { label: 'Filtering content', phase: 'checkout' },
];

const PROGRESS_LINE_RE =
  /^(?:remote:\s+)?([A-Za-z ]+?):\s+(?:(\d{1,3})%\s+\((\d+)\/(\d+)\)|(\d+))(?:,\s+([\d.]+\s+[KMGT]?i?B)\s+\|\s+([\d.]+\s+[KMGT]?i?B\/s))?/;

/**
 * Parse one CR/LF-delimited line of `git clone --progress` stderr. Returns
 * null for anything that is not a recognized phase update.
 */
export function parseGitCloneProgressLine(
  line: string,
): GitCloneProgressUpdate | null {
  const match = PROGRESS_LINE_RE.exec(line.trim());
  if (!match) return null;
  const phase = PHASE_LABELS.find(
    (entry) => entry.label === match[1].trim(),
  )?.phase;
  if (!phase) return null;
  if (match[2] !== undefined) {
    const percent = Number(match[2]);
    if (percent > 100) return null;
    return {
      phase,
      percent,
      processed: Number(match[3]),
      total: Number(match[4]),
      received: match[6] ?? null,
      throughput: match[7] ?? null,
    };
  }
  return {
    phase,
    percent: null,
    processed: Number(match[5]),
    total: null,
    received: null,
    throughput: null,
  };
}
