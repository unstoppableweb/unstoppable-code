import {
  CanopyClientError,
  runAgentHostRead,
  runAgentHostWrite,
  type AgentHostReadAttempt,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import type {
  CanopyCallerDescriptor,
  CanopyErrorPayload,
  CanopyInstructionHandler,
  CanopyInstructionHandlerMap,
  CanopyInstructionParams,
  CanopyInstructionResult,
  CanopyRequestMetadata,
  CoreChatTurnCancelAttempt,
} from '@canopy/protocol/canopy-core';
import { CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
import { chatDisplayLabel } from '@canopy/protocol';
import type {
  ArchivedChatSummary,
  ChatCancelRequest,
  ChatCancelResult,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInternalError,
} from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { getChatTurnOwnership } from '@canopy/core-runtime/node/chat/queue/chat-turn-ownership';
import { currentLegacyChatMessageCommand } from './core-chat-message-command-adapter';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { listState } from './core-chat-state-adapter';
import {
  assertDaemonChatWriter,
  openDaemonChatSession,
  resolveDaemonChatRoute,
  typedChatDaemonError,
} from './daemon-chat-session';

type TurnCancelResult = CanopyInstructionResult<'core.chat.turn.cancel'>;

export interface CoreChatTurnCancelHost {
  scopesForChat(chatId: string): Promise<readonly ChatCancelRequest[]>;
  getState(scope: ChatCancelRequest): Promise<ChatStateSnapshot>;
  stop(
    request: ChatCancelRequest,
    userMessageId: string,
  ): Promise<ChatCancelResult | null>;
}

const notFound = (): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'not_found',
    message: 'The chat was not found.',
    retry: { kind: 'never' },
  });

function archivedResult(
  state: ChatStateSnapshot,
  chat: ArchivedChatSummary,
): TurnCancelResult {
  return {
    chatId: chat.chatId,
    workspaceId: state.projectId,
    worktreeId: state.worktreeId,
    title: chatDisplayLabel({
      customTitle: chat.customTitle,
      fallback: chat.title,
    }),
    state: 'archived',
    revision: state.revision,
    ...(chat.providerType === undefined
      ? {}
      : { providerId: chat.providerType }),
    ...(chat.model === undefined ? {} : { modelId: chat.model }),
    createdAt: chat.createdAt,
    updatedAt: chat.archivedAt,
  };
}

export function chatSummaryOf(
  state: ChatStateSnapshot,
  chatId: string,
): TurnCancelResult | null {
  const tab = state.tabsFile.tabs.find((item) => item.id === chatId);
  if (!tab) return null;
  const runtime = state.runtimeByChatId[chatId];
  return {
    chatId: tab.id,
    workspaceId: state.projectId,
    worktreeId: state.worktreeId,
    title: chatDisplayLabel({
      customTitle: tab.customTitle,
      fallback: tab.title,
    }),
    state: listState(runtime?.status),
    revision: state.revision,
    ...(tab.providerType === undefined ? {} : { providerId: tab.providerType }),
    ...(tab.model === undefined ? {} : { modelId: tab.model }),
    createdAt: tab.createdAt,
    updatedAt:
      runtime?.lastActivityAt === undefined
        ? tab.createdAt
        : new Date(runtime.lastActivityAt).toISOString(),
  };
}

function unserved(field: string, reason: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Desktop chats do not serve these fields.',
    details: { unsupported: [field], reason },
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export function createCoreChatTurnAdapter(
  host: CoreChatTurnCancelHost,
): Pick<CanopyInstructionHandlerMap, 'core.chat.turn.cancel'> {
  return {
    'core.chat.turn.cancel': async (params): Promise<TurnCancelResult> => {
      if (params.reason !== 'user')
        throw unserved('reason', `cancel_${params.reason}_unsupported`);
      if (params.firstMessage !== undefined || params.turnId === undefined)
        throw unserved('firstMessage', 'first_message_unsupported');
      let scope: ChatCancelRequest | undefined;
      let state: ChatStateSnapshot | undefined;
      let archived:
        | { state: ChatStateSnapshot; chat: ArchivedChatSummary }
        | undefined;
      let readError: unknown;
      for (const candidate of await host.scopesForChat(params.chatId)) {
        let read: ChatStateSnapshot;
        try {
          read = await host.getState(candidate);
        } catch (error) {
          readError = error;
          continue;
        }
        if (read.tabsFile.tabs.some((tab) => tab.id === params.chatId)) {
          scope = candidate;
          state = read;
          if (
            read.runtimeByChatId[params.chatId]?.activeTurn?.userMessageId ===
            params.turnId
          )
            break;
        } else {
          const chat = read.archives.find(
            (item) => item.chatId === params.chatId,
          );
          if (chat) archived ??= { state: read, chat };
        }
      }
      if (!scope || !state) {
        if (archived) return archivedResult(archived.state, archived.chat);
        if (readError !== undefined)
          throw canopyInternalError('Chat state read failed.', readError);
        throw notFound();
      }
      const stopped = await host.stop(scope, params.turnId);
      state = await host.getState(scope);
      const summary = chatSummaryOf(state, params.chatId);
      if (!summary) throw notFound();
      return {
        ...summary,
        ...(stopped?.resumableTurn
          ? { resumableTurn: stopped.resumableTurn }
          : {}),
      };
    },
  };
}

export const DAEMON_CHAT_TURN_CANCEL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

type TurnCancelParams = CanopyInstructionParams<'core.chat.turn.cancel'>;
export type TurnCancelHandler = CanopyInstructionHandler<
  'core.chat.turn.cancel',
  CanopyHandlerContext
>;

export type DaemonChatTurnCancel = (
  params: TurnCancelParams,
  attempt: AgentHostReadAttempt,
  signal?: AbortSignal,
  metadata?: CanopyRequestMetadata,
) => Promise<TurnCancelResult>;

export interface ChatTurnCancelRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly daemon?: DaemonChatTurnCancel;
  readonly runsInProcess?: (chatId: string, turnId: string) => Promise<boolean>;
}

export const electronDaemonChatTurnCancel: DaemonChatTurnCancel = async (
  params,
  attempt,
  signal,
  metadata,
) => {
  const client = await openDaemonChatSession('electron-main:chat-turn-cancel', [
    'core.chat.write',
  ]);
  attempt.markReached();
  return client.instruction('core.chat.turn.cancel', params, {
    signal,
    metadata,
  });
};

export async function electronMainRunsChatTurn(
  chatId: string,
  turnId: string,
): Promise<boolean> {
  const [{ captureChatTurnStopsForChat }, { captureChatTurnStopWithTurn }] =
    await Promise.all([
      import('../lib/chat-turn-cancel'),
      import('../lib/chat-turn-stop'),
    ]);
  if (
    captureChatTurnStopsForChat(chatId).some(
      (context) => context.turn?.userMessageId === turnId,
    )
  )
    return true;
  return getChatTurnOwnership()
    .scopesForChat(chatId)
    .some(
      (scope) => captureChatTurnStopWithTurn(scope).userMessageId === turnId,
    );
}

export function isTurnCancelHandback(payload: CanopyErrorPayload): boolean {
  const details: unknown = payload.details;
  return (
    payload.kind === 'capability_unavailable' &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'action_unserved'
  );
}

function isProviderStopHandback(payload: CanopyErrorPayload): boolean {
  const details: unknown = payload.details;
  return (
    isTurnCancelHandback(payload) &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'requires') === 'provider_stop'
  );
}

export function daemonTurnStopUnavailable(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'capability_unavailable',
      message: 'This turn runs on the core daemon, which cannot stop it yet.',
      details: {
        reason: 'provider_stop_unavailable',
        requires: 'provider_stop',
      },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export function isDaemonRoutableTurnCancelCaller(
  caller: CanopyCallerDescriptor,
): boolean {
  if (!isDaemonRoutableCaller(caller)) return false;
  return currentLegacyChatMessageCommand() === undefined;
}

export function resolveChatTurnCancelRoute(
  options: ChatTurnCancelRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_TURN_CANCEL_PLATFORMS, options);
}

export function routeChatTurnCancel(
  inProcess: TurnCancelHandler,
  options: ChatTurnCancelRouteOptions = {},
): TurnCancelHandler {
  const route = resolveChatTurnCancelRoute(options);
  const daemon = options.daemon ?? electronDaemonChatTurnCancel;
  const runsInProcess = options.runsInProcess ?? electronMainRunsChatTurn;
  return async (params, context) => {
    if (params.attempt !== undefined)
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only the launching desktop may stop a launch attempt.',
        details: { reason: 'peer_required' },
        retry: { kind: 'never' },
      });
    if (route() !== 'daemon') return inProcess(params, context);
    if (remoteBridgeOfCaller(context.caller) !== null)
      assertDaemonChatWriter(context.caller, 'core.chat.turn.cancel');
    if (
      params.reason !== 'user' ||
      params.firstMessage !== undefined ||
      params.turnId === undefined
    )
      return inProcess(params, context);
    if (!isDaemonRoutableTurnCancelCaller(context.caller))
      return inProcess(params, context);
    const { chatId, turnId } = params;
    if (await runsInProcess(chatId, turnId)) return inProcess(params, context);
    const { deadlineAt, traceparent, tracestate } = context.metadata;
    let answer: TurnCancelResult;
    try {
      answer = await runAgentHostRead({
        operation: 'core.chat.turn.cancel',
        daemon: (attempt) =>
          daemon(params, attempt, context.signal, {
            deadlineAt,
            traceparent,
            tracestate,
          }),
      });
    } catch (error) {
      if (error instanceof CanopyClientError) {
        if (isProviderStopHandback(error.payload)) {
          if (await runsInProcess(chatId, turnId))
            return inProcess(params, context);
          throw daemonTurnStopUnavailable(error);
        }
        if (isTurnCancelHandback(error.payload))
          return inProcess(params, context);
        throw new CanopyOperationError(error.payload, error);
      }
      throw error;
    }
    if (await runsInProcess(chatId, turnId)) return inProcess(params, context);
    return answer;
  };
}

export type DaemonChatTurnStop = (
  params: TurnCancelParams,
  attempt: AgentHostWriteAttempt,
  signal?: AbortSignal,
) => Promise<TurnCancelResult>;

export function daemonTurnCancelParams<Params extends object>(
  client: {
    readonly manifest?: {
      readonly schemaRevisions?: ReadonlyMap<string, number>;
    };
  },
  params: Params,
): Params {
  const attempt: unknown = Reflect.get(params, 'attempt');
  if (
    typeof attempt !== 'object' ||
    attempt === null ||
    (client.manifest?.schemaRevisions?.get('core.chat.turn.cancel') ?? 1) >=
      CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION
  )
    return params;
  const known: Record<string, unknown> = { ...attempt };
  if (known.unlessQueued !== undefined || known.runningOnly !== undefined)
    throw canopyCapabilityUnavailableError(
      'The background service does not support this stop. Restart the app and try again.',
    );
  delete known.withdrawWaiting;
  delete known.launchRequestId;
  return { ...params, attempt: known };
}

export const electronDaemonChatTurnStop: DaemonChatTurnStop = async (
  params,
  attempt,
  signal,
) => {
  const client = await openDaemonChatSession('electron-main:chat-turn-cancel', [
    'core.chat.write',
  ]);
  const known = daemonTurnCancelParams(client, params);
  attempt.markReached();
  attempt.markDispatched();
  return signal
    ? client.instruction('core.chat.turn.cancel', known, { signal })
    : client.instruction('core.chat.turn.cancel', known);
};

export async function stopAdmittedTurn(
  input: {
    readonly chatId: string;
    readonly attempt: CoreChatTurnCancelAttempt;
  },
  options: Pick<ChatTurnCancelRouteOptions, 'route' | 'platform'> & {
    readonly stop?: DaemonChatTurnStop;
  } = {},
): Promise<TurnCancelResult> {
  if (resolveChatTurnCancelRoute(options)() !== 'daemon')
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'An attempt-bound Stop runs on the daemon route only.',
      details: { reason: 'daemon_route_required' },
      retry: { kind: 'never' },
    });
  const stop = options.stop ?? electronDaemonChatTurnStop;
  try {
    return await runAgentHostWrite({
      operation: 'core.chat.turn.cancel',
      daemon: (attempt) =>
        stop(
          { chatId: input.chatId, reason: 'user', attempt: input.attempt },
          attempt,
        ),
    });
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}
