import type { CanopyCapabilities } from '@canopy/app-core';
import type { WorkspaceSettingsDangerCopy } from '@canopy/ui-shared/components';

export type CloudSidebarRowKind = 'cowork' | 'git' | 'task';

export interface CloudSidebarRowOptions {
  readonly taskDelete?: boolean;
  readonly offline?: boolean;
}

export function cloudSidebarRowCapabilities(
  base: CanopyCapabilities,
  kind: CloudSidebarRowKind,
  options: CloudSidebarRowOptions = {},
): CanopyCapabilities {
  const { worktreeRetention: _removed, ...host } = base;
  void _removed;
  return {
    ...host,
    ...(kind === 'task' && options.taskDelete === true
      ? { worktreeRetention: 'archive-or-delete' as const }
      : {}),
    localExecution: false,
    terminalPty: false,
    fileSystemAccess: 'none',
    pipelines: 'read-only',
    scriptActions: false,
    nativeWorktreeOpen: false,
    workspaceCreation: false,
    workspaceReordering: kind !== 'task' && options.offline !== true,
    workspaceMoveToOrganization: false,
    workspaceSettings: kind === 'task' ? false : 'details',
    workspaceRemoval: kind === 'task' ? false : 'delete',
    itemGrouping: false,
    worktreeReordering: false,
    worktreePinning: false,
    worktreeRemoval: kind === 'task' ? 'archive' : false,
    projectDeletionDiscard: false,
    worktreeDiscard: false,
    worktreeBranching: false,
    worktreeMetadata: false,
    worktreeSplitPr: false,
    worktreeBranchGrouping: false,
    worktreeRepositoryAttachment: false,
    worktreePrAgentHelpers: false,
    wholeWorktreeDiff: false,
    worktreeCreation: kind === 'cowork',
    ...(kind === 'git' ? { workspaceContents: false } : {}),
  };
}

export const CLOUD_PROJECT_DANGER_COPY: WorkspaceSettingsDangerCopy = {
  title: 'Delete project',
  description:
    'Moves the project to Archived and deleted. You can restore it there on the web.',
  confirmDescription:
    'You can restore it from Archived and deleted on the web.',
};
