import {
  classifyCloudFileRootId,
  type CloudFileRootClassification,
} from '@canopy/protocol/cloud-session';
import { isCloudLocalId } from '@/lib/canopy-client/cloud-local-id';
import type { RemoteControlPanelProps } from './remote-control-panel-stub';
import type {
  RemoteControlFileRootEntity,
  RemoteControlSessionShellState,
} from './remote-control-types';

export function cloudFileRootOf(
  projectId: string,
  rootId: string | undefined,
): CloudFileRootClassification | null {
  return rootId !== undefined && isCloudLocalId(projectId)
    ? classifyCloudFileRootId(rootId)
    : null;
}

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
