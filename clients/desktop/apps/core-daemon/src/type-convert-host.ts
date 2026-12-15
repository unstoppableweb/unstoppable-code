import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import type { W5DaemonMetadataBindingOptions } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { gitReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { desktopSharedCanopyJsonWriter } from './canopy-json-source';

// Bounds the conversion's `rev-parse --git-common-dir` read, so a hung Git
// never holds the conversion's reservation open.
const REFERENCE_PROBE_TIMEOUT_MS = 30_000;

/**
 * The conversion to single-repo's host reach (CAN-9912): Electron's
 * `resolveWorkspaceReferenceRepoPath` over the worker plane's Git reader (the
 * main checkout of a linked worktree, else the folder as recorded, as when
 * Git fails), and the source repository's `canopy.json` through desktop-shared.
 */
export function daemonTypeConversion(
  git: GitRepositoryReader,
): NonNullable<W5DaemonMetadataBindingOptions['typeConversion']> {
  const referenceRoot = gitReferenceRepoRoot(git, REFERENCE_PROBE_TIMEOUT_MS);
  return {
    async resolveReferenceRepoPath(sourceRepoPath) {
      try {
        return await referenceRoot(sourceRepoPath);
      } catch {
        return sourceRepoPath;
      }
    },
    canopyJson: desktopSharedCanopyJsonWriter,
  };
}
