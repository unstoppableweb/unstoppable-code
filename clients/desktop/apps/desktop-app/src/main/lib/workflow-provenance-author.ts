import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';
import {
  workflowActorForChat,
  type WorkflowActor,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceChat,
} from '@canopy/protocol/pipelines';

export function workflowAuthorForAgentChat({
  projectId,
  worktreeId,
  chatId,
}: WorkflowProvenanceChat): WorkflowProvenanceAuthor {
  const chat = { projectId, worktreeId, chatId };
  const actor: WorkflowActor =
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    worktreeId === PIPELINE_EDITOR_WORKTREE_ID
      ? { kind: 'workflow_assistant', chat }
      : workflowActorForChat(chat);
  return { actor, via: 'agent_tool' };
}
