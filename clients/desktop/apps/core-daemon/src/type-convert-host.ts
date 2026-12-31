import type {
  GitChildEnvironment,
  GitRepositoryReader,
} from '@canopy/core-runtime/node/git/repository-reads';
import type { W5DaemonMetadataBindingOptions } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import { gitReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { desktopSharedCanopyJsonWriter } from './canopy-json-source';

const REFERENCE_PROBE_TIMEOUT_MS = 30_000;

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
