import type { RuntimeModule } from '@canopy/core-runtime';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git/repository-reads';
import {
  createCoreWorktreeRemovalAdmissionModule,
  createWorktreeRemovalAdmissionReader,
} from '@canopy/core-runtime/node/worktree/removal-admission';
import { gitReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import { CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS } from '@canopy/protocol/canopy-core';
import {
  WORKTREE_REMOVAL_HELD_MESSAGE,
  type WorktreeRemovalSlots,
} from './worktree-removal-slots';
import {
  desktopSharedCanopyJsonSource,
  desktopSharedWorkspaceConfigNormalizer,
} from './canopy-json-source';

const DEFAULT_GIT_PROBE_TIMEOUT_MS = 30_000;

export const CORE_WORKTREE_REMOVAL_ADMISSION_CALLER_GRANTS = [
  CORE_WORKTREE_REMOVAL_ADMISSION_GRANTS.read,
] as const;

export function createDaemonWorktreeRemovalAdmissionModule(options: {
  readonly dataRoot: string;
  readonly gitReader: () => GitRepositoryReader | undefined;
  readonly probeTimeoutMs?: number;
  readonly removalSlots?: Pick<WorktreeRemovalSlots, 'settled' | 'holds'>;
}): RuntimeModule {
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_GIT_PROBE_TIMEOUT_MS;
  const { removalSlots } = options;
  const sources = createWorktreeRemovalAdmissionReader({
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
  });
  return createCoreWorktreeRemovalAdmissionModule({
    async check(params, signal) {
      await removalSlots?.settled();
      const held = params.worktreeIds.find(
        (worktreeId) =>
          removalSlots?.holds(params.workspaceId, worktreeId) === true,
      );
      return held === undefined
        ? sources.check(params, signal)
        : {
            status: 'refused',
            worktreeId: held,
            reason: 'source-unavailable',
            message: WORKTREE_REMOVAL_HELD_MESSAGE,
          };
    },
  });
}
