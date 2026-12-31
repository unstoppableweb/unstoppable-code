import { isPipelineEditorTurnTarget } from '@canopy/desktop-shared/types';

export function isWorkflowAssistantChat(chat: {
  projectId: string;
  worktreeId: string;
}): boolean {
  return isPipelineEditorTurnTarget(chat.projectId, chat.worktreeId);
}

export function runAgentAuthor<
  T extends { chat: { projectId: string; worktreeId: string } },
>(author: T | undefined): T | undefined {
  return author === undefined || isWorkflowAssistantChat(author.chat)
    ? undefined
    : author;
}
