import type { ChatCommand } from '@canopy/agent-transcript/chat-state/types';
import type { AppErrorCopy } from '@canopy/protocol/app-errors';
import { isLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  isRetiredCodeReviewChatScope,
  isRetiredPlanChatScope,
  RETIRED_CODE_REVIEW_CHAT_COPY,
  RETIRED_CODE_REVIEW_CHAT_MESSAGE,
  RETIRED_PLAN_CHAT_MESSAGE,
} from '@canopy/protocol/retired-chat-scopes';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';

type RetiredChatScopeMessage =
  | typeof RETIRED_PLAN_CHAT_MESSAGE
  | typeof RETIRED_CODE_REVIEW_CHAT_MESSAGE
  | typeof LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE
  | typeof WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE;

export class RetiredChatScopeError extends Error {
  constructor(message: RetiredChatScopeMessage = RETIRED_PLAN_CHAT_MESSAGE) {
    super(message);
    this.name = 'RetiredChatScopeError';
    classifyError(this, 'input.not_accepted', {
      copy: retiredChatScopeCopyFor(message),
    });
  }
}

const LEGACY_PIPELINE_EDITOR_READ_ONLY_COPY = {
  title: 'Earlier workflow assistant chats are read-only.',
  description: 'Open a workflow or the Library to start a new chat.',
} as const;

export const LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE =
  `${LEGACY_PIPELINE_EDITOR_READ_ONLY_COPY.title} ${LEGACY_PIPELINE_EDITOR_READ_ONLY_COPY.description}` as const;

export function isLegacyPipelineEditorScope(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    worktreeId === PIPELINE_EDITOR_WORKTREE_ID
  );
}

export function isReadOnlyWorkflowArchiveScope(
  projectId: string,
  worktreeId: string,
): boolean {
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID &&
    isLegacyWorkflowArchiveScopeId(worktreeId)
  );
}

export const WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE =
  'Archived workflow assistant chats are read-only.';

export class LegacyPipelineEditorScopeReadOnlyError extends RetiredChatScopeError {
  constructor() {
    super(LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE);
    this.name = 'LegacyPipelineEditorScopeReadOnlyError';
  }
}

function retiredChatScopeCopyFor(
  message: RetiredChatScopeMessage,
): AppErrorCopy {
  if (message === RETIRED_CODE_REVIEW_CHAT_MESSAGE)
    return { ...RETIRED_CODE_REVIEW_CHAT_COPY };
  return message === LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE
    ? { ...LEGACY_PIPELINE_EDITOR_READ_ONLY_COPY }
    : { title: message };
}

export function retiredChatScopeCopy(
  error: RetiredChatScopeError,
): AppErrorCopy | undefined {
  const { message } = error;
  return message === RETIRED_PLAN_CHAT_MESSAGE ||
    message === RETIRED_CODE_REVIEW_CHAT_MESSAGE ||
    message === LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE ||
    message === WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE
    ? retiredChatScopeCopyFor(message)
    : undefined;
}

export function retiredChatScopeReason(
  projectId: string,
  worktreeId: string,
): string | null {
  if (isRetiredPlanChatScope(projectId)) return RETIRED_PLAN_CHAT_MESSAGE;
  if (isRetiredCodeReviewChatScope(projectId))
    return RETIRED_CODE_REVIEW_CHAT_MESSAGE;
  if (isLegacyPipelineEditorScope(projectId, worktreeId))
    return LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE;
  if (isReadOnlyWorkflowArchiveScope(projectId, worktreeId))
    return WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE;
  return null;
}

export function assertNotLegacyPipelineEditorScope(
  projectId: string,
  worktreeId: string,
): void {
  if (isLegacyPipelineEditorScope(projectId, worktreeId))
    throw new LegacyPipelineEditorScopeReadOnlyError();
}

export function assertChatScopeAcceptsTurns(
  projectId: string,
  worktreeId: string,
): void {
  if (isRetiredPlanChatScope(projectId)) throw new RetiredChatScopeError();
  if (isRetiredCodeReviewChatScope(projectId))
    throw new RetiredChatScopeError(RETIRED_CODE_REVIEW_CHAT_MESSAGE);
  assertNotLegacyPipelineEditorScope(projectId, worktreeId);
  if (isReadOnlyWorkflowArchiveScope(projectId, worktreeId))
    throw new RetiredChatScopeError(WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE);
}

export function isTurnStartingCommand(command: ChatCommand): boolean {
  return (
    command.type === 'chat.send_message' ||
    command.type === 'chat.force_queued_message' ||
    command.type === 'chat.steer_queued_message' ||
    command.type === 'chat.input_delivery_action' ||
    command.type === 'chat.answer_question'
  );
}

export function isRetiredScopeRefusedCommand(
  command: ChatCommand,
  scope: { projectId: string; worktreeId: string },
): boolean {
  return (
    isReadOnlyWorkflowArchiveScope(scope.projectId, scope.worktreeId) ||
    isTurnStartingCommand(command) ||
    command.type === 'chat.commit_terminal_initial_prompt' ||
    command.type === 'chat.fork_tab' ||
    command.type === 'chat.import_session' ||
    (isLegacyPipelineEditorScope(scope.projectId, scope.worktreeId) &&
      (command.type === 'chat.create_tab' ||
        command.type === 'chat.create_file_tab' ||
        command.type === 'chat.restore_archive' ||
        command.type === 'chat.reset_to_point' ||
        (command.type === 'chat.patch_tab_settings' &&
          'scheduledSendDraft' in command.patch) ||
        command.type === 'chat.set_scheduled_send_draft'))
  );
}
