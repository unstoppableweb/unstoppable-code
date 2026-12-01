import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlFileRootEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

/**
 * Portal file-tree helpers, relocated out of the (deleted) `portal-file-explorer`
 * panel when the web Code tab adopted the shared `@canopy/ui-app` FileViewer
 * (CAN-746). Consumed by the activity rail's Files tab.
 */

/**
 * Composite key directory listings are cached under, shared by every writer
 * and reader of `fileTree`/`fileTreeTruncated`: the Files tab, the cloud
 * hook's load generations and invalidation prefix, and the `/state`
 * projections (`fileKeyFor`, CAN-1234) all agree on `${rootId}:${relativeDir}`.
 */
export function fileTreeCacheKey(
  fileRootLocalId: string,
  relativeDir: string,
): string {
  return `${fileRootLocalId}:${relativeDir}`;
}

export function listFileRootsForTarget(
  state: RemoteControlSessionShellState,
  worktreeLocalId: string | undefined,
): RemoteControlFileRootEntity[] {
  return state.fileRoots.filter(
    (r) => !worktreeLocalId || r.worktreeLocalId === worktreeLocalId,
  );
}

export function buildRemoteControlFileDirectoryCommand(input: {
  workspaceLocalId: string;
  worktreeLocalId: string;
  fileRootLocalId: string;
  relativeDir: string;
  wake?: boolean;
}): Parameters<NonNullable<RemoteControlPanelProps['onSendCommand']>>[0] {
  return {
    type: 'portal.file.directory',
    target: {
      workspaceLocalId: input.workspaceLocalId,
      worktreeLocalId: input.worktreeLocalId,
      fileRootLocalId: input.fileRootLocalId,
    },
    payload: {
      projectId: input.workspaceLocalId,
      worktreeId: input.worktreeLocalId,
      repoId: input.fileRootLocalId,
      fileRootLocalId: input.fileRootLocalId,
      relativeDir: input.relativeDir,
      ...(input.wake === undefined ? {} : { wake: input.wake }),
    },
  };
}
