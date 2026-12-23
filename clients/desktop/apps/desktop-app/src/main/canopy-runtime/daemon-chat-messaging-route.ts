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
import type { ChatScopeGuard } from './daemon-chat-route';
import { trustedHostSendFeature } from './daemon-host-send-trust';
import { isMainFeatureChatCaller } from './daemon-routable-caller';
import {
  assertDaemonChatWriter,
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

/**
 * CAN-9199 S31a: desktop route for `core.chat.message.send`. Under
 * `in_process` (the compiled production rows today) the in-process message
 * adapter answers every send as before. Under `daemon`, a terminal initial
 * prompt commit (`origin.kind: 'terminalInitialPrompt'`) whose legacy command
 * carries nothing beyond the wire params goes to `core-daemon` over Electron
 * main's proven-peer `core.chat.write` session, with no in-process fallback:
 * an unreachable daemon throws typed, a lost reply after dispatch throws
 * `CanopyOutcomeUnknownError`, and a daemon refusal stays typed.
 *
 * CAN-9199 B2-A (S31b): under `daemon` a standard send whose legacy command
 * carries only wire fields goes to the daemon too, where its turn launches
 * through the chat host's turn runs (CAN-9909 8-C); until 8-C composes a
 * provider launch, the daemon answers it `applied` with `turnDispatch:
 * 'failed'` and records the unaccepted end. A send or terminal prompt
 * carrying main-only state (attachments, file references, pending system
 * instructions, input mode, watcher facts, execution options) is refused
 * typed under `daemon`, because the wire params cannot carry it and nothing
 * falls back (Ruling 17:58 Q3).
 */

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

/** The daemon's side of a routed send; tests inject one. */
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
}

/** Electron main's chat sends on its proven-peer daemon session. */
export const electronDaemonChatMessagingWrites: DaemonChatMessagingWrites = {
  send: async (params, attempt, signal, metadata) => {
    const client = await openDaemonChatSession('electron-main:chat-messaging', [
      'core.chat.write',
    ]);
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.message.send', params, {
      signal,
      metadata,
    });
  },
};

/** Where a terminal prompt commit runs: the injected route, else the compiled one. */
export function resolveChatMessagingRoute(
  options: ChatMessagingRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_MESSAGING_PLATFORMS, options);
}

/**
 * Whether the daemon route takes this send. One carrying host state the wire
 * cannot carry is refused typed: after the chat-row flip it never writes in
 * process (Ruling 17:58 Q3). The flip is gated on the S31b wire revision
 * (CAN-9909 8-C `core.chat.turn.launch`) carrying the composer's fields.
 */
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

/** Wraps `core.chat.message.send` with the daemon route; no fallback once routed. */
export function routeChatMessagingInstructions(
  inProcess: SendInstructions,
  guard: ChatScopeGuard,
  options: ChatMessagingRouteOptions = {},
): SendInstructions {
  const route = resolveChatMessagingRoute(options);
  const daemon = options.daemon ?? electronDaemonChatMessagingWrites;
  return {
    'core.chat.message.send': async (params, context) => {
      // CAN-9909 SO-1: never relayed on main's peer, whatever the route.
      if (params.agentSend !== undefined) throw agentSendFromCaller();
      // CAN-9908: main's own facts only from its own trusted host send for
      // that feature, by that feature's caller; never a caller's.
      if (
        params.hostSend !== undefined &&
        (trustedHostSendFeature() !== params.hostSend.feature ||
          !isMainFeatureChatCaller(context.caller, params.hostSend.feature))
      )
        throw hostSendFromCaller();
      if (route() !== 'daemon' || !isRoutableSend(params)) {
        return inProcess['core.chat.message.send'](params, context);
      }
      // CAN-9199 CQ-2a: this computer's callers only, before any daemon call.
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
        return await guard(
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
                // As the in-process adapter: admission ends once the write is sent.
                legacy?.releaseAdmission();
                return sent;
              },
            }),
        );
      } catch (error) {
        throw typedChatDaemonError(error);
      }
    },
  };
}

/**
 * Wraps the chat message adapter so terminal prompt commits follow the daemon
 * route; every other send and the queue instructions keep their handlers.
 */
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
