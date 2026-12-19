import type {
  GitChildEnvironment,
  GitRepositoryReader,
} from '@canopy/core-runtime/node/git/repository-reads';
import type { W5DaemonMetadataBindingOptions } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { gitReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { desktopSharedCanopyJsonWriter } from './canopy-json-source';

// Bounds the conversion's `rev-parse --git-common-dir` read, so a hung Git
// never holds the conversion's reservation open.
const REFERENCE_PROBE_TIMEOUT_MS = 30_000;

/**
 * Electron's `resolveWorkspaceReferenceRepoPath` over the worker plane's Git
 * reader: the main checkout of a linked worktree, else the folder as
 * recorded, as when Git fails. `environment` is a request's forwarded Git
 * environment (worktree repair, CAN-10303); undefined keeps the daemon's.
 */
export function daemonReferenceRepoPath(
  git: GitRepositoryReader,
): (
  sourceRepoPath: string,
  environment?: GitChildEnvironment,
) => Promise<string> {
  const referenceRoot = gitReferenceRepoRoot(git, REFERENCE_PROBE_TIMEOUT_MS);
  return async (sourceRepoPath, environment) => {
    try {
      return await referenceRoot(sourceRepoPath, undefined, environment);
    } catch {
      return sourceRepoPath;
    }
  };
}

/**
 * The conversion to single-repo's host reach (CAN-9912): the reference
 * checkout above, and the source repository's `canopy.json` through
 * desktop-shared.
 */
export function daemonTypeConversion(
  git: GitRepositoryReader,
): NonNullable<W5DaemonMetadataBindingOptions['typeConversion']> {
  const referenceRepoPath = daemonReferenceRepoPath(git);
  return {
    resolveReferenceRepoPath: (sourceRepoPath) =>
      referenceRepoPath(sourceRepoPath),
    canopyJson: desktopSharedCanopyJsonWriter,
  };
}
