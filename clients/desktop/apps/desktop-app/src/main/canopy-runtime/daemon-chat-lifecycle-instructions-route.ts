import { runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { ChatLifecycleInstruction as LifecycleInstruction } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { assertNewChatIdsWithinCap } from '../lib/new-id-cap';
import {
  assertChatCommandMayRunInMain,
  markCapturedChatCommandDaemonRouted,
} from './core-chat-command-adapter';
import {
  abandonedAfterDispatch,
  admittedLifecycle,
  electronDaemonChatLifecycleWrites,
  resolveChatLifecycleRoute,
  type ChatLifecycleRouteOptions,
  type LifecycleResult,
} from './daemon-chat-lifecycle-route';
import type { ChatScopeGuard } from './daemon-chat-route';
import {
  assertDaemonChatWriter,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import type { ElectronDaemonClient } from './electron-daemon-host';
import type { CoreChatResetToPointParams } from '@canopy/protocol/canopy-core';

/**
 * CAN-9199 S28: the chat lifecycle instruction handlers. The routing policy,
 * daemon session and daemon writes live in daemon-chat-lifecycle-route.ts.
 */

type LifecycleHandler = (
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<LifecycleResult>;

/**
 * Wraps served lifecycle commands with the daemon route: a
 * command the daemon serves whole runs there with no fallback, every other
 * command runs in process. Both sides bind the same command keys.
 */
export function routeChatLifecycleInstructions(
  inProcess: Record<LifecycleInstruction, LifecycleHandler>,
  guard: ChatScopeGuard,
  options: ChatLifecycleRouteOptions = {},
): Record<LifecycleInstruction, LifecycleHandler> {
  const route = resolveChatLifecycleRoute(options);
  const daemon = options.daemon ?? electronDaemonChatLifecycleWrites;
  const routed =
    (operation: LifecycleInstruction): LifecycleHandler =>
    async (raw, context) => {
      const target =
        route() === 'daemon'
          ? admittedLifecycle(
              operation,
              raw,
              options.workspaceType,
              context.caller,
            )
          : undefined;
      if (!target) {
        assertChatCommandMayRunInMain();
        return inProcess[operation](raw, context);
      }
      const { params } = target;
      if (
        params._meta.idempotencyKey !== params.commandId ||
        context.metadata.idempotencyKey !== params.commandId
      )
        throw canopyInvalidArgumentError(
          'Chat command ID and idempotency key must match.',
        );
      assertNewChatIdsWithinCap(params.action);
      const release = options.fingerprints?.claim(
        { projectId: params.projectId, worktreeId: params.worktreeId },
        params.commandId,
        operation,
        raw,
      );
      markCapturedChatCommandDaemonRouted();
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      try {
        const result = await guard(
          { projectId: params.projectId, worktreeId: params.worktreeId },
          () =>
            runAgentHostWrite({
              operation,
              daemon: async (attempt) => {
                let dispatched = false;
                try {
                  return await daemon.write(
                    target,
                    {
                      markReached: attempt.markReached,
                      markDispatched: () => {
                        dispatched = true;
                        attempt.markDispatched();
                        // The dispatcher answers a later abort as unknown too.
                        context.markDispatched?.();
                      },
                    },
                    context.signal,
                    {
                      idempotencyKey: params.commandId,
                      deadlineAt,
                      traceparent,
                      tracestate,
                    },
                  );
                } catch (error) {
                  // Abandoning a sent write is not a refusal: it may commit.
                  if (
                    dispatched &&
                    abandonedAfterDispatch(error, context.signal)
                  )
                    throw new CanopyOutcomeUnknownError();
                  throw error;
                }
              },
            }),
        );
        if (result.outcome === 'conflict') release?.();
        return result;
      } catch (error) {
        // The daemon may have committed, including after a local cancel or
        // session teardown once sent: the key stays bound to this command
        // until a same-key replay reconciles it.
        if (!(error instanceof CanopyOutcomeUnknownError)) release?.();
        throw typedChatDaemonError(error);
      }
    };
  return {
    'core.chat.archive': routed('core.chat.archive'),
    'core.chat.delete': routed('core.chat.delete'),
    'core.chat.fork': routed('core.chat.fork'),
    'core.chat.create': routed('core.chat.create'),
    'core.chat.update': routed('core.chat.update'),
  };
}

type ResetTarget = {
  projectId: string;
  worktreeId: string;
  chatId: string;
  userMessageId: string;
};

/** The reset route's options; tests inject the daemon session. */
export type ChatResetRouteOptions = ChatLifecycleRouteOptions & {
  readonly session?: () => Promise<
    Pick<ElectronDaemonClient, 'instruction'> & {
      readonly signal?: AbortSignal;
    }
  >;
};

/**
 * CAN-9199 B3-E: one `core.chat.resetToPoint` on the daemon under the daemon
 * route, else null. No fallback once routed: an unreachable daemon throws
 * typed, a lost reply after dispatch is an unknown outcome (Git may have
 * been restored), and the daemon's refusal (`execution_uncomposed` until
 * CAN-9909 8-C composes live turns) stays typed.
 */
async function resetOnDaemon<T>(
  params: unknown,
  options: ChatResetRouteOptions,
  signal?: AbortSignal,
  context?: CanopyHandlerContext,
): Promise<T | null> {
  if (resolveChatLifecycleRoute(options)() !== 'daemon') return null;
  // CAN-9199 CQ-2a: a dispatcher caller must be this computer's own, before
  // any daemon call (the channel's caller is its window).
  if (context) assertDaemonChatWriter(context.caller, 'core.chat.resetToPoint');
  try {
    return (await runAgentHostWrite({
      operation: 'core.chat.resetToPoint',
      daemon: async (attempt) => {
        const client = await (
          options.session ??
          ((): Promise<ElectronDaemonClient> =>
            openDaemonChatSession('electron-main:chat-reset', [
              'core.chat.write',
            ]))
        )();
        attempt.markReached();
        attempt.markDispatched();
        try {
          return await client.instruction(
            'core.chat.resetToPoint',
            params as CoreChatResetToPointParams,
            {
              signal,
            },
          );
        } catch (error) {
          if (signal?.aborted || client.signal?.aborted)
            throw new CanopyOutcomeUnknownError();
          throw error;
        }
      },
    })) as T;
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw typedChatDaemonError(error);
  }
}

/** `chat:reset-to-point` under the daemon route; null in process. */
export function resetDaemonChatToPoint<Tab>(
  { projectId, worktreeId, chatId, userMessageId }: ResetTarget,
  options: ChatResetRouteOptions = {},
): Promise<{ tab: Tab } | null> {
  return resetOnDaemon(
    { scope: { workspaceId: projectId, worktreeId }, chatId, userMessageId },
    options,
  );
}

/**
 * The desktop owner of `core.chat.resetToPoint`: it forwards to the daemon
 * under the daemon route; in process the channel answers from Electron
 * main, so the operation itself is not served.
 */
export function routeChatResetToPoint(
  options: ChatResetRouteOptions = {},
): (params: unknown, context: CanopyHandlerContext) => Promise<never> {
  return async (params, context) => {
    const result = await resetOnDaemon<never>(
      params,
      options,
      context.signal,
      context,
    );
    if (result === null)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Only the daemon chat host serves this operation.',
        details: { reason: 'unserved', operation: 'core.chat.resetToPoint' },
        retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
      });
    return result;
  };
}
