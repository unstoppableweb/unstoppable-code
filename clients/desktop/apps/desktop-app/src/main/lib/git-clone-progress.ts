import { repositoryNameFromCloneUrl } from '@canopy/protocol/remote-control/shell';
import type { CloneJobPhase } from '@canopy/desktop-shared/types';

import { parseGitCloneProgressLine } from '@canopy/core-runtime/node/git';
export {
  parseGitCloneProgressLine,
  type GitCloneProgressUpdate,
} from '@canopy/core-runtime/node/git';

/**
 * True for stderr lines that only report progress, so failures can surface
 * the lines that explain them (`fatal: …`) without the progress noise.
 */
export function isGitCloneProgressLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith('Cloning into') ||
    parseGitCloneProgressLine(trimmed) !== null ||
    /^remote: (?:Total|Enumerating|Counting|Compressing)\b/.test(trimmed)
  );
}

// Share of the overall bar each phase occupies. Receiving dominates wall time
// for large repositories, so it gets the widest band.
const PHASE_BANDS: Record<CloneJobPhase, readonly [number, number]> = {
  starting: [0, 0],
  counting: [0, 5],
  compressing: [5, 10],
  receiving: [10, 80],
  resolving: [80, 92],
  checkout: [92, 99],
  finishing: [99, 99],
};

/** Estimate overall clone progress (0-99) from a phase and its percentage. */
export function estimateClonePercent(
  phase: CloneJobPhase,
  phasePercent: number | null,
): number {
  const [start, end] = PHASE_BANDS[phase];
  return start + ((end - start) * (phasePercent ?? 0)) / 100;
}

/**
 * Remove URI user info before a remote is broadcast to renderers. Preserve
 * scp-style (`git@host:path`) remotes and local paths.
 */
export function redactRemoteUrlCredentials(remoteUrl: string): string {
  const trimmed = remoteUrl.trim();
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (!url.username && !url.password) return trimmed;
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return redactRemoteUrlCredentialsInText(trimmed);
  }
}

/** A display and destination name derived only from the remote path. */
export function inferCloneRepoName(remoteUrl: string): string {
  return repositoryNameFromCloneUrl(redactRemoteUrlCredentials(remoteUrl));
}

/** Remove URI user info echoed inside git's explanatory stderr text. */
export function redactRemoteUrlCredentialsInText(text: string): string {
  return text.replace(/\b([a-z][a-z\d+.-]*:\/\/)[^\s/?#'"<>]+@/gi, '$1');
}
