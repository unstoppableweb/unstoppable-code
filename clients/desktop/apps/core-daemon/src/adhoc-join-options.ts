import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git';
import type { CanopyJsonSourcePort } from '@canopy/core-runtime/node/script/canopy-json-port';
import {
  createCoreWorkspaceAdhocJoinOptionsModule,
  type CoreWorkspaceAdhocJoinOptionsModuleOptions,
} from '@canopy/core-runtime/node/workspace/adhoc-join-options';
import { gitReferenceRepoRoot } from '@canopy/core-runtime/node/workspace/daemon-workspace-instructions';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { desktopSharedCanopyJsonSource } from './canopy-json-source';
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
  readonly canopyJson?: CanopyJsonSourcePort;
  readonly repoRoot?: (
    sourceRepoPath: string,
    signal?: AbortSignal,
  ) => Promise<string>;
}

export function createDaemonAdhocJoinOptionsModule(
  options: DaemonAdhocJoinOptionsModuleOptions,
): RuntimeModule {
  return createCoreWorkspaceAdhocJoinOptionsModule(
    daemonRepositorySelectionOptions(options),
  );
}

export function daemonRepositorySelectionOptions(
  options: DaemonAdhocJoinOptionsModuleOptions,
): CoreWorkspaceAdhocJoinOptionsModuleOptions & {
  readonly os: PlatformOperatingSystem;
} {
  const defaultRepoRoot = gitReferenceRepoRoot(
    options.git,
    options.gitProbeTimeoutMs,
  );
  return {
    dataRoot: options.dataRoot,
    os: options.os,
    pathFlavor: options.os === 'win32' ? 'win32' : 'posix',
    normalizer: options.normalizer,
    canopyJson: options.canopyJson ?? desktopSharedCanopyJsonSource,
    repoRoot:
      options.repoRoot ??
      ((sourceRepoPath, signal) => defaultRepoRoot(sourceRepoPath, signal)),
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
  };
}
