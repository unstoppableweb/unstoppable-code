import {
  type CanopyWorkspaceScope,
  type WorkerSharedArtifactSourcePageTitleResult,
  type WorkerSharedArtifactSourcePrepareResult,
  type WorkerSharedArtifactSourceResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  prepareSharedArtifactSourceInDaemon,
  readSharedArtifactPageTitleInDaemon,
  resolveSharedArtifactSourceInDaemon,
} from './daemon-shared-artifact-source-route';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { requireDesktopScope } from './worker-filesystem-adapter';

function validatedDaemonScope(
  scope: CanopyWorkspaceScope,
): CanopyWorkspaceScope {
  const { projectId, worktreeId } = requireDesktopScope(scope);
  return {
    workspaceId: projectId,
    worktreeId,
    ...(scope.organizationId === undefined
      ? {}
      : { organizationId: scope.organizationId }),
  };
}

export function createWorkerSharedArtifactAdapter(): DesktopDomainAdapter {
  return {
    queries: {
      'worker.sharedArtifact.source.resolve': async (
        params,
      ): Promise<WorkerSharedArtifactSourceResolveResult> => {
        const scope = validatedDaemonScope(params.scope);
        return resolveSharedArtifactSourceInDaemon({ ...params, scope });
      },
      'worker.sharedArtifact.source.prepare': async (
        params,
      ): Promise<WorkerSharedArtifactSourcePrepareResult> => {
        const scope = validatedDaemonScope(params.scope);
        return prepareSharedArtifactSourceInDaemon({ ...params, scope });
      },
      'worker.sharedArtifact.source.pageTitle': async (
        params,
      ): Promise<WorkerSharedArtifactSourcePageTitleResult> => {
        const scope = validatedDaemonScope(params.scope);
        return readSharedArtifactPageTitleInDaemon({ ...params, scope });
      },
    },
  };
}
