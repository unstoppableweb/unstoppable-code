import type {
  ApprovalMode,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import {
  lessPermissiveApprovalMode,
  readApprovalPreferencesForSurface,
  resolveApprovalMode,
  surfaceForChat,
} from './approval-mode-resolution';
import { readWorkspaceApprovals } from './approvals-persistence';
import { readWorkspaceApprovalsManifest } from './workspace-approvals-manifest';

/*
 * A queued hook chat's saved file is not an authority (CAN-8204): a governed
 * agent can rewrite it while the app is closed. On resume its approval mode,
 * plugin selections and deferred-tools grant may only narrow what the hook
 * would get if it were prepared now, and its target must be the ledger's.
 */

export const QUEUED_HOOK_CHAT_SCOPE_MISMATCH =
  "This queued hook chat's saved details do not match its record, so it was not run.";

export interface ResumedHookChatAuthority {
  approvalMode: ApprovalMode;
  pluginSelections: ChatTabPluginSelections | undefined;
  deferredToolsAllowed: boolean | undefined;
}

export function queuedHookChatScopeMatches(
  saved: { projectId: string; worktreeId: string; chatId: string },
  scope: CanopyWorkspaceScope,
): boolean {
  return (
    saved.projectId === scope.workspaceId &&
    worktreeIdForSavedReference(saved.projectId, saved.worktreeId) ===
      scope.worktreeId &&
    saved.chatId === scope.chatId
  );
}

/**
 * The mode `prepareHookChatLaunch` would resolve for this hook now, from the
 * same three reads. A second copy of prepare's reads, kept apart so neither
 * caller's lines change.
 */
export async function deriveQueuedHookChatApprovalMode(
  projectId: string,
  hookMode: ApprovalMode | undefined,
): Promise<ApprovalMode> {
  const surface = surfaceForChat(projectId);
  const [approvalPreferences, workspaceApprovals, manifestApprovals] =
    await Promise.all([
      readApprovalPreferencesForSurface(surface),
      readWorkspaceApprovals(projectId),
      readWorkspaceApprovalsManifest(projectId),
    ]);
  return resolveApprovalMode({
    hookMode,
    workspaceDefault: workspaceApprovals.defaultMode,
    canopyJsonDefault: manifestApprovals.defaultMode,
    surface,
    defaults: approvalPreferences.defaults,
  });
}

function kept<T>(saved: readonly T[], allowed: readonly T[] | undefined): T[] {
  const allowedKeys = new Set(
    (allowed ?? []).map((item) => stableStringify(item)),
  );
  return saved.filter((item) => allowedKeys.has(stableStringify(item)));
}

/**
 * The saved selections that today's selections also grant. Both sides go
 * through the same normalization first: the saved payload is normalized when
 * it is read, while today's prompt-referenced refs still carry their `kind`.
 */
export function narrowPluginSelections(
  savedInput: ChatTabPluginSelections | undefined,
  todayInput: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections | undefined {
  if (!savedInput || !todayInput) return undefined;
  const saved = normalizePluginSelections(savedInput);
  const today = normalizePluginSelections(todayInput);
  return {
    collectionIds: kept(saved.collectionIds, today.collectionIds),
    skillRefs: kept(saved.skillRefs, today.skillRefs),
    pluginRefs: kept(saved.pluginRefs, today.pluginRefs),
    ...(saved.mcpServerRefs
      ? { mcpServerRefs: kept(saved.mcpServerRefs, today.mcpServerRefs) }
      : {}),
    ...(saved.mcpHttpAuthPreferences
      ? {
          mcpHttpAuthPreferences: kept(
            saved.mcpHttpAuthPreferences,
            today.mcpHttpAuthPreferences,
          ),
        }
      : {}),
    ...(saved.unresolvedCapabilities
      ? {
          unresolvedCapabilities: kept(
            saved.unresolvedCapabilities,
            today.unresolvedCapabilities,
          ),
        }
      : {}),
  };
}

// Sessions allow deferred tools unless the value is false, while delegation
// grants allow them only when it is true, so unset sits between the two.
function deferredToolsRank(value: boolean | undefined): number {
  return value === false ? 0 : value === undefined ? 1 : 2;
}

export function narrowDeferredToolsAllowed(
  saved: boolean | undefined,
  today: boolean | undefined,
): boolean | undefined {
  return deferredToolsRank(saved) <= deferredToolsRank(today) ? saved : today;
}

export function narrowResumedHookChat(
  saved: {
    approvalMode?: ApprovalMode;
    pluginSelections?: ChatTabPluginSelections;
    deferredToolsAllowed?: boolean;
  },
  today: ResumedHookChatAuthority,
): ResumedHookChatAuthority {
  return {
    approvalMode:
      saved.approvalMode === undefined
        ? today.approvalMode
        : lessPermissiveApprovalMode(saved.approvalMode, today.approvalMode),
    pluginSelections: narrowPluginSelections(
      saved.pluginSelections,
      today.pluginSelections,
    ),
    deferredToolsAllowed: narrowDeferredToolsAllowed(
      saved.deferredToolsAllowed,
      today.deferredToolsAllowed,
    ),
  };
}
