import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type {
  CoreChatBotDecisionOverrideParams,
  CoreChatBotDecisionOverrideResult,
} from '@canopy/protocol/canopy-core';
import {
  resolveChatLifecycleRoute,
  type ChatLifecycleRouteOptions,
} from './daemon-chat-lifecycle-route';
import {
  assertDaemonChatWriter,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';

/*
 * CAN-9199 L2-2: `bots:decision-override` under the daemon route (the chat
 * lifecycle route and platforms): the daemon commits, main writes nothing.
 */

const OPERATION = 'core.chat.botDecision.override';

/** The override route's options; tests inject the daemon session. */
export type ChatBotDecisionRouteOptions = ChatLifecycleRouteOptions & {
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction'> & {
      readonly signal?: AbortSignal;
    }
  >;
};

type OverrideTarget = {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly toolUseId: string;
};

/** The daemon's answer under the daemon route, else null; no fallback once routed. */
async function overrideOnDaemon(
  params: CoreChatBotDecisionOverrideParams,
  options: ChatBotDecisionRouteOptions,
  signal?: AbortSignal,
  context?: CanopyHandlerContext,
): Promise<CoreChatBotDecisionOverrideResult | null> {
  if (resolveChatLifecycleRoute(options)() !== 'daemon') return null;
  // A dispatcher caller must be this computer's own, before any daemon call
  // (the IPC channel's caller is its trusted window).
  if (context) assertDaemonChatWriter(context.caller, OPERATION);
  try {
    return await runAgentHostWrite({
      operation: OPERATION,
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): Promise<ElectronDaemonClient> =>
            openDaemonChatSession('electron-main:chat-lifecycle', [
              'core.chat.write',
            ]))
        )();
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(OPERATION, params, { signal });
        } catch (error) {
          if (signal?.aborted || client.signal?.aborted)
            throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

/** `bots:decision-override` under the daemon route; null in process. */
export function overrideBotDecisionOnDaemon(
  { projectId, worktreeId, chatId, toolUseId }: OverrideTarget,
  options: ChatBotDecisionRouteOptions = {},
): Promise<CoreChatBotDecisionOverrideResult | null> {
  return overrideOnDaemon(
    { scope: { workspaceId: projectId, worktreeId }, chatId, toolUseId },
    options,
  );
}

/** The op's desktop owner: forwards under the daemon route, else unserved. */
export function routeChatBotDecisionOverride(
  options: ChatBotDecisionRouteOptions = {},
): (
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<CoreChatBotDecisionOverrideResult> {
  return async (params, context) => {
    const result = await overrideOnDaemon(
      params as CoreChatBotDecisionOverrideParams,
      options,
      context.signal,
      context,
    );
    if (result === null)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Only the daemon chat host serves this operation.',
        details: { reason: 'unserved', operation: OPERATION },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    return result;
  };
}
