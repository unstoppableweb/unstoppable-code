import {
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  CORE_CHAT_TURN_LAUNCH_REVISION,
  type CanopyInstructionResult,
  type CanopyRequestMetadata,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchParams,
  type CoreChatTurnLaunchResult,
} from '@canopy/protocol/canopy-core';
import { DAEMON_CHAT_MESSAGING_PLATFORMS } from './daemon-chat-messaging-route';
import { recordDaemonLaunchedTurn } from './daemon-launched-turns';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

/*
 * CAN-9909 8-C S31b: Electron main's caller of `core.chat.turn.launch`. A
 * routed standard send that the daemon admitted with a launch receipt is
 * launched here, under `daemon` only, with no in-process fallback. A lost
 * reply throws `CanopyOutcomeUnknownError`, and the caller replays the SAME
 * `launchRequestId`. The INTERIM body wiring is Lane 2's CQ-2b-1.
 */

// Typed on the turn-launch aliases: the op stays out of the composed core
// registry until the daemon serves it (Ruling 09:58 A).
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

/** Same proven-peer session as sends: 'electron-main:chat-messaging', ['core.chat.write'] (no new id). */
export const electronDaemonChatTurnLaunchWrites: DaemonChatTurnLaunchWrites = {
  launch: async (params, attempt, signal, metadata) => {
    const client = await openDaemonChatSession('electron-main:chat-messaging', [
      'core.chat.write',
    ]);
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

/** Send → launch, no in-process fallback. */
export async function launchAdmittedTurn(
  input: {
    /** Must carry `launchReceipt`. */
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
    revision: CORE_CHAT_TURN_LAUNCH_REVISION,
    _meta: { idempotencyKey: input.launchRequestId },
  };
  let result: LaunchResult;
  try {
    result = await runAgentHostWrite({
      operation: 'core.chat.turn.launch',
      daemon: (attempt) =>
        writes.launch(params, attempt, undefined, {
          idempotencyKey: input.launchRequestId,
        }),
    });
  } catch (error) {
    throw typedChatDaemonError(error);
  }
  // CAN-9909: a turn the daemon may run is a parent its subagent admission
  // can serve children of. A parked launch waits behind the chat's running
  // turn and must not replace that turn's entry.
  if (
    result.disposition === 'accepted' ||
    result.disposition === 'pending' ||
    result.disposition === 'outcome_unknown'
  )
    recordDaemonLaunchedTurn(
      { ...input.scope, chatId: input.chatId },
      {
        messageId: input.messageId,
        selectedModelId: input.intent.model.selectedModelId,
      },
    );
  return result;
}
