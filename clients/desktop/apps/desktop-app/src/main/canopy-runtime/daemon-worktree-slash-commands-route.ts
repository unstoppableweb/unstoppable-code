import type { CoreWorktreeSlashCommandsListResult } from '@canopy/protocol/canopy-core';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { isDaemonWorktreeFolderId } from './daemon-worktree-read-route';
import {
  errorPayload,
  onDaemonSharedFailClosed,
} from './electron-daemon-worktree-access';

export async function listWorktreeSlashCommandsInDaemon(
  params: { readonly workspaceId: string; readonly worktreeId: string },
  inProcess: () => Promise<CoreWorktreeSlashCommandsListResult>,
): Promise<CoreWorktreeSlashCommandsListResult> {
  if (
    !isDaemonWorktreeFolderId(params.workspaceId) ||
    isCoworkWorkspace(params.workspaceId)
  )
    return inProcess();
  let answer: CoreWorktreeSlashCommandsListResult | null;
  try {
    answer = await onDaemonSharedFailClosed(
      'core.worktree.slashCommands.list',
      (session) =>
        session.query('core.worktree.slashCommands.list', {
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
        }),
    );
  } catch (error) {
    if (errorPayload(error)?.kind === 'unavailable') throw error;
    return { discovered: false, commands: [] };
  }
  return answer ?? inProcess();
}
