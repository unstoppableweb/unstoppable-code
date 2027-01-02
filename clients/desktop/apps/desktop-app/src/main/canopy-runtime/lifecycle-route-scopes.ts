import { CanopyClientError } from '@canopy/core-client';
import {
  CHAT_LIFECYCLE_ROUTED_WORKSPACE_TYPES,
  type ChatLifecycleWorkspaceType,
  isDaemonServedWorkflowChatScope,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { daemonServesChatScope } from './daemon-chat-scope-owner';
import { isAgentChatCreationCaller } from './daemon-routable-caller';
import {
  PAIRED_CLOSE_GUARD_PREFIX,
  PAIRED_RESTORE_GUARD_PREFIX,
  pairedUpdateGuardPrefix,
} from './paired-create-owner-responder';

export type ChatLifecycleScopeServed = (
  scope: { readonly projectId: string; readonly worktreeId: string },
  workspaceType: ChatLifecycleWorkspaceType,
) => boolean;

export function isRepositoryWorkspace(
  projectId: string,
  workspaceType: ChatLifecycleWorkspaceType,
): boolean {
  if (classifyChatScopeProject(projectId) !== 'workspace') return false;
  const type = workspaceType(projectId);
  return type !== null && CHAT_LIFECYCLE_ROUTED_WORKSPACE_TYPES.has(type);
}

export const servedOutsideRepositories: ChatLifecycleScopeServed = (
  scope,
  workspaceType,
) =>
  isDaemonServedWorkflowChatScope(scope.projectId, scope.worktreeId) ||
  daemonServesChatScope(scope, (projectId) => {
    const type = workspaceType(projectId);
    switch (type) {
      case 'single-repo':
      case 'multi-repo':
      case 'cowork':
        return type;
      default:
        return null;
    }
  });

export function namesAnotherUpdatesCheck(
  routed: DaemonRoutedLifecycle,
): boolean {
  if (routed.operation !== 'core.chat.update') return false;
  const { action } = routed.params;
  return (
    'pairedSettingsGuardId' in action &&
    action.pairedSettingsGuardId !== undefined &&
    !action.pairedSettingsGuardId.startsWith(
      pairedUpdateGuardPrefix(action.type),
    )
  );
}

export function closesCreatedEmptyChat(
  routed: DaemonRoutedLifecycle,
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  return (
    routed.operation === 'core.chat.delete' &&
    routed.params.action.type === 'chat.close_tab' &&
    routed.params.action.mode === 'discard_empty' &&
    isAgentChatCreationCaller(caller)
  );
}

export async function sweepPlansBeforeClose({
  operation,
  params: { projectId, worktreeId },
}: DaemonRoutedLifecycle): Promise<void> {
  if (operation !== 'core.chat.archive' && operation !== 'core.chat.delete')
    return;
  const { sweepPlanRows } =
    await import('../terminal/claude-terminal-plan-sweep');
  await sweepPlanRows({ projectId, worktreeId });
}

export function createsWorkflowChat({
  operation,
  params: { projectId, worktreeId },
}: DaemonRoutedLifecycle): boolean {
  return (
    operation === 'core.chat.create' &&
    isDaemonServedWorkflowChatScope(projectId, worktreeId)
  );
}

export async function handOverWorkflowKeys(): Promise<void> {
  const { handOverWorkflowKeysOnSession } =
    await import('./electron-daemon-access');
  await handOverWorkflowKeysOnSession();
}

const KEYS_WAIT_MS = 5_000;

export async function waitForWorkflowKeys(
  handOver: () => Promise<void>,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, KEYS_WAIT_MS);
  });
  try {
    await Promise.race([handOver(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

export function workflowKeysMissing(
  error: unknown,
): CanopyClientError | undefined {
  if (!(error instanceof CanopyClientError)) return undefined;
  const { payload } = error;
  const { details } = payload;
  return payload.kind === 'unavailable' &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'secure_storage_unavailable'
    ? new CanopyClientError({
        ...payload,
        retry: { kind: 'after_refresh', resource: 'core.chat.snapshot' },
      })
    : undefined;
}

export function namesPairingCheck(routed: DaemonRoutedLifecycle): boolean {
  return (
    (routed.operation === 'core.chat.update' &&
      (routed.params.action.type === 'chat.mark_archive_read' ||
        routed.params.action.type === 'chat.mark_all_archives_read') &&
      routed.params.action.pairedSettingsGuardId?.startsWith(
        pairedUpdateGuardPrefix(routed.params.action.type),
      ) === true) ||
    (routed.operation === 'core.chat.archive' &&
      routed.params.action.type === 'chat.restore_archive' &&
      routed.params.action.pairedRestoreGuardId?.startsWith(
        PAIRED_RESTORE_GUARD_PREFIX,
      ) === true) ||
    (routed.operation === 'core.chat.archive' &&
      routed.params.action.type === 'chat.archive_tab' &&
      routed.params.action.pairedCloseGuardId?.startsWith(
        PAIRED_CLOSE_GUARD_PREFIX,
      ) === true) ||
    (routed.operation === 'core.chat.delete' &&
      routed.params.action.pairedCloseGuardId?.startsWith(
        PAIRED_CLOSE_GUARD_PREFIX,
      ) === true)
  );
}
