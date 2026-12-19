import type { ChatCommand } from '@canopy/agent-transcript/chat-state/types';
import type { AppErrorCopy } from '@canopy/protocol/app-errors';
import { isLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  isRetiredPlanChatScope,
  RETIRED_PLAN_CHAT_MESSAGE,
} from '@canopy/protocol/retired-chat-scopes';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';

type RetiredChatScopeMessage =
  | typeof RETIRED_PLAN_CHAT_MESSAGE
  | typeof LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE
  | typeof WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE;

/**
 * A turn or read was refused because its chat scope is retired. A permanent
 * refusal, not a defect: no reload brings the scope back, so it presents its
 * own fixed copy.
 */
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

/**
 * The shared legacy Pipeline Editor scope, read-only from phase 01g3 of the
 * workflow assistant history plan: the workflow editor and the Library drawer
 * chat on owner-pinned `wf-*` scopes since 01g2. Its earlier chats stay
 * readable until Phase 03 migrates them.
 */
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

/**
 * A write to the legacy Pipeline Editor scope. A retired scope's refusal, so
 * a queued message there is dropped rather than retried.
 */
export class LegacyPipelineEditorScopeReadOnlyError extends RetiredChatScopeError {
  constructor() {
    super(LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE);
    this.name = 'LegacyPipelineEditorScopeReadOnlyError';
  }
}

function retiredChatScopeCopyFor(
  message: RetiredChatScopeMessage,
): AppErrorCopy {
  return message === LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE
    ? { ...LEGACY_PIPELINE_EDITOR_READ_ONLY_COPY }
    : { title: message };
}

/**
 * The fixed copy a retired scope's refusal presents, matched on its own
 * sentence so nothing else a message might carry is ever shown.
 */
export function retiredChatScopeCopy(
  error: RetiredChatScopeError,
): AppErrorCopy | undefined {
  const { message } = error;
  return message === RETIRED_PLAN_CHAT_MESSAGE ||
    message === LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE ||
    message === WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE
    ? retiredChatScopeCopyFor(message)
    : undefined;
}

/**
 * Why a chat scope takes nothing new, or null when it does: a legacy plan
 * chat, or the legacy Pipeline Editor scope.
 */
export function retiredChatScopeReason(
  projectId: string,
  worktreeId: string,
): string | null {
  if (isRetiredPlanChatScope(projectId)) return RETIRED_PLAN_CHAT_MESSAGE;
  if (isLegacyPipelineEditorScope(projectId, worktreeId))
    return LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE;
  if (isReadOnlyWorkflowArchiveScope(projectId, worktreeId))
    return WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE;
  return null;
}

/** Refuses a write to the legacy Pipeline Editor scope. */
export function assertNotLegacyPipelineEditorScope(
  projectId: string,
  worktreeId: string,
): void {
  if (isLegacyPipelineEditorScope(projectId, worktreeId))
    throw new LegacyPipelineEditorScopeReadOnlyError();
}

/**
 * Refuse a turn for a retired chat scope (a legacy plan chat or the legacy
 * Pipeline Editor scope) before any of its state is read or written. Every
 * main-side send funnel calls this, so the portal, automations, resumes and
 * queue drains are refused too, not only the renderer's composer.
 */
export function assertChatScopeAcceptsTurns(
  projectId: string,
  worktreeId: string,
): void {
  if (isRetiredPlanChatScope(projectId)) throw new RetiredChatScopeError();
  assertNotLegacyPipelineEditorScope(projectId, worktreeId);
  if (isReadOnlyWorkflowArchiveScope(projectId, worktreeId))
    throw new RetiredChatScopeError(WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE);
}

/** Commands that can start or continue a provider turn in a chat. */
export function isTurnStartingCommand(command: ChatCommand): boolean {
  return (
    command.type === 'chat.send_message' ||
    command.type === 'chat.force_queued_message' ||
    command.type === 'chat.steer_queued_message' ||
    command.type === 'chat.input_delivery_action' ||
    command.type === 'chat.answer_question'
  );
}

/**
 * For a scope already known to be retired, refuse turn starts and other
 * commands that write user messages into a chat.
 * Closing, archiving and dismissing stay allowed for cleanup outside
 * read-only workflow archive scopes.
 */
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
    // The legacy Pipeline Editor scope (phase 01g3) also starts no new chat,
    // brings back no archived one, truncates no transcript before Phase 03
    // migrates it and holds no scheduled send.
    (isLegacyPipelineEditorScope(scope.projectId, scope.worktreeId) &&
      (command.type === 'chat.create_tab' ||
        command.type === 'chat.create_file_tab' ||
        command.type === 'chat.restore_archive' ||
        command.type === 'chat.reset_to_point' ||
        // A settings patch may rename or tune an earlier chat, but holds no
        // scheduled send there either.
        (command.type === 'chat.patch_tab_settings' &&
          'scheduledSendDraft' in command.patch) ||
        command.type === 'chat.set_scheduled_send_draft'))
  );
}
