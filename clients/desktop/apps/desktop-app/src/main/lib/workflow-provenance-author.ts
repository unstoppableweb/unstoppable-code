import {
  workflowActorForChat,
  type WorkflowActor,
  type WorkflowProvenanceAuthor,
  type WorkflowProvenanceChat,
} from '@canopy/protocol/pipelines';
import { isWorkflowAssistantChat } from './workflow-assistant-authorship';

export function workflowAuthorForAgentChat({
  projectId,
  worktreeId,
  chatId,
}: WorkflowProvenanceChat): WorkflowProvenanceAuthor {
  const chat = { projectId, worktreeId, chatId };
  const actor: WorkflowActor = isWorkflowAssistantChat(chat)
    ? { kind: 'workflow_assistant', chat }
    : workflowActorForChat(chat);
  return { actor, via: 'agent_tool' };
}
