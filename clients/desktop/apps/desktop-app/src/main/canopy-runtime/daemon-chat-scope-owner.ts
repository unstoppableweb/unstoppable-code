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

/**
 * The owner policy of the daemon chat scope route
 * (daemon-chat-scope-route.ts): which chat scopes the daemon serves, the
 * scope it serves them under, and the typed refusals of scope operations it
 * does not serve yet. The route keeps every daemon call.
 */

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };

/**
 * CAN-9908 G7: whether the daemon serves this plan's chats: main's registry
 * holds the plan id and the daemon's legacy fence admits its files
 * (chat-scope-paths.ts `planExploreLegacyFenceRefusal`, the same rule the
 * daemon's gate applies). A plan the daemon would refuse (a tabs file still
 * to migrate, a backup, a journal or archives) stays main's.
 */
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

/** The workspace types whose chat scopes the daemon serves. */
const DAEMON_SERVED_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'single-repo',
  'multi-repo',
  'cowork',
]);

/**
 * Whether the daemon manages this chat scope: an allow-list, so a scope kind
 * the daemon does not serve stays in process. Served (never a workflow
 * assistant or legacy workflow archive scope): a worktree of a workspace
 * Electron main has registered as single-repo, multi-repo or cowork (a
 * cowork Work Entry or `home` scope, CAN-9909 8a-H SC-2), and a custom
 * Bot's or App Advisor's scope by its exact canonical ID, the kinds the
 * daemon's workspace port serves (chat-workspace-port.ts
 * `assertServedChatScope`). A Bot ID in another letter case would name the
 * same folder on a case-insensitive file system under a second key, so it
 * stays in process. A code review scope is served under the daemon's own
 * rule (chat-code-review-registry.ts): the app-managed root only, and a key
 * with a row in main's registry, in any state, exact. A plan explore scope
 * likewise (CAN-9908 G7, chat-plan-explore-registry.ts): a plan id with a
 * row in main's legacy plan explore registry, exact, while
 * `plan-explore-chat` is not indexed as a user workspace, and whose legacy
 * files the daemon's fence admits ({@link planExploreServedByDaemonSync});
 * the daemon only ever deletes its legacy tabs file. Pipeline editor and app scopes have no
 * registered type. A legacy
 * `(standalone-chat, legacyId)` scope names its cowork workspace's `home`
 * store (Electron main's cowork id-map), which its routed reads and
 * commands address on the daemon, so its flush and fences pick that same
 * owner: served when that workspace is registered as cowork. While main's
 * registry has not typed a workspace yet, every selector of a cowork
 * workspace the id-map records is served too (Codex Run 2 I1: a mapped
 * legacy id; Run 3 I1: the canonical `(coworkId, home)` and
 * `(standalone-chat, coworkId)` forms and its Work Entries), as its reads
 * and queue writes already go to the daemon and the daemon admits the scope
 * from its own manifest; main never opens that store. A standalone scope
 * that resolves to no cowork workspace, or a
 * workspace main knows is not cowork, stays in process, as the daemon
 * refuses its reads.
 */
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
  // The workspace whose store the daemon serves for this scope: one owner
  // decision for every selector of that store.
  const { projectId } = canonicalDaemonChatScope(scope);
  const type = workspaceType(projectId);
  if (type === null) return isCoworkWorkspaceIdInMigrationMap(projectId);
  return standalone
    ? type === 'cowork'
    : DAEMON_SERVED_WORKSPACE_TYPES.has(type);
}

/**
 * CAN-10128: whether {@link daemonServesChatScope} has decided this scope,
 * over main's workspace registry (shared `chatScopeDecided`).
 */
export function daemonChatScopeDecided(
  scope: ScopeKey,
  workspaceType: (projectId: string) => WorkspaceType | null = getWorkspaceType,
  registryComplete: () => boolean = hasCompleteWorkspaceRegistryIndex,
): boolean {
  return chatScopeDecided(scope, workspaceType, registryComplete);
}

/**
 * Codex Run 5 I1: the scope whose owner decides a selector's lifecycle. A
 * standalone-chat selector (the exact sentinel, outside a workflow scope)
 * is decided on its cowork `home` scope, the one its reads and queue writes
 * address; every other selector on itself.
 */
export function ownerDecisionScope(scope: ScopeKey): ScopeKey {
  if (
    scope.projectId !== STANDALONE_CHAT_PROJECT_ID ||
    isWorkflowChatScope(scope.worktreeId)
  )
    return scope;
  const { projectId, worktreeId } = canonicalDaemonChatScope(scope);
  return { projectId, worktreeId };
}

/** Why a chat scope write is refused under the daemon route until S27b. */
export const CHAT_SCOPE_WRITES_UNSERVED_REASON = 'scope_writes_unserved';

/**
 * The typed refusal of a chat storage capture, import or copy, or a fenced
 * cleanup that may write chat storage, under the daemon route: the daemon
 * owns the store and serves those writes only from CAN-9199 S27b on.
 */
export function chatScopeWritesUnservedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'Chat capture, import and copy are not available from the background service yet.',
    details: { reason: CHAT_SCOPE_WRITES_UNSERVED_REASON },
    retry: { kind: 'never' },
  });
}

/** Why a scope operation is refused while its owner is undecided. */
export const CHAT_SCOPE_OWNER_UNRESOLVED_REASON = 'scope_owner_unresolved';

/**
 * Codex Run 4 I1: the retryable refusal of a scope operation under the
 * daemon route while main's registry has not decided the scope's workspace
 * (a cowork workspace with no id-map row, before the first complete sidebar
 * read). Its reads already go to the daemon, so main's repository is never
 * the answer; the caller retries once the registry decides.
 */
export function chatScopeOwnerUnresolvedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Chats are still loading. Try again in a moment.',
    details: { reason: CHAT_SCOPE_OWNER_UNRESOLVED_REASON },
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

/** The scope the daemon serves: a legacy standalone one as its cowork home. */
export function daemonServedChatScope(scope: ScopeKey): ScopeKey {
  const { projectId, worktreeId } = canonicalDaemonChatScope(scope);
  return { projectId, worktreeId };
}

/**
 * Whether the daemon owns this scope's operations under the daemon route. A
 * scope it does not serve yet that main's registry has not decided throws
 * {@link chatScopeOwnerUnresolvedError}, before any store access.
 */
export function daemonOwnsChatScope(
  scope: ScopeKey,
  workspaceType: (projectId: string) => WorkspaceType | null,
  registryComplete: () => boolean,
  hasCodeReviewRow: (scopeKey: string) => boolean = hasCodeReviewTargetRowSync,
  hasPlanExploreRow: (
    planId: string,
  ) => boolean = planExploreServedByDaemonSync,
): boolean {
  if (
    daemonServesChatScope(
      scope,
      workspaceType,
      hasCodeReviewRow,
      hasPlanExploreRow,
    )
  )
    return true;
  // Run 4 I1: one owner decision with the reads, which never wait for
  // main's registry. Only a workspace scope can still become served;
  // Bot and app aliases stay in process as decided. Run 5 I1: a
  // standalone selector is decided on the workspace its reads address,
  // its cowork home, so one with no id-map row waits for the registry.
  const target = ownerDecisionScope(scope);
  if (
    classifyChatScopeProject(target.projectId) === 'workspace' &&
    !daemonChatScopeDecided(target, workspaceType, registryComplete)
  )
    throw chatScopeOwnerUnresolvedError();
  return false;
}
