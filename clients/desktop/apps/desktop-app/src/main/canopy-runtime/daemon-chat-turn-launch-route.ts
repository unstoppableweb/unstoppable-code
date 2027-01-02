import {
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  chatTurnLaunchRevisionOf,
  type CanopyInstructionResult,
  type CanopyRequestMetadata,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchParams,
  type CoreChatTurnLaunchResult,
} from '@canopy/protocol/canopy-core';
import { DAEMON_CHAT_MESSAGING_PLATFORMS } from './daemon-chat-messaging-route';
import {
  connectTrustedMainSends,
  isSavedMainSend,
} from './daemon-trusted-host-connection';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  startRepeatingWhileBusy,
  type RepeatedStart,
} from './service-overload-repeat';

type LaunchParams = CoreChatTurnLaunchParams;
type LaunchResult = CoreChatTurnLaunchResult;

export interface DaemonChatTurnLaunchWrites {
  launch(
    params: LaunchParams,
    attempt: AgentHostWriteAttempt,
    signal?: AbortSignal,
    metadata?: CanopyRequestMetadata,
  ): Promise<LaunchResult>;
}

export const electronDaemonChatTurnLaunchWrites: DaemonChatTurnLaunchWrites = {
  launch: async (params, attempt, signal, metadata) => {
    const client = await (isSavedMainSend(params)
      ? connectTrustedMainSends()
      : openDaemonChatSession('electron-main:chat-messaging', [
          'core.chat.write',
        ]));
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.turn.launch', params, {
      signal,
      metadata,
    });
  },
};

function refused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message,
    details: { reason: 'not_admitted' },
    retry: { kind: 'never' },
  });
}

export async function launchAdmittedTurn(
  input: {
    readonly send: CanopyInstructionResult<'core.chat.message.send'>;
    readonly scope: { workspaceId: string; worktreeId: string };
    readonly chatId: string;
    readonly messageId: string;
    readonly launchRequestId: string;
    readonly intent: CoreChatTurnLaunchIntent;
  },
  options: {
    readonly writes?: DaemonChatTurnLaunchWrites;
    readonly route?: () => AgentHostRoute;
    readonly whileBusy?: RepeatedStart;
  } = {},
): Promise<LaunchResult> {
  const route = resolveDaemonChatRoute(
    DAEMON_CHAT_MESSAGING_PLATFORMS,
    options.route ? { route: options.route } : {},
  );
  if (route() !== 'daemon')
    throw refused('Chat turn launches run on the daemon route only.');
  const receipt = input.send.launchReceipt;
  if (
    !receipt ||
    (input.send.outcome !== 'applied' &&
      input.send.outcome !== 'already_applied') ||
    input.send.messageId !== input.messageId
  )
    throw refused('The send carried no launch receipt for this message.');
  const writes = options.writes ?? electronDaemonChatTurnLaunchWrites;
  const params: LaunchParams = {
    scope: input.scope,
    chatId: input.chatId,
    messageId: input.messageId,
    receipt,
    launchRequestId: input.launchRequestId,
    intent: input.intent,
    revision: chatTurnLaunchRevisionOf(input.intent),
    _meta: { idempotencyKey: input.launchRequestId },
  };
  const { whileBusy } = options;
  try {
    return await runAgentHostWrite({
      operation: 'core.chat.turn.launch',
      daemon: (attempt) => {
        const start = (): Promise<LaunchResult> =>
          writes.launch(params, attempt, undefined, {
            idempotencyKey: input.launchRequestId,
          });
        return whileBusy ? startRepeatingWhileBusy(whileBusy, start) : start();
      },
    });
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}
