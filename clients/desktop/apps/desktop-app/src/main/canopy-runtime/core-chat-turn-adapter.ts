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
import { chatDisplayLabel } from '@canopy/protocol';
import type {
  ArchivedChatSummary,
  ChatCancelRequest,
  ChatCancelResult,
  ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  canopyInternalError,
} from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyHandlerContext,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { getChatTurnOwnership } from '../services/chat-turn-ownership';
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

/** Desktop effects behind `core.chat.turn.cancel`. */
export interface CoreChatTurnCancelHost {
  /**
   * Scopes that may hold `chatId`: those with turn state in this process and
   * those the chat-search index lists. `getState` confirms each.
   */
  scopesForChat(chatId: string): Promise<readonly ChatCancelRequest[]>;
  getState(scope: ChatCancelRequest): Promise<ChatStateSnapshot>;
  /** The user's Stop, only while `userMessageId` is the active turn; else null. */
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

/** A chat's summary as core.chat.turn.cancel and core.chat.question.respond return it; null when the chat is not open. */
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
    // The state after this Stop: idle once settled, as for a turn
    // already over; another turn may have started since.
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

/**
 * Exact-turn Stop (CAN-5485). A desktop turn is named by its user message id,
 * the id `core.chat.message.send` takes and the transcript's turn view returns.
 */
export function createCoreChatTurnAdapter(
  host: CoreChatTurnCancelHost,
): Pick<CanopyInstructionHandlerMap, 'core.chat.turn.cancel'> {
  return {
    'core.chat.turn.cancel': async (params): Promise<TurnCancelResult> => {
      // Desktop's Stop is always the user's, as the web core's is.
      if (params.reason !== 'user')
        throw unserved('reason', `cancel_${params.reason}_unsupported`);
      // The computer has the first message itself: no server holds it back.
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
          // An indexed scope can be gone; another candidate may still hold it.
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
        // An archived chat runs no turn: nothing to stop, as for a turn over.
        if (archived) return archivedResult(archived.state, archived.chat);
        if (readError !== undefined)
          throw canopyInternalError('Chat state read failed.', readError);
        throw notFound();
      }
      const stopped = await host.stop(scope, params.turnId);
      // Read after the attempt either way, so the reply is never stale.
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

/*
 * CAN-9199 S32a: where `core.chat.turn.cancel` runs. Under `in_process`, which
 * production compiles to, the in-process Stop answers as before. Under
 * `daemon` only the cases the daemon serves go there:
 *
 * - Only this computer's own callers go to the daemon: main's own windows
 *   by window IPC or renderer relay (daemon-routable-caller.ts), outside any
 *   legacy chat command. A Remote Control bridge
 *   (`remote-device:` principal), Portal or any other caller keeps the
 *   in-process Stop, whose pairing and one-window checks the daemon's
 *   proven-peer session cannot carry (as S29a's queue route).
 * - A Stop of a turn Electron main runs right now (its synchronous Stop
 *   capture names this exact turn) stays in process: the daemon stops only
 *   the turns it runs itself.
 * - Otherwise the Stop goes to the daemon, which answers an idle or archived
 *   chat (nothing to stop) itself, and since CAN-10760 R8 stops a turn it
 *   runs itself (a live run it began, or its launch attempt of the turn's
 *   message). When main captured the turn meanwhile, the in-process Stop
 *   runs after the daemon's answer, so it is never skipped.
 * - The daemon refuses `capability_unavailable` with `details.reason:
 *   'action_unserved'` for a scope it does not serve, a read-only scope or
 *   state it has not loaded, and the in-process Stop answers, so no Stop that
 *   works today starts refusing. For `requires: 'provider_stop'` (the turn
 *   runs and the daemon did not stop it: a begin still admitting, an
 *   unserved scope, a run begun during its lookup) the in-process Stop
 *   answers only when main runs the turn; else the Stop refuses typed rather
 *   than answering as if it stopped.
 * - Routed as a read: an unreachable daemon or any other refusal throws
 *   typed, with no in-process retry. The daemon's own Stop writes only
 *   through its chat storage authority.
 */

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

/** The daemon's side of a routed turn cancel; tests inject one. */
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
  /** Whether Electron main runs `turnId` of `chatId` now; tests inject one. */
  readonly runsInProcess?: (chatId: string, turnId: string) => Promise<boolean>;
}

/** Electron main's turn cancel on its proven-peer daemon session. */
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

/**
 * Whether Electron main runs the named turn now: the same synchronous Stop
 * capture `stopChatForUser` checks, over each live session and preparing
 * send of the chat and each scope with turn state here.
 */
export async function electronMainRunsChatTurn(
  chatId: string,
  turnId: string,
): Promise<boolean> {
  // Lazy: the Stop modules load with the chat IPC graph, on the first Stop.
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

/** The daemon's refusal that hands a turn cancel back to the in-process Stop. */
export function isTurnCancelHandback(payload: CanopyErrorPayload): boolean {
  const details: unknown = payload.details;
  return (
    payload.kind === 'capability_unavailable' &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') === 'action_unserved'
  );
}

/** Whether a hand-back says the named turn runs (the daemon cannot stop it). */
function isProviderStopHandback(payload: CanopyErrorPayload): boolean {
  const details: unknown = payload.details;
  return (
    isTurnCancelHandback(payload) &&
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'requires') === 'provider_stop'
  );
}

/** A Stop of a turn the core daemon runs and refused to stop itself. */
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

/**
 * This computer's own caller: one of main's own windows, by window IPC or by
 * its renderer relay surface, with the client id its own issuer mints (the
 * shared CAN-8983 guard), outside any legacy chat command (whose
 * remote-controller or Portal facts the daemon session cannot carry). A
 * Remote Control bridge, Portal, another renderer surface or a mismatched
 * client instance does not qualify.
 */
export function isDaemonRoutableTurnCancelCaller(
  caller: CanopyCallerDescriptor,
): boolean {
  if (!isDaemonRoutableCaller(caller)) return false;
  return currentLegacyChatMessageCommand() === undefined;
}

/** Where turn cancels run: the injected route, else the compiled one. */
export function resolveChatTurnCancelRoute(
  options: ChatTurnCancelRouteOptions = {},
): () => AgentHostRoute {
  return resolveDaemonChatRoute(DAEMON_CHAT_TURN_CANCEL_PLATFORMS, options);
}

/** Wraps the in-process turn cancel with the daemon route described above. */
export function routeChatTurnCancel(
  inProcess: TurnCancelHandler,
  options: ChatTurnCancelRouteOptions = {},
): TurnCancelHandler {
  const route = resolveChatTurnCancelRoute(options);
  const daemon = options.daemon ?? electronDaemonChatTurnCancel;
  const runsInProcess = options.runsInProcess ?? electronMainRunsChatTurn;
  return async (params, context) => {
    // CAN-9909 8-C D4-Stop: the attempt arm is the launching desktop's own
    // (stopAdmittedTurn); a window, relay, Remote Control or Portal caller of
    // this runtime never sends it, on either route.
    if (params.attempt !== undefined)
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only the launching desktop may stop a launch attempt.',
        details: { reason: 'peer_required' },
        retry: { kind: 'never' },
      });
    if (route() !== 'daemon') return inProcess(params, context);
    // CAN-9199 CQ-2a (Ruling 17:46 Q2): a remote device is refused typed,
    // never served by main's cancel, until a trusted binding carries it.
    if (remoteBridgeOfCaller(context.caller) !== null)
      assertDaemonChatWriter(context.caller, 'core.chat.turn.cancel');
    // Fields neither core serves refuse in process, exactly as today.
    if (
      params.reason !== 'user' ||
      params.firstMessage !== undefined ||
      params.turnId === undefined
    )
      return inProcess(params, context);
    // Remote Control, Portal and every other caller keep the in-process
    // Stop and the authorization it carries.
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
          // The turn runs: in process only if main runs it, never a silent
          // answer for a turn the daemon runs (CAN-9909 provider stop).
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
    // Main captured the turn while the daemon answered: Stop it here too.
    if (await runsInProcess(chatId, turnId)) return inProcess(params, context);
    return answer;
  };
}

/** The daemon's side of an attempt-bound Stop; tests inject one. */
export type DaemonChatTurnStop = (
  params: TurnCancelParams,
  attempt: AgentHostWriteAttempt,
) => Promise<TurnCancelResult>;

/** Electron main's attempt-bound Stop on its turn cancel peer session. */
export const electronDaemonChatTurnStop: DaemonChatTurnStop = async (
  params,
  attempt,
) => {
  const client = await openDaemonChatSession('electron-main:chat-turn-cancel', [
    'core.chat.write',
  ]);
  attempt.markReached();
  attempt.markDispatched();
  return client.instruction('core.chat.turn.cancel', params);
};

/**
 * CAN-9909 8-C D4-Stop: Electron main's exact Stop of a launch attempt it
 * holds a binding for, under `daemon` only, with no in-process fallback. It
 * writes, so a lost reply throws `CanopyOutcomeUnknownError`; the caller
 * replays the SAME `stopRequestId`, which the daemon answers idempotently.
 */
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
