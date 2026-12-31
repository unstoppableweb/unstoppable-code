import type {
  ApprovalMode,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { worktreeStorageKeyOfRow } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import {
  lessPermissiveApprovalMode,
  readApprovalPreferencesForSurface,
  resolveApprovalMode,
  surfaceForChat,
} from './approval-mode-resolution';
import { readWorkspaceApprovalsResult } from './approvals-persistence';
import { readWorktreesAuthoritatively } from './hook-recovery';
import { readWorkspaceApprovalsManifest } from './workspace-approvals-manifest';

export const QUEUED_HOOK_CHAT_SCOPE_MISMATCH =
  "This queued hook chat's saved details do not match its record, so it was not run.";

export interface ResumedHookChatAuthority {
  planMode: boolean;
  approvalMode: ApprovalMode;
  pluginSelections: ChatTabPluginSelections | undefined;
  deferredToolsAllowed: boolean | undefined;
}

export async function queuedHookChatTarget(
  saved: { projectId: string; worktreeId: string; chatId: string },
  scope: CanopyWorkspaceScope,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (
    saved.projectId !== scope.workspaceId ||
    saved.chatId !== scope.chatId ||
    !scope.worktreeId
  )
    return undefined;
  const rows = await readWorktreesAuthoritatively(saved.projectId, signal);
  const resolve = (reference: string): string =>
    rows.find((row) => worktreeStorageKeyOfRow(row) === reference)?.uuid ??
    reference;
  const target = resolve(scope.worktreeId);
  return resolve(saved.worktreeId) === target ? target : undefined;
}

export async function deriveQueuedHookChatApprovalMode(
  projectId: string,
  hookMode: ApprovalMode | undefined,
): Promise<ApprovalMode> {
  const surface = surfaceForChat(projectId);
  const [approvalPreferences, workspaceApprovals, manifestApprovals] =
    await Promise.all([
      readApprovalPreferencesForSurface(surface),
      readWorkspaceApprovalsResult(projectId),
      readWorkspaceApprovalsManifest(projectId),
    ]);
  if (
    workspaceApprovals.status === 'unreadable' ||
    manifestApprovals.status === 'unreadable'
  )
    return 'ask';
  return resolveApprovalMode({
    hookMode,
    workspaceDefault: workspaceApprovals.file.defaultMode,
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
    planMode: boolean;
    approvalMode?: ApprovalMode;
    pluginSelections?: ChatTabPluginSelections;
    deferredToolsAllowed?: boolean;
  },
  today: ResumedHookChatAuthority,
): ResumedHookChatAuthority {
  return {
    planMode: saved.planMode || today.planMode,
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
