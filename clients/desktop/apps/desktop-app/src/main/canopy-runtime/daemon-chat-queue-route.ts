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
import type { ChatCommandExecutionOptions } from '@canopy/desktop-shared/types';
import { assertChatPairingAuthorized } from '../services/chat-dispatch-authorization';
import { currentLegacyChatMessageCommand } from './core-chat-message-command-adapter';
import type { ChatScopeGuard } from './daemon-chat-route';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import {
  assertDaemonChatWriter,
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
  withDaemonQueueEntryIds,
} from './daemon-chat-session';

/**
 * CAN-9199 S29a: desktop route for `core.chat.queue.entry.cancel` and
 * `core.chat.queue.entry.update`. Under `in_process` (compiled production
 * rows today), the in-process message adapter answers as before. Under
 * `daemon`, both instructions route to `core-daemon` over Electron main's
 * proven-peer `core.chat.write` session with zero in-process fallback: an
 * unreachable daemon throws typed, a lost reply after dispatch throws
 * `CanopyOutcomeUnknownError`, and a reached daemon's refusal (including
 * `steer` -> `capability_unavailable` `reason: 'execution_uncomposed'`) stays
 * typed.
 */

export const DAEMON_CHAT_QUEUE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

type ChatQueueInstructionName =
  | 'core.chat.queue.entry.cancel'
  | 'core.chat.queue.entry.update';

export type ChatQueueInstructions = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  ChatQueueInstructionName
>;

/** The daemon's side of a routed chat queue instruction; tests inject one. */
export interface DaemonChatQueueWrites {
  cancel(
    params: CanopyInstructionParams<'core.chat.queue.entry.cancel'>,
    attempt: AgentHostWriteAttempt,
    signal?: AbortSignal,
    metadata?: CanopyRequestMetadata,
  ): Promise<CanopyInstructionResult<'core.chat.queue.entry.cancel'>>;
  update(
    params: CanopyInstructionParams<'core.chat.queue.entry.update'>,
    attempt: AgentHostWriteAttempt,
    signal?: AbortSignal,
    metadata?: CanopyRequestMetadata,
  ): Promise<CanopyInstructionResult<'core.chat.queue.entry.update'>>;
}

export interface ChatQueueRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatQueueWrites;
  readonly platform?: () => PlatformOperatingSystem | null;
}

const daemonSession = (): ReturnType<typeof openDaemonChatSession> =>
  openDaemonChatSession('electron-main:chat-queue', ['core.chat.write']);

/** Electron main's chat queue writes on its proven-peer daemon session. */
export const electronDaemonChatQueueWrites: DaemonChatQueueWrites = {
  cancel: async (params, attempt, signal, metadata) => {
    const client = await daemonSession();
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.queue.entry.cancel', params, {
      signal,
      metadata,
    });
  },
  update: async (params, attempt, signal, metadata) => {
    const client = await daemonSession();
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction('core.chat.queue.entry.update', params, {
      signal,
      metadata,
    });
  },
};

function assertMatchingIdempotencyKey(
  commandId: string,
  wireKey: string,
  contextKey: string | undefined,
): void {
  if (wireKey !== commandId || contextKey !== commandId) {
    throw canopyInvalidArgumentError(
      'Chat command id must match the idempotency key.',
    );
  }
}

/**
 * The host-only facts a remote controller's queue action carries into the
 * in-process port (`ChatStateService.queueCommand`): its live pairing check,
 * re-run as the queue write publishes (CAN-7877); the session that owns the
 * edit holds it takes (CAN-8548); its input attribution (CAN-8335); and the
 * one-window live-rows-only rule (CAN-8532). The daemon's proven-peer session
 * acts as this computer's desktop and can enforce none of them.
 */
const REMOTE_CONTROLLER_FACTS = [
  'canCommitSend',
  'canCommitSettings',
  'remoteController',
  'oneWindowController',
  'remoteInput',
  'remoteSenderLabel',
  'remoteHoldOwner',
  'queueLiveRowsOnly',
  'portalSend',
] as const satisfies readonly (keyof ChatCommandExecutionOptions)[];

/**
 * A routed queue write is never more permissive than the in-process one.
 * First the same pairing check `queueCommand` runs before any write: a
 * remote controller whose pairing went is refused exactly as in process.
 * Then any remaining remote-controller or Portal fact is refused typed,
 * because no trusted daemon binding carries it yet; this computer's own
 * window and core callers carry none and route as before.
 */
function assertDaemonRoutableCaller(operation: ChatQueueInstructionName): void {
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy) return;
  const options = legacy.executionOptions;
  assertChatPairingAuthorized(options?.canCommitSend);
  const facts = options
    ? REMOTE_CONTROLLER_FACTS.filter((fact) => options[fact] !== undefined)
    : [];
  const portal = legacy.request.origin === 'portal';
  if (facts.length === 0 && !portal) return;
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "Another computer's queue changes are not available on this core yet.",
    details: {
      reason: 'remote_authorization_unbound',
      operation,
      unsupported: portal ? [...facts, 'origin'] : [...facts],
    },
    retry: { kind: 'never' },
  });
}

type ChatQueueUpdateParams =
  CanopyInstructionParams<'core.chat.queue.entry.update'>;

/**
 * The trusted binding for a window edit's attachments. In process,
 * `queueCommand` sets an edit's file references, attachment paths and prompt
 * contexts to exactly what the captured legacy command carries (none clears
 * them). The routed edit carries the same as `mutation.attachments`:
 * `replace` with the captured fields, or `clear` when it has none, so the
 * daemon commits what the window saved. Only the captured command supplies
 * them; a core caller's own `mutation.attachments` is refused, as in process.
 */
function withCapturedEditAttachments(
  params: ChatQueueUpdateParams,
): ChatQueueUpdateParams {
  const { mutation } = params;
  if (mutation.kind !== 'edit') return params;
  if (mutation.attachments !== undefined) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Queued edit attachments are not available on this core.',
      details: {
        reason: 'unserved',
        unsupported: ['mutation.attachments'],
      },
      retry: { kind: 'never' },
    });
  }
  const legacy = currentLegacyChatMessageCommand();
  if (!legacy) return params;
  const { request } = legacy;
  const command = request.command;
  if (
    command.type !== 'chat.edit_queued_message' ||
    request.commandId !== params.commandId ||
    command.chatId !== params.chatId ||
    command.queuedMessageId !== params.entryId
  ) {
    throw canopyInvalidArgumentError(
      'core.chat.queue.entry.update requires a matching chat command.',
    );
  }
  const { fileReferences, attachmentPaths, attachmentPromptContexts } = command;
  const attachments =
    fileReferences === undefined &&
    attachmentPaths === undefined &&
    attachmentPromptContexts === undefined
      ? { mode: 'clear' as const }
      : {
          mode: 'replace' as const,
          ...(fileReferences && { fileReferences }),
          ...(attachmentPaths && { attachmentPaths }),
          ...(attachmentPromptContexts && { attachmentPromptContexts }),
        };
  return { ...params, mutation: { ...mutation, attachments } };
}

/**
 * The params core-daemon gets: a legacy standalone-chat scope as its cowork
 * workspace's `home` scope, as the routed reads send it (CAN-9909 8a-H SC-2;
 * the daemon refuses the raw alias). The scope guard keeps the caller's own
 * scope, and the command id stays the idempotency key.
 */
function daemonScoped<
  Params extends {
    readonly scope: { workspaceId: string; worktreeId: string };
  },
>(params: Params): Params {
  const scope = canonicalDaemonRoutedChatScope(params.scope);
  return scope === params.scope ? params : { ...params, scope };
}

async function writeOnDaemon<T>(
  guard: ChatScopeGuard,
  scope: { workspaceId: string; worktreeId: string },
  operation: ChatQueueInstructionName,
  write: (attempt: AgentHostWriteAttempt) => Promise<T>,
): Promise<T> {
  try {
    return await guard(
      { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
      () => runAgentHostWrite({ operation, daemon: write }),
    );
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

/** Where chat queue mutations run: the injected route, else the compiled one. */
export function resolveChatQueueRoute(
  options: ChatQueueRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_QUEUE_PLATFORMS, options);
}

/** Wraps queue cancel and update with the daemon route; no fallback under `daemon`. */
export function routeChatQueueInstructions(
  inProcess: ChatQueueInstructions,
  guard: ChatScopeGuard,
  options: ChatQueueRouteOptions = {},
): ChatQueueInstructions {
  const route = resolveChatQueueRoute(options);
  const daemon = options.daemon ?? electronDaemonChatQueueWrites;
  return {
    'core.chat.queue.entry.cancel': (params, context) => {
      if (route() !== 'daemon') {
        return inProcess['core.chat.queue.entry.cancel'](params, context);
      }
      assertDaemonChatWriter(context.caller, 'core.chat.queue.entry.cancel');
      assertDaemonRoutableCaller('core.chat.queue.entry.cancel');
      assertMatchingIdempotencyKey(
        params.commandId,
        params._meta.idempotencyKey,
        context.metadata.idempotencyKey,
      );
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      return writeOnDaemon(
        guard,
        params.scope,
        'core.chat.queue.entry.cancel',
        (attempt) =>
          daemon.cancel(
            daemonScoped(withDaemonQueueEntryIds(params)),
            attempt,
            context.signal,
            {
              idempotencyKey: params.commandId,
              deadlineAt,
              traceparent,
              tracestate,
            },
          ),
      );
    },
    'core.chat.queue.entry.update': (params, context) => {
      if (route() !== 'daemon') {
        return inProcess['core.chat.queue.entry.update'](params, context);
      }
      assertDaemonChatWriter(context.caller, 'core.chat.queue.entry.update');
      assertDaemonRoutableCaller('core.chat.queue.entry.update');
      assertMatchingIdempotencyKey(
        params.commandId,
        params._meta.idempotencyKey,
        context.metadata.idempotencyKey,
      );
      const routed = withCapturedEditAttachments(params);
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      return writeOnDaemon(
        guard,
        params.scope,
        'core.chat.queue.entry.update',
        (attempt) =>
          daemon.update(
            daemonScoped(withDaemonQueueEntryIds(routed)),
            attempt,
            context.signal,
            {
              idempotencyKey: params.commandId,
              deadlineAt,
              traceparent,
              tracestate,
            },
          ),
      );
    },
  };
}

/**
 * Wraps the in-process chat message adapter so `core.chat.queue.entry.cancel`
 * and `core.chat.queue.entry.update` follow the daemon route while
 * `core.chat.message.send` and `core.chat.queue.entry.force` stay in process.
 */
export function wrapChatMessageAdapterWithDaemonQueueRoute(
  adapter: {
    readonly instructions?: Partial<
      CanopyInstructionHandlerMap<CanopyHandlerContext>
    >;
  },
  guard: ChatScopeGuard,
  options: ChatQueueRouteOptions = {},
): {
  readonly instructions: Partial<
    CanopyInstructionHandlerMap<CanopyHandlerContext>
  >;
} {
  const cancel = adapter.instructions?.['core.chat.queue.entry.cancel'];
  const update = adapter.instructions?.['core.chat.queue.entry.update'];
  if (!cancel || !update) {
    return { instructions: { ...adapter.instructions } };
  }
  return {
    instructions: {
      ...adapter.instructions,
      ...routeChatQueueInstructions(
        {
          'core.chat.queue.entry.cancel': cancel,
          'core.chat.queue.entry.update': update,
        },
        guard,
        options,
      ),
    },
  };
}
