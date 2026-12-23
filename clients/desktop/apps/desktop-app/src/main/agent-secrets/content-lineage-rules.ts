import {
  classifyChatScopeProject,
  isLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
} from '@canopy/protocol/chat-targets';
import { isRecord } from '../lib/type-guards';
import { getWorkspaceType } from '../lib/workspace-registry';
import type { ChatSecretScope } from './chat-secret-store';

/*
 * Content lineage rules (CAN-10777): where content that went to another
 * chat came from, and which chats a forgotten value can reach. Pure: the
 * chat secret store keeps the marks and the losses, and asks these.
 */

/**
 * Where content went to another chat from: a project (every worktree), a
 * worktree, and the chat itself when known (a chat keeps its id when moved).
 */
export interface ChatContentSource {
  readonly projectId: string;
  readonly worktreeId?: string;
  readonly chatId?: string;
}

export interface SharedMark {
  source: ChatContentSource;
  at: number;
}

export function validSource(value: unknown): value is ChatContentSource {
  return (
    isRecord(value) &&
    typeof value.projectId === 'string' &&
    value.projectId.length > 0 &&
    (value.worktreeId === undefined ||
      (typeof value.worktreeId === 'string' && value.worktreeId.length > 0)) &&
    (value.chatId === undefined ||
      (typeof value.chatId === 'string' && value.chatId.length > 0))
  );
}

export function sourceKey(source: ChatContentSource): string {
  return [source.projectId, source.worktreeId ?? '', source.chatId ?? ''].join(
    '\0',
  );
}

/**
 * Whether two chats of `projectId` in different worktrees may share files:
 * a Cowork project's work entries share its folder, and a project whose
 * type isn't known yet counts as sharing too. Only a code project's
 * worktrees are separate checkouts.
 */
export function projectSharesFolder(projectId: string): boolean {
  const type = getWorkspaceType(projectId);
  return type !== 'single-repo' && type !== 'multi-repo';
}

/** Whether chats in scopes `a` and `b` share a checkout (CAN-10777). */
export function sameCheckout(
  a: { projectId: string; worktreeId?: string },
  b: { projectId: string; worktreeId: string },
): boolean {
  return (
    a.projectId === b.projectId &&
    (a.worktreeId === undefined ||
      a.worktreeId === b.worktreeId ||
      projectSharesFolder(b.projectId))
  );
}

/**
 * Whether a chat in `scope` is, or is in, the source: its project (or its
 * checkout, when a worktree is named), or the chat itself by id in any
 * scope. A source naming a chat covers its whole checkout too, as a loss
 * there does (files in the checkout).
 */
export function sourceCovers(
  source: ChatContentSource,
  scope: ChatSecretScope,
): boolean {
  return (
    source.projectId === EVERY_SOURCE.projectId ||
    sameCheckout(source, scope) ||
    (source.chatId !== undefined && source.chatId === scope.chatId)
  );
}

/**
 * The source of content a chat that reads other chats by design sends on:
 * it may carry any chat's text, so a loss anywhere reaches every chat.
 */
export const EVERY_SOURCE: ChatContentSource = { projectId: '*' };

/**
 * Scopes whose chats read or are sent other chats' content by design: a
 * Bot's or the Orchestrator's, the app's own (the workflow editor among
 * them), workflow assistants', and code review and plan exploration chats,
 * which run in another chat's checkout. Legacy standalone chats are a
 * person's own chats.
 */
export function readsOtherChats(scope: {
  projectId: string;
  worktreeId?: string;
}): boolean {
  const kind = classifyChatScopeProject(scope.projectId);
  if (kind !== 'workspace' && kind !== 'standalone') return true;
  const worktreeId = scope.worktreeId;
  return (
    worktreeId !== undefined &&
    [worktreeId, worktreeId.toLowerCase()].some(
      (id) =>
        isWorkflowAssistantScopeId(id) || isLegacyWorkflowArchiveScopeId(id),
    )
  );
}
