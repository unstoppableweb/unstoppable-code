import { checkWindowSend } from './window-send-admission';
import {
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { FAILED_TURN_RETRY_PREFIX } from '@canopy/protocol/remote-control';
import type {
  CanopyInstructionHandlerMap,
  CanopyInstructionParams,
  CanopyInstructionResult,
  CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import {
  agentSendFromCaller,
  hostSendFromCaller,
  capturedLegacyChatMessageCommand,
} from './core-chat-message-command-adapter';
import {
  PICKED_ROUTE,
  staysInMain,
  type ChatSendRouteFacts,
} from './chat-send-route-facts';
import { asDaemonReads } from './agent-chat-send-attempt';
import { namesMainHostedRow } from './daemon-chat-main-hosted-offer-wire';
import type { ChatScopeGuard } from './daemon-chat-route';
import {
  composedChatSendCommandId,
  noteComposedSendSessionFailure,
  isTrustedAttachmentSend,
  trustedHostSendFeature,
} from './daemon-host-send-trust';
import {
  isDaemonRoutableCaller,
  isMainFeatureChatCaller,
} from './daemon-routable-caller';
import {
  admitTrustedHostSend,
  connectTrustedMainSends,
} from './daemon-trusted-host-connection';
import { planSendAttemptOf, planSendFromCaller } from './plan-send-attempt';
import { sendRepeatingWhileBusy } from './service-overload-repeat';
import { daemonUnreachableReason } from './electron-daemon-connection';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  assertDaemonChatWriter,
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

export const DAEMON_CHAT_MESSAGING_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

type SendInstructions = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  'core.chat.message.send'
>;
type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;

export interface DaemonChatMessagingWrites {
  send(
    params: SendParams,
    attempt: AgentHostWriteAttempt,
    signal?: AbortSignal,
    metadata?: CanopyRequestMetadata,
  ): Promise<SendResult>;
}

export interface ChatMessagingRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatMessagingWrites;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly onLaunchPromptSaved?: (params: SendParams) => Promise<void>;
}

const startsPlan = (params: SendParams): boolean =>
  params.planReviewApproval !== undefined ||
  params.trackedPlanImplementation !== undefined;

const repeatsTurn = ({ messageId, commandId }: SendParams): boolean =>
  messageId.startsWith(`${FAILED_TURN_RETRY_PREFIX}-`) &&
  composedChatSendCommandId() === commandId;

export const electronDaemonChatMessagingWrites: DaemonChatMessagingWrites = {
  send: async (params, attempt, signal, metadata) => {
    const client = await (
      params.hostSend === undefined && params.initiationSource === undefined
        ? openDaemonChatSession('electron-main:chat-messaging', [
            'core.chat.write',
            ...(startsPlan(params) ||
            params.writtenByPerson ||
            repeatsTurn(params)
              ? (['core.chat.agentSend'] as const)
              : []),
            ...(params.botModeOrigins !== undefined
              ? (['core.chat.ingest'] as const)
              : []),
          ])
        : connectTrustedMainSends()
    ).catch((error: unknown) => {
      noteComposedSendSessionFailure(
        params.commandId,
        daemonUnreachableReason(error) === 'connect_timeout',
      );
      throw error;
    });
    checkWindowSend(params.messageId, true);
    attempt.markReached();
    attempt.markDispatched();
    return sendRepeatingWhileBusy(
      {
        chatId: params.chatId,
        messageId: params.messageId,
        signal,
        deadlineAt: metadata?.deadlineAt,
      },
      () =>
        client.instruction(
          'core.chat.message.send',
          asDaemonReads(client.manifest, params),
          { signal, metadata },
        ),
    );
  },
};

export type { ChatSendRouteFacts };

export function resolveChatMessagingRoute(
  options: ChatMessagingRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_MESSAGING_PLATFORMS, options);
}

export function resolveChatSendRoute(
  options: ChatMessagingRouteOptions = {},
): (send: ChatSendRouteFacts) => AgentHostRoute {
  const route = resolveChatMessagingRoute(options);
  return (send) =>
    route() === 'daemon' &&
    (send.deferredToolsAllowed === false
      ? !staysInMain(send)
      : send[PICKED_ROUTE] === 'daemon')
      ? 'daemon'
      : 'in_process';
}

function isRoutableSend(params: SendParams): boolean {
  if (capturedLegacyChatMessageCommand()?.carriesHostState === true)
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This message carries settings the core cannot take yet.',
      details: {
        reason: 'host_state_unwired',
        operation: 'core.chat.message.send',
      },
      retry: { kind: 'never' },
    });
  return (
    params.origin === undefined ||
    params.origin.kind === 'terminalInitialPrompt'
  );
}

async function noteLaunchPromptSaved(
  params: SendParams,
  note: ChatMessagingRouteOptions['onLaunchPromptSaved'],
): Promise<void> {
  try {
    await note?.(params);
  } catch (error) {
    logMainProcessWarn('[chat-summary] Terminal naming failed to start', error);
  }
}

export function routeChatMessagingInstructions(
  inProcess: SendInstructions,
  guard: ChatScopeGuard,
  options: ChatMessagingRouteOptions = {},
): SendInstructions {
  const route = resolveChatMessagingRoute(options);
  const daemon = options.daemon ?? electronDaemonChatMessagingWrites;
  return {
    'core.chat.message.send': async (params, context) => {
      if (params.agentSend !== undefined) throw agentSendFromCaller();
      if (params.stagePrompt !== undefined || params.remoteBridge !== undefined)
        throw hostSendFromCaller();
      if (
        (params.launchIntent !== undefined ||
          params.botModeOrigins !== undefined ||
          params.writtenByPerson !== undefined) &&
        composedChatSendCommandId() !== params.commandId
      )
        throw hostSendFromCaller();
      if (
        params.hostSend !== undefined &&
        (trustedHostSendFeature() !== params.hostSend.feature ||
          !isMainFeatureChatCaller(context.caller, params.hostSend.feature))
      )
        throw hostSendFromCaller();
      if (params.hostSend || params.initiationSource !== undefined)
        admitTrustedHostSend(params, context.caller);
      if (namesMainHostedRow(params)) throw hostSendFromCaller();
      if (params.hostAttachments !== undefined && !isTrustedAttachmentSend())
        throw hostSendFromCaller();
      if (route() !== 'daemon' || !isRoutableSend(params)) {
        return inProcess['core.chat.message.send'](params, context);
      }
      if (
        startsPlan(params) &&
        (!planSendAttemptOf(params.messageId)?.names(params) ||
          !isDaemonRoutableCaller(context.caller))
      )
        throw planSendFromCaller();
      assertDaemonChatWriter(context.caller, 'core.chat.message.send');
      if (
        params._meta.idempotencyKey !== params.commandId ||
        context.metadata.idempotencyKey !== params.commandId
      ) {
        throw canopyInvalidArgumentError(
          'Chat command id must match the idempotency key.',
        );
      }
      const legacy = capturedLegacyChatMessageCommand();
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      try {
        const sent = await guard(
          {
            projectId: params.scope.workspaceId,
            worktreeId: params.scope.worktreeId,
          },
          () =>
            runAgentHostWrite({
              operation: 'core.chat.message.send',
              daemon: (attempt) => {
                const sent = daemon.send(params, attempt, context.signal, {
                  idempotencyKey: params.commandId,
                  deadlineAt,
                  traceparent,
                  tracestate,
                });
                legacy?.releaseAdmission();
                return sent;
              },
            }),
        );
        if (
          params.origin?.kind === 'terminalInitialPrompt' &&
          (sent.outcome === 'applied' || sent.outcome === 'already_applied')
        )
          void noteLaunchPromptSaved(params, options.onLaunchPromptSaved);
        return sent;
      } catch (error) {
        throw typedChatDaemonError(error);
      }
    },
  };
}

export function wrapChatMessageAdapterWithDaemonMessagingRoute(
  adapter: {
    readonly instructions?: Partial<
      CanopyInstructionHandlerMap<CanopyHandlerContext>
    >;
  },
  guard: ChatScopeGuard,
  options: ChatMessagingRouteOptions = {},
): {
  readonly instructions: Partial<
    CanopyInstructionHandlerMap<CanopyHandlerContext>
  >;
} {
  const send = adapter.instructions?.['core.chat.message.send'];
  if (!send) return { instructions: { ...adapter.instructions } };
  return {
    instructions: {
      ...adapter.instructions,
      ...routeChatMessagingInstructions(
        { 'core.chat.message.send': send },
        guard,
        options,
      ),
    },
  };
}
