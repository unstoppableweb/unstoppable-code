import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git';
import { createCoreWorkspaceAdhocJoinOptionsModule } from '@canopy/core-runtime/node/workspace/adhoc-join-options';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { countCommittedArchivedContainersForWorkspace } from './personal-upgrade-list';

export interface DaemonAdhocJoinOptionsModuleOptions {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly gitProbeTimeoutMs: number;
}

export function createDaemonAdhocJoinOptionsModule(
  options: DaemonAdhocJoinOptionsModuleOptions,
): RuntimeModule {
  return createCoreWorkspaceAdhocJoinOptionsModule({
    dataRoot: options.dataRoot,
    pathFlavor: options.os === 'win32' ? 'win32' : 'posix',
    normalizer: options.normalizer,
    countArchivedContainers: (workspaceId) =>
      countCommittedArchivedContainersForWorkspace(
        options.dataRoot,
        workspaceId,
      ),
    readOriginUrl: async (repoPath, signal) => {
      const timeout = AbortSignal.timeout(options.gitProbeTimeoutMs);
      const effectiveSignal = signal
        ? AbortSignal.any([timeout, signal])
        : timeout;
      try {
        const line = (
          await options.git.read({ kind: 'origin-url' }, repoPath, {
            signal: effectiveSignal,
            environment: undefined,
          })
        ).split('\n')[0];
        return line?.trim() || null;
      } catch {
        return null;
      }
    },
  });
}
