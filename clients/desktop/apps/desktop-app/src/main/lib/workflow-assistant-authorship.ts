import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';

/** Whether `chat` is a workflow assistant (Pipeline Editor) chat. */
export function isWorkflowAssistantChat(chat: {
  projectId: string;
  worktreeId: string;
}): boolean {
  return (
    chat.projectId === PIPELINE_EDITOR_PROJECT_ID &&
    chat.worktreeId === PIPELINE_EDITOR_WORKTREE_ID
  );
}

/**
 * The agent author a run acts for, from a stored schedule or workflow
 * author: none for a workflow assistant chat. Its edits count as the
 * person's, and a closed assistant tab is gone for good, so a run never
 * depends on one. New records never name one; an older record that does is
 * the person's, since who started that turn can't be known.
 */
export function runAgentAuthor<
  T extends { chat: { projectId: string; worktreeId: string } },
>(author: T | undefined): T | undefined {
  return author === undefined || isWorkflowAssistantChat(author.chat)
    ? undefined
    : author;
}
