import {
  type CanopyHandlerContext,
  canopyInvalidArgumentError,
} from '@canopy/core-runtime';
import type { DaemonRoutedLifecycle } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import type { ChatCommandRequest } from '@canopy/desktop-shared/types';
import type {
  ChatLifecycleRouteOptions,
  LifecycleResult,
} from './daemon-chat-lifecycle-route';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { CoreChatUpdateParamsSchema } from '@canopy/protocol/canopy-core';
import { noteChatReopened } from './reopened-chats';
import { notePlanRefusal } from './window-plan-refusals';

export type LifecycleHandler = (
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<LifecycleResult>;

export type RoutedChatUpdate = Extract<
  DaemonRoutedLifecycle,
  { readonly operation: 'core.chat.update' }
>;

export interface SettingsCommit {
  readonly request: string;
  readonly params: RoutedChatUpdate['params'];
}

export function settingsCommitParams(
  request: ChatCommandRequest,
): RoutedChatUpdate['params'] {
  const { command, commandId, projectId, worktreeId } = request;
  let action: unknown = command;
  if (command.type === 'chat.patch_tab_settings') {
    const patch = { ...command.patch };
    delete patch.thinkingLevelExplicit;
    action = { ...command, patch };
  }
  return CoreChatUpdateParamsSchema.parse({
    projectId,
    worktreeId,
    commandId,
    origin: request.origin,
    expectedRevision: request.expectedRevision,
    expectedTabRevision: request.expectedTabRevision,
    action,
    _meta: { idempotencyKey: commandId },
  });
}

const MAX_REMEMBERED_SETTINGS = 512;

export function rememberSettings(
  commits: Map<string, SettingsCommit>,
  key: string,
  commit: SettingsCommit,
): void {
  commits.set(key, commit);
  for (const oldest of commits.keys()) {
    if (commits.size <= MAX_REMEMBERED_SETTINGS) break;
    commits.delete(oldest);
  }
}

export function assertCommandKey(
  params: DaemonRoutedLifecycle['params'],
  context: CanopyHandlerContext,
): void {
  if (
    params._meta.idempotencyKey !== params.commandId ||
    context.metadata.idempotencyKey !== params.commandId
  )
    throw canopyInvalidArgumentError(
      'Chat command ID and idempotency key must match.',
    );
}

export async function endRefusedSavedPlan(
  { projectId, worktreeId }: DaemonRoutedLifecycle['params'],
  {
    chatId,
    userMessageId,
  }: Extract<
    DaemonRoutedLifecycle['params']['action'],
    { readonly type: 'chat.reject_plan_implementation_delivery' }
  >,
): Promise<void> {
  const { refuseSavedPlan } =
    await import('../terminal/claude-terminal-plan-delivery');
  refuseSavedPlan({ projectId, worktreeId, chatId }, userMessageId);
}

export function noteReopened(
  params: DaemonRoutedLifecycle['params'],
  outcome?: LifecycleResult['outcome'],
): void {
  const { action } = params;
  if (
    action.type === 'chat.restore_archive' &&
    (outcome === undefined ||
      outcome === 'applied' ||
      outcome === 'already_applied')
  )
    noteChatReopened(params, action.targetTabId ?? action.archiveEntryId);
}

export function noteLifecycleAnswer(
  caller: CanopyHandlerContext['caller'],
  params: DaemonRoutedLifecycle['params'],
  result: LifecycleResult,
): void {
  noteReopened(params, result.outcome);
  noteRefusedPlan(caller, params, result);
}

function noteRefusedPlan(
  caller: CanopyHandlerContext['caller'],
  params: DaemonRoutedLifecycle['params'],
  result: LifecycleResult,
): void {
  const { action } = params;
  if (
    result.outcome === 'rejected' &&
    action.type === 'chat.patch_tab_settings' &&
    action.patch.trackedPlanReviewStatus === 'approved'
  )
    notePlanRefusal(caller, params, action.tabId, result.reason);
}

export type ResetTarget = {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
};

export type ChatResetRouteOptions = ChatLifecycleRouteOptions & {
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction'> & {
      readonly signal?: AbortSignal;
    }
  >;
  readonly assertCanRemove?: () => void;
};
