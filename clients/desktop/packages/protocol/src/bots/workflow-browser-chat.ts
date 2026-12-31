import { BOT_PRIMARY_SCOPE_ID } from '../chat-targets';

export interface WorkflowBrowserChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const RUN_PREFIX = 'workflow-browser-run-';
const BOARD_PREFIX = 'workflow-browser-board-';
const EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

export function workflowBrowserRunChatId(
  executionId: string,
  stepKey: string,
  earlierTries = 0,
): string {
  const chatId = `${RUN_PREFIX}${executionId}-${stepKey}`;
  return earlierTries === 0 ? chatId : `${chatId}-${earlierTries}`;
}

export function isWorkflowBrowserRunChatId(chatId: string): boolean {
  return chatId.startsWith(RUN_PREFIX);
}

export function workflowBrowserExecutionId(chatId: string): string | null {
  if (!isWorkflowBrowserRunChatId(chatId)) return null;
  return EXECUTION_ID.exec(chatId.slice(RUN_PREFIX.length))?.[0] ?? null;
}

export function workflowBrowserStepKey(chatId: string): string | null {
  const executionId = workflowBrowserExecutionId(chatId);
  if (executionId === null) return null;
  const [stepKey] = chatId
    .slice(RUN_PREFIX.length + executionId.length + 1)
    .split('-');
  return stepKey ?? null;
}

export function workflowBrowserBoardChat(
  projectId: string,
): WorkflowBrowserChat {
  return {
    projectId,
    worktreeId: BOT_PRIMARY_SCOPE_ID,
    chatId: `${BOARD_PREFIX}${projectId}`,
  };
}

export function isWorkflowBrowserBoard(chat: WorkflowBrowserChat): boolean {
  return chat.chatId === workflowBrowserBoardChat(chat.projectId).chatId;
}
