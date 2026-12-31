import type { RuntimeModule } from '@canopy/core-runtime';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import {
  createCoreWorktreeRemovalAdmissionModule,
  createWorktreeRemovalAdmissionReader,
} from '@canopy/core-runtime/node/worktree/removal-admission';
import { gitReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS } from '@canopy/protocol/canopy-core';
import {
  desktopSharedCanopyJsonSource,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';

const DEFAULT_GIT_PROBE_TIMEOUT_MS = 30_000;

/** Only the launching desktop's proven peer gets it (`connectionCaller`). */
export const CORE_WORKTREE_REMOVAL_ADMISSION_CALLER_GRANTS = [
  CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS.read,
] as const;

/**
 * Read-only worktree removal source admission (CAN-9912 L6 row 67,
 * `worktree:check-removal-admission`): core-daemon inspects W5 metadata,
 * archived-container descriptors, and read-only Git `rev-parse
 * --git-common-dir` on macOS, Linux and Windows, and never writes or takes a
 * mutation fence.
 */
export function createDaemonWorktreeRemovalAdmissionModule(options: {
  readonly dataRoot: string;
  readonly gitReader: () => GitRepositoryReader | undefined;
  readonly probeTimeoutMs?: number;
}): RuntimeModule {
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_GIT_PROBE_TIMEOUT_MS;
  return createCoreWorktreeRemovalAdmissionModule(
    createWorktreeRemovalAdmissionReader({
      dataRoot: options.dataRoot,
      canopyJson: desktopSharedCanopyJsonSource,
      normalizer: desktopSharedWorkspaceConfigNormalizer,
      resolveReferenceRepoPath: (repositoryPath): Promise<string> => {
        const git = options.gitReader();
        return git
          ? gitReferenceRepoRoot(git, timeoutMs)(repositoryPath)
          : Promise.resolve(repositoryPath);
      },
      probeGitCommonDir: (repositoryPath, signal): Promise<string> => {
        const git = options.gitReader();
        if (!git) return Promise.reject(new Error('Git is not ready yet.'));
        return git.read({ kind: 'common-dir' }, repositoryPath, {
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          environment: undefined,
        });
      },
      readGitRefObject: (repositoryPath, ref, signal): Promise<string> => {
        const git = options.gitReader();
        if (!git) return Promise.reject(new Error('Git is not ready yet.'));
        return git.read(
          { kind: 'ref-object', ref, isolated: true },
          repositoryPath,
          {
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            environment: undefined,
          },
        );
      },
    }),
  );
}
