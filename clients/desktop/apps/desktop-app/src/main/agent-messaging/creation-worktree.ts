import { IPC_CHANNELS, type TaskCreator } from '@canopy/desktop-shared/types';
import { needsRepairEventFor } from '../app-advisor/presentation-held-back';
import { AgentChatSendError } from './send-orchestration';
import { getMainWindow } from '../lib/main-window-focus';
import { startProjectWorktreePostCreateSetup } from '../lib/project-worktree-runtime';
import { IdentifierValidationError } from '../lib/validation';
import { sendToWindow } from '../lib/window-send';
import { readWorkspaceWorktrees } from '../lib/workspace-persistence';
import { startWorkspaceWorktreePostCreateSetup } from '../lib/workspace-worktree-runtime';
import { createWorktreeFromSelection } from '../lib/worktree-creation';
import { WorktreeCreationRefusedError } from '@canopy/core-runtime/node/worktree/worktree-creation-selection';

export async function createAgentTaskWorktree(input: {
  projectId: string;
  workspaceKind: 'single-repo' | 'multi-repo';
  branchName?: string;
  baseBranch?: string;
  baseTaskId?: string;
  createdBy?: TaskCreator;
  background?: true;
}): Promise<string> {
  let outcome;
  try {
    outcome = await createWorktreeFromSelection({
      workspaceId: input.projectId,
      workspaceKind: input.workspaceKind,
      branch: input.branchName
        ? { kind: 'new', branchName: input.branchName }
        : { kind: 'default' },
      base: input.baseTaskId
        ? { kind: 'worktree', baseWorktreeId: input.baseTaskId }
        : input.baseBranch
          ? { kind: 'branch', baseBranch: input.baseBranch }
          : { kind: 'repository-default' },
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      startPostCreateSetup: true,
      startProjectPostCreateSetup: startProjectWorktreePostCreateSetup,
      startWorkspacePostCreateSetup: startWorkspaceWorktreePostCreateSetup,
      getWindow: getMainWindow,
      deferGitSetup: true,
      onGitReady: (payload) =>
        sendToWindow(getMainWindow(), IPC_CHANNELS.worktreeGitReady, payload),
      onGitFailed: (payload) =>
        sendToWindow(getMainWindow(), IPC_CHANNELS.worktreeGitFailed, payload),
      onNeedsRepair: (payload) =>
        sendToWindow(
          getMainWindow(),
          IPC_CHANNELS.worktreeNeedsRepair,
          needsRepairEventFor(payload, input.background === true),
        ),
    });
  } catch (error) {
    if (
      error instanceof WorktreeCreationRefusedError ||
      error instanceof IdentifierValidationError
    )
      throw new AgentChatSendError('validation_failed', error.message);
    throw error;
  }
  if (outcome.status === 'needs-repair')
    throw new AgentChatSendError(
      'target_not_ready',
      'The project needs repair before a task can be created.',
    );
  sendToWindow(getMainWindow(), IPC_CHANNELS.workspaceWorktreesUpdated, {
    workspaceId: input.projectId,
    worktrees: await readWorkspaceWorktrees(input.projectId),
  });
  return outcome.record.worktreeId;
}
