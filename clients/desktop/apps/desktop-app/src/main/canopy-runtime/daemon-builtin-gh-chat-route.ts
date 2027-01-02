import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { AgentTurnSource } from '@canopy/protocol/observability';
import type {
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CoreChatCreateParamsSchema,
  CoreChatSourceBannerMessageSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';
import type { ChatSendRouteFacts } from './chat-send-route-facts';
import {
  resolveChatMessagingRoute,
  resolveChatSendRoute,
} from './daemon-chat-messaging-route';
import {
  routeChatSendToDaemon,
  type DaemonChatSendLaunchDependencies,
} from './daemon-chat-send-launch';
import { assertDaemonChatWriter } from './daemon-chat-session';
import {
  daemonHostChatCaller,
  mainHostedHostSend,
} from './daemon-host-chat-send';

type CreateParams = CanopyInstructionParams<'core.chat.create'>;
type CreateResult = CanopyInstructionResult<'core.chat.create'>;

export interface BuiltinGhDaemonChatPlan {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly tab: PersistedChatTab;
  readonly promptText: string;
  readonly turnSource: AgentTurnSource;
  readonly botModeOrigins?: StoredBotModeOrigins;
  readonly routeFacts: ChatSendRouteFacts;
  readonly activate?: boolean;
}

export const BUILTIN_GH_CHAT_HOOK_FEATURE = 'builtin-gh-chat';

export interface BuiltinGhDaemonChatDependencies extends Omit<
  DaemonChatSendLaunchDependencies,
  'caller'
> {
  readonly caller: CanopyCallerDescriptor | undefined;
  readonly create: (
    params: CreateParams,
    options: {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    },
  ) => Promise<CreateResult>;
  readonly hasWindow: () => boolean;
  readonly notifyTabStarted: (tab: PersistedChatTab) => void;
  readonly sendMainHosted: (
    request: ChatSendMessageRequest,
    feature: typeof BUILTIN_GH_CHAT_HOOK_FEATURE,
  ) => Promise<void>;
  readonly admitMainHosted: (request: ChatSendMessageRequest) => Promise<void>;
  readonly notifyFailed: (errorMessage: string) => Promise<void> | void;
}

export function builtinGhChatFirstTurnRoute(
  facts: ChatSendRouteFacts,
  options: Pick<DaemonChatSendLaunchDependencies, 'route' | 'platform'> = {},
): 'main' | 'daemon' {
  return resolveChatSendRoute(options)(facts) === 'daemon' ? 'daemon' : 'main';
}

export function builtinGhMainHostedRequest(
  plan: BuiltinGhDaemonChatPlan,
): ChatSendMessageRequest {
  const { tab } = plan;
  return {
    projectId: plan.projectId,
    worktreeId: plan.worktreeId,
    chatId: plan.chatId,
    userMessageId: plan.userMessageId,
    text: plan.promptText,
    planMode: false,
    initiationSource: 'hook',
    ...(plan.botModeOrigins !== undefined && {
      botModeOrigins: plan.botModeOrigins,
    }),
    ...(tab.model ? { model: tab.model } : {}),
    ...(tab.thinkingLevel ? { thinkingLevel: tab.thinkingLevel } : {}),
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(tab.executionHarness ? { executionHarness: tab.executionHarness } : {}),
    ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
    ...(tab.pluginSelections ? { pluginSelections: tab.pluginSelections } : {}),
    ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
  };
}

function unwired(reason: string, message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason, operation: 'core.chat.create' },
    retry: { kind: 'never' },
  });
}

function createParams(plan: BuiltinGhDaemonChatPlan): CreateParams {
  const { tab } = plan;
  const banner = CoreChatSourceBannerMessageSchema.safeParse(tab.messages[0]);
  if (!banner.success)
    throw unwired(
      'seed_unserved',
      'This chat has no source banner the core can create it with.',
    );
  const commandId = `builtin-gh-create:${plan.chatId}`;
  const params = CoreChatCreateParamsSchema.safeParse({
    projectId: plan.projectId,
    worktreeId: plan.worktreeId,
    commandId,
    _meta: { idempotencyKey: commandId },
    action: {
      type: 'chat.create_tab',
      tabId: plan.chatId,
      seedTab: { id: plan.chatId, title: tab.title, messages: [banner.data] },
      title: tab.title,
      ...(tab.providerType ? { providerType: tab.providerType } : {}),
      ...(tab.model ? { model: tab.model } : {}),
      ...(tab.thinkingLevel
        ? { modelConfig: { thinkingLevel: tab.thinkingLevel } }
        : {}),
      ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
      ...(tab.pluginSelections
        ? { pluginSelections: tab.pluginSelections }
        : {}),
      ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
      ...(plan.activate === false ? { activate: false } : {}),
    },
  });
  if (!params.success)
    throw unwired(
      'create_fields_unserved',
      'This chat carries settings the core cannot create it with yet.',
    );
  return params.data;
}

export async function launchBuiltinGhChatOnDaemon(
  plan: BuiltinGhDaemonChatPlan,
  deps: BuiltinGhDaemonChatDependencies,
): Promise<{ chatId: string }> {
  if (plan.turnSource !== 'person')
    throw unwired(
      'turn_source_unwired',
      'An agent-started GitHub chat cannot start on the core yet.',
    );
  const caller = deps.caller;
  assertDaemonChatWriter(caller, 'core.chat.create');
  if (caller === undefined) throw canopyCapabilityUnavailableError();
  if (resolveChatMessagingRoute(deps)() !== 'daemon')
    throw unwired(
      'route_unavailable',
      'GitHub chats need the background service, which does not run chats on this computer.',
    );
  const route = builtinGhChatFirstTurnRoute(plan.routeFacts, deps);
  const hosted =
    route === 'main' ? builtinGhMainHostedRequest(plan) : undefined;
  if (hosted) {
    mainHostedHostSend(hosted, BUILTIN_GH_CHAT_HOOK_FEATURE);
    await deps.admitMainHosted(hosted);
  }
  const params = createParams(plan);
  if (!deps.hasWindow())
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message:
        'This chat requires an active renderer window before it can start.',
      details: { reason: 'window_unavailable' },
      retry: { kind: 'never' },
    });
  const created = await deps.create(params, {
    caller,
    metadata: { idempotencyKey: params.commandId },
  });
  if (created.outcome !== 'applied' && created.outcome !== 'already_applied')
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'The chat could not be created.',
      details: {
        reason: 'create_refused',
        outcome: created.outcome,
        ...(created.reason ? { createReason: created.reason } : {}),
      },
      retry: { kind: 'never' },
    });
  deps.notifyTabStarted(plan.tab);
  if (hosted) {
    try {
      await deps.sendMainHosted(hosted, BUILTIN_GH_CHAT_HOOK_FEATURE);
    } catch (error) {
      await Promise.resolve(
        deps.notifyFailed(
          error instanceof Error ? error.message : String(error),
        ),
      ).catch(() => undefined);
      throw error;
    }
    return { chatId: plan.chatId };
  }
  const { tab } = plan;
  const sent = await routeChatSendToDaemon(
    {
      projectId: plan.projectId,
      worktreeId: plan.worktreeId,
      chatId: plan.chatId,
      userMessageId: plan.userMessageId,
      text: plan.promptText,
      initiationSource: 'hook',
      deferredToolsAllowed: plan.routeFacts.deferredToolsAllowed !== false,
      ...(plan.botModeOrigins !== undefined && {
        botModeOrigins: plan.botModeOrigins,
      }),
      ...(tab.model ? { model: tab.model } : {}),
      ...(tab.thinkingLevel ? { thinkingLevel: tab.thinkingLevel } : {}),
      ...(tab.approvalMode ? { approvalMode: tab.approvalMode } : {}),
      ...(tab.selectedRepoId ? { selectedRepoId: tab.selectedRepoId } : {}),
    },
    {
      ...deps,
      caller: () => daemonHostChatCaller(BUILTIN_GH_CHAT_HOOK_FEATURE),
      trustedHostSend: {
        feature: BUILTIN_GH_CHAT_HOOK_FEATURE,
        initiator: 'local',
      },
    },
  );
  if (sent === undefined)
    throw unwired(
      'route_changed',
      'The chat was created but its first turn could not start.',
    );
  return { chatId: plan.chatId };
}
