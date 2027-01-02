import { existsSync } from 'node:fs';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  planExploreLegacyFenceRefusal,
  planExploreManifestPath,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  chatScopeDecided,
  isWorkflowChatScope,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import {
  classifyChatScopeProject,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { hasCodeReviewTargetRowSync } from '../lib/code-review-registry';
import { getDataDir } from '../lib/paths';
import { hasPlanExploreTargetRowSync } from '../lib/plan-explore-registry';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
} from '../lib/resolve-worktree';
import {
  getWorkspaceType,
  hasCompleteWorkspaceRegistryIndex,
} from '../lib/workspace-registry';
import {
  canonicalDaemonChatScope,
  isCoworkWorkspaceIdInMigrationMap,
} from '../lib/cowork-migration-map';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

export function planExploreServedByDaemonSync(planId: string): boolean {
  if (!hasPlanExploreTargetRowSync(planId)) return false;
  try {
    return (
      planExploreLegacyFenceRefusal(
        getDataDir(),
        {
          tabs: resolveChatTabsFilePath(PLAN_EXPLORE_CHAT_PROJECT_ID, planId),
          archives: resolveChatArchivesFilePath(
            PLAN_EXPLORE_CHAT_PROJECT_ID,
            planId,
          ),
          journal: resolveChatJournalFilePath(
            PLAN_EXPLORE_CHAT_PROJECT_ID,
            planId,
          ),
          manifest: planExploreManifestPath(getDataDir(), planId),
        },
        existsSync,
      ) === null
    );
  } catch {
    return false;
  }
}

const DAEMON_SERVED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'single-repo',
  'multi-repo',
  'cowork',
]);

export function daemonServesChatScope(
  scope: ScopeKey,
  workspaceType: (projectId: string) => WorkspaceType | null = getWorkspaceType,
  hasCodeReviewRow: (scopeKey: string) => boolean = hasCodeReviewTargetRowSync,
  hasPlanExploreRow: (
    planId: string,
  ) => boolean = planExploreServedByDaemonSync,
): boolean {
  if (isWorkflowChatScope(scope.worktreeId)) return false;
  const standalone = scope.projectId === STANDALONE_CHAT_PROJECT_ID;
  if (!standalone) {
    const kind = classifyChatScopeProject(scope.projectId);
    if (kind === 'bot') return true;
    if (kind === 'code_review')
      return (
        workspaceType(scope.projectId) === null &&
        hasCodeReviewRow(scope.worktreeId)
      );
    if (kind === 'plan_explore')
      return (
        workspaceType(scope.projectId) === null &&
        hasPlanExploreRow(scope.worktreeId)
      );
  }
  const { projectId } = canonicalDaemonChatScope(scope);
  const type = workspaceType(projectId);
  if (type === null) return isCoworkWorkspaceIdInMigrationMap(projectId);
  return standalone
    ? type === 'cowork'
    : DAEMON_SERVED_WORKSPACE_TYPES.has(type);
}

export function daemonChatScopeDecided(
  scope: ScopeKey,
  workspaceType: (projectId: string) => WorkspaceType | null = getWorkspaceType,
  registryComplete: () => boolean = hasCompleteWorkspaceRegistryIndex,
): boolean {
  return chatScopeDecided(scope, workspaceType, registryComplete);
}

export function ownerDecisionScope(scope: ScopeKey): ScopeKey {
  if (
    scope.projectId !== STANDALONE_CHAT_PROJECT_ID ||
    isWorkflowChatScope(scope.worktreeId)
  )
    return scope;
  const { projectId, worktreeId } = canonicalDaemonChatScope(scope);
  return { projectId, worktreeId };
}

export const CHAT_SCOPE_WRITES_UNSERVED_REASON = 'scope_writes_unserved';

export function chatScopeWritesUnservedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'Chat capture, import and copy are not available from the background service yet.',
    details: { reason: CHAT_SCOPE_WRITES_UNSERVED_REASON },
    retry: { kind: 'never' },
  });
}

export const CHAT_SCOPE_OWNER_UNRESOLVED_REASON = 'scope_owner_unresolved';

export function chatScopeOwnerUnresolvedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Chats are still loading. Try again in a moment.',
    details: { reason: CHAT_SCOPE_OWNER_UNRESOLVED_REASON },
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

export function daemonServedChatScope(scope: ScopeKey): ScopeKey {
  const { projectId, worktreeId } = canonicalDaemonChatScope(scope);
  return { projectId, worktreeId };
}

export function daemonOwnsChatScope(
  scope: ScopeKey,
  workspaceType: (projectId: string) => WorkspaceType | null,
  registryComplete: () => boolean,
  hasCodeReviewRow: (scopeKey: string) => boolean = hasCodeReviewTargetRowSync,
): boolean {
  if (
    daemonServesChatScope(
      scope,
      workspaceType,
      hasCodeReviewRow,
      planExploreServedByDaemonSync,
    )
  )
    return true;
  const target = ownerDecisionScope(scope);
  if (
    classifyChatScopeProject(target.projectId) === 'workspace' &&
    !daemonChatScopeDecided(target, workspaceType, registryComplete)
  )
    throw chatScopeOwnerUnresolvedError();
  return false;
}
