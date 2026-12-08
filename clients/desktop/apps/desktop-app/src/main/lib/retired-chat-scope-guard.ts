import { isLegacyWorkflowArchiveScopeId } from '@canopy/protocol/chat-targets';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  isRetiredPlanChatScope,
  RETIRED_PLAN_CHAT_MESSAGE,
} from '@canopy/desktop-shared/lib/retired-chat-scopes';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/desktop-shared/types';

/** A turn was refused because its chat scope no longer accepts turns. */
export class RetiredChatScopeError extends Error {
  constructor(message: string = RETIRED_PLAN_CHAT_MESSAGE) {
    super(message);
    this.name = 'RetiredChatScopeError';
  }
}

export const LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE =
  'Earlier workflow assistant chats are read-only. Open a workflow or the Library to start a new chat.';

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
    classifyError(this, 'input.not_accepted');
  }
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
