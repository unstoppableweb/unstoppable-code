import { randomUUID } from 'node:crypto';
import { checkWindowSend } from './window-send-admission';
import {
  runAgentHostWrite,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import {
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
  type CanopyInstructionHandlerMap,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CanopyRequestMetadata,
} from '@canopy/protocol/canopy-core';
import { noteDaemonRemoteHold, runRemoteQueueSend } from './remote-queue-actor';
import type { ChatScopeGuard } from './daemon-chat-route';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import {
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
  withDaemonQueueEntryIds,
} from './daemon-chat-session';
import {
  type ChatQueueInstructionName,
  assertMatchingIdempotencyKey,
  type ChatQueueUpdateParams,
  withCapturedEditAttachments,
  withCapturedEditBilling,
  withNamedWorkflowFiles,
  admitQueueWrite,
} from './queue-route-support';

export const DAEMON_CHAT_QUEUE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

export type ChatQueueInstructions = Pick<
  CanopyInstructionHandlerMap<CanopyHandlerContext>,
  ChatQueueInstructionName
>;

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

export function withReadableEditBilling(
  params: ChatQueueUpdateParams,
  daemon: {
    readonly manifest?: {
      readonly schemaRevisions?: ReadonlyMap<string, number>;
    };
  },
): ChatQueueUpdateParams {
  const { mutation } = params;
  if (
    mutation.kind !== 'edit' ||
    mutation.billing === undefined ||
    (daemon.manifest?.schemaRevisions?.get('core.chat.turn.launch') ?? 1) >=
      CORE_CHAT_TURN_LAUNCH_BILLING_REVISION
  )
    return params;
  const { billing: _billing, ...unstated } = mutation;
  void _billing;
  return { ...params, mutation: unstated };
}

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
    checkWindowSend(params.commandId, true);
    attempt.markReached();
    attempt.markDispatched();
    return client.instruction(
      'core.chat.queue.entry.update',
      withReadableEditBilling(params, client),
      { signal, metadata },
    );
  },
};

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

export function resolveChatQueueRoute(
  options: ChatQueueRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_QUEUE_PLATFORMS, options);
}

export function routeChatQueueInstructions(
  inProcess: ChatQueueInstructions,
  guard: ChatScopeGuard,
  options: ChatQueueRouteOptions = {},
): ChatQueueInstructions {
  const route = resolveChatQueueRoute(options);
  const daemon = options.daemon ?? electronDaemonChatQueueWrites;
  return {
    'core.chat.queue.entry.cancel': async (params, context) => {
      if (route() !== 'daemon') {
        return inProcess['core.chat.queue.entry.cancel'](params, context);
      }
      assertMatchingIdempotencyKey(
        params.commandId,
        params._meta.idempotencyKey,
        context.metadata.idempotencyKey,
      );
      const remote = await admitQueueWrite(
        'core.chat.queue.entry.cancel',
        params,
        context.caller,
      );
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      const sent = {
        ...params,
        ...(remote && { remoteActor: remote.remoteActor }),
      };
      const write = (): Promise<
        CanopyInstructionResult<'core.chat.queue.entry.cancel'>
      > =>
        writeOnDaemon(
          guard,
          params.scope,
          'core.chat.queue.entry.cancel',
          (attempt) =>
            daemon.cancel(
              daemonScoped(withDaemonQueueEntryIds(sent)),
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
      return remote ? runRemoteQueueSend(params, remote, write) : write();
    },
    'core.chat.queue.entry.update': async (params, context) => {
      if (route() !== 'daemon') {
        return inProcess['core.chat.queue.entry.update'](params, context);
      }
      assertMatchingIdempotencyKey(
        params.commandId,
        params._meta.idempotencyKey,
        context.metadata.idempotencyKey,
      );
      const remote = await admitQueueWrite(
        'core.chat.queue.entry.update',
        params,
        context.caller,
      );
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      const send = (
        sent: ChatQueueUpdateParams,
        signal?: AbortSignal,
      ): Promise<CanopyInstructionResult<'core.chat.queue.entry.update'>> =>
        writeOnDaemon(
          guard,
          params.scope,
          'core.chat.queue.entry.update',
          async (attempt) => {
            const named = await withNamedWorkflowFiles(sent);
            checkWindowSend(sent.commandId);
            return daemon.update(
              daemonScoped(withDaemonQueueEntryIds(named)),
              attempt,
              signal,
              {
                idempotencyKey: sent.commandId,
                ...(signal && { deadlineAt, traceparent, tracestate }),
              },
            );
          },
        );
      const routed = withCapturedEditAttachments(
        withCapturedEditBilling(params),
        remote !== undefined,
      );
      if (!remote) return send(routed, context.signal);
      const { remoteActor } = remote;
      const { mutation } = params;
      return runRemoteQueueSend(params, remote, () => {
        const written = send({ ...routed, remoteActor }, context.signal);
        const { holdOwner } = remoteActor;
        if (mutation.kind === 'lock' && mutation.locked && holdOwner) {
          const commandId = `remote-holds-ended-${randomUUID()}`;
          noteDaemonRemoteHold(holdOwner, written, () =>
            send({
              scope: params.scope,
              commandId,
              chatId: params.chatId,
              entryId: params.entryId,
              mutation: { kind: 'lock', locked: false },
              remoteActor: { ...remoteActor, sessionEnded: true },
              _meta: { idempotencyKey: commandId },
            }),
          );
        }
        return written;
      });
    },
  };
}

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
