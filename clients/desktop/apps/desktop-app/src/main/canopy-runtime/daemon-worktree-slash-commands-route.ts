import type { CoreWorktreeSlashCommandsListResult } from '@canopy/protocol/canopy-core';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import { isDaemonWorktreeFolderId } from './daemon-worktree-read-route';
import {
  errorPayload,
  onDaemonSharedFailClosed,
} from './electron-daemon-worktree-access';

/**
 * `editor:list-slash-commands` (CAN-8398): a worktree's saved slash commands
 * from `core.worktree.slashCommands.list` on macOS, Linux and Windows. The
 * caller's grant is checked in main before this runs; the daemon session is
 * main's own. A reserved, app-managed or cowork workspace, or a daemon that
 * does not advertise the read, reads `inProcess`. A latched, unreachable or
 * lease-lapsed daemon refuses as unavailable with nothing read in process.
 * Any other refusal reads as nothing saved, as main's own read answered.
 */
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
