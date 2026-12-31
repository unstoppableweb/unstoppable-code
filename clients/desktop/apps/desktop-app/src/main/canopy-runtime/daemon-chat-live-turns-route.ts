import { runAgentHostWrite } from '@canopy/core-client';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  ChatQueueUpdatedEvent,
  ChatResumeStoppedTurnRequest,
  ChatResumeStoppedTurnResult,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';
import type {
  CanopyInstructionHandlerMap,
  CanopyQueryHandlerMap,
  CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import type { ChatScopeGuard } from './daemon-chat-route';
import {
  assertDaemonChatWriter,
  daemonChatRouteSession,
  daemonOnly,
  daemonQueueSnapshotReader,
  isChatScopeRefusal,
  resolveDaemonChatRoute,
  typedChatDaemonError,
  withDaemonQueueEntryIds,
  type DaemonChatSessionOpener,
} from './daemon-chat-session';
import {
  assertDaemonRoutableCaller,
  daemonQuestionRespondParams,
  remoteUnbound,
  type LiveTurnInstructionName,
} from './daemon-chat-live-turns-support';
import { daemonChatQueueSnapshotScope } from './daemon-chat-cowork-scope';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';

/**
 * CAN-9199 B2-A: desktop routes for the daemon chat host's live-turn
 * operations. Under `in_process` (the compiled production rows today) every
 * handler and channel answers in process as before. Under `daemon`, each
 * goes to `core-daemon` over Electron main's proven-peer session with no
 * in-process fallback: an unreachable daemon throws typed, a lost reply
 * after dispatch throws `CanopyOutcomeUnknownError`, and a daemon refusal
 * (`execution_uncomposed` until CAN-9909 8-C composes live turns) stays typed.
 *
 * - `core.chat.queue.entry.force`, `core.chat.inputDelivery.action`: a
 *   remote controller's facts (its pairing check, one-window rule, input
 *   attribution, edit holds) and a held row's release (CAN-7947, only this
 *   computer's Run now) are refused typed, since no trusted daemon binding
 *   carries them yet; this computer's own window carries none.
 * - `core.chat.question.respond`: forwarded as asked; the daemon finds the
 *   question and applies D7 and the secret-request refusal itself.
 * - `chat:queue-get-snapshot`, `chat:resume-stopped-turn`, `mcp:answer-user`
 *   and `mcp:dismiss-user` answer from the daemon inside their existing IPC
 *   handlers (Ruling 16:28 R1: no remote-control change,
 *   `REMOTE_PROTOCOL_VERSION` stays 32).
 */

export const DAEMON_CHAT_LIVE_TURN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({
  darwin: true,
  linux: true,
  win32: true,
});

type Handlers = CanopyInstructionHandlerMap<CanopyHandlerContext> &
  CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS &
      typeof CORE_CHAT_INPUT_DELIVERY_INSTRUCTION_DEFINITIONS
  >;
type Queries = CanopyQueryHandlerMap<CanopyHandlerContext>;
type Session = Pick<ElectronDaemonClient, 'instruction' | 'query'>;

export interface ChatLiveTurnRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** The daemon session; tests inject one. */
  readonly session?: () => Promise<Session>;
  readonly openSession?: DaemonChatSessionOpener;
}

const daemonSession = (
  options: ChatLiveTurnRouteOptions,
  read = false,
): Promise<Session> =>
  daemonChatRouteSession(options, 'electron-main:chat-live-turns', read);

/** Where live-turn operations run: the injected route, else the compiled one. */
const daemonRouted = (options: ChatLiveTurnRouteOptions): boolean =>
  resolveDaemonChatRoute(DAEMON_CHAT_LIVE_TURN_PLATFORMS, options)() ===
  'daemon';

/** A write on the daemon session; a daemon refusal stays typed. */
function daemonWrite<T>(
  operation: string,
  options: ChatLiveTurnRouteOptions,
  send: (client: Session) => Promise<T>,
): Promise<T> {
  return runAgentHostWrite({
    operation,
    daemon: async (attempt) => {
      const client = await daemonSession(options);
      attempt.markReached();
      attempt.markDispatched();
      return send(client);
    },
  }).catch((error: unknown) => {
    throw typedChatDaemonError(error);
  });
}

/**
 * Wraps the in-process force, input delivery and question handlers with the
 * daemon route; no fallback under `daemon`.
 */
export function routeChatLiveTurnInstructions(
  inProcess: Partial<Pick<Handlers, LiveTurnInstructionName>>,
  guard: ChatScopeGuard,
  options: ChatLiveTurnRouteOptions = {},
): Partial<Pick<Handlers, LiveTurnInstructionName>> {
  const routed: Partial<Pick<Handlers, LiveTurnInstructionName>> = {};
  // Callers name each operation they can by its literal, so the census
  // proves the send (CAN-7837).
  function installLiveTurnInstruction(name: LiveTurnInstructionName): void {
    const handler = inProcess[name] as
      | ((params: unknown, context: CanopyHandlerContext) => Promise<unknown>)
      | undefined;
    if (!handler) return;
    routed[name] = (async (
      params: {
        scope?: { workspaceId: string; worktreeId: string };
        commandId?: string;
      },
      context: CanopyHandlerContext,
    ) => {
      if (!daemonRouted(options)) return handler(params, context);
      // CAN-9199 CQ-2a: this computer's callers only, and no remote facts.
      assertDaemonChatWriter(context.caller, name);
      assertDaemonRoutableCaller(name);
      // A question answer names no scope or command id; the daemon finds it.
      const { scope, commandId } =
        name === 'core.chat.question.respond' ? {} : params;
      if (
        commandId !== undefined &&
        context.metadata.idempotencyKey !== commandId
      )
        throw canopyInvalidArgumentError(
          'Chat command id must match the idempotency key.',
        );
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      // A legacy standalone-chat scope is sent as its cowork workspace's
      // `home` scope (CAN-9909 8a-H SC-2); the guard keeps the caller's own.
      const daemonParams = scope
        ? { ...params, scope: canonicalDaemonRoutedChatScope(scope) }
        : params;
      const write = (): Promise<unknown> =>
        daemonWrite(name, options, (client) =>
          client.instruction(
            name,
            withDaemonQueueEntryIds(daemonParams) as never,
            {
              signal: context.signal,
              metadata: {
                ...(commandId !== undefined && { idempotencyKey: commandId }),
                deadlineAt,
                traceparent,
                tracestate,
              },
            },
          ),
        );
      return scope
        ? guard(
            { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
            write,
          )
        : write();
    }) as never;
  }
  installLiveTurnInstruction('core.chat.queue.entry.force');
  for (const name of [
    'core.chat.inputDelivery.action',
    'core.chat.question.respond',
  ] as const)
    installLiveTurnInstruction(name);
  return routed;
}

/** A queue snapshot read on the daemon, in its cowork scope. */
async function queryDaemonChatQueueSnapshot(
  client: Session,
  params: Parameters<Queries['core.chat.queue.snapshot.get']>[0],
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<Queries['core.chat.queue.snapshot.get']>>> {
  const { sent, answer } = daemonChatQueueSnapshotScope(params);
  return answer(
    await (signal
      ? client.query('core.chat.queue.snapshot.get', sent, { signal })
      : client.query('core.chat.queue.snapshot.get', sent)),
  );
}

/**
 * `chat:queue-get-snapshot` under the `daemon` route; `null` under
 * `in_process`, where the channel reads its own queue.
 */
export async function readDaemonChatQueueSnapshot(
  scope: { projectId: string; worktreeId: string },
  options: ChatLiveTurnRouteOptions = {},
): Promise<ChatQueueUpdatedEvent[] | null> {
  if (!daemonRouted(options)) return null;
  try {
    const client = await daemonSession(options, true);
    const { snapshots } = await queryDaemonChatQueueSnapshot(client, {
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
    });
    return snapshots as unknown as ChatQueueUpdatedEvent[];
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

/**
 * `chat:resume-stopped-turn` under the `daemon` route; `null` under
 * `in_process`, where the channel resumes its own offer.
 */
export function resumeDaemonStoppedChatTurn(
  request: Pick<
    ChatResumeStoppedTurnRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
  options: ChatLiveTurnRouteOptions = {},
): Promise<ChatResumeStoppedTurnResult | null> {
  if (!daemonRouted(options)) return Promise.resolve(null);
  return daemonWrite('core.chat.turn.resume', options, (client) =>
    client.instruction('core.chat.turn.resume', {
      scope: { workspaceId: request.projectId, worktreeId: request.worktreeId },
      chatId: request.chatId,
      userMessageId: request.userMessageId,
    }),
  );
}

/**
 * `mcp:answer-user` (with `answers`) / `mcp:dismiss-user` on the `daemon`
 * route; `null` in process (Ruling 17:58 Q1). The question's chat is read
 * from the daemon snapshot of each scope the window declared, uncached. A
 * refused scope is skipped; an unknown id, or a remote controller's answer
 * (unbound pairing facts), is refused typed, with no fallback. The daemon
 * applies D7 and the secret-request refusal (CAN-9055).
 */
export async function respondDaemonChatQuestion(
  request: {
    readonly requestId: string;
    /** Absent: a dismissal. */
    readonly answers?: readonly McpQuestionAnswer[];
    readonly chats: readonly { projectId: string; worktreeId: string }[];
    readonly remote?: boolean;
  },
  options: ChatLiveTurnRouteOptions = {},
): Promise<true | null> {
  if (!daemonRouted(options)) return null;
  const operation = 'core.chat.question.respond';
  if (request.remote) throw remoteUnbound(operation, ['remoteController']);
  const { requestId: questionId, answers } = request;
  const scopes = new Map(
    request.chats.map(({ projectId, worktreeId }) => [
      `${projectId}\n${worktreeId}`,
      { workspaceId: projectId, worktreeId },
    ]),
  );
  // The first refused scope answers only if no scope holds the question.
  let refused: CanopyOperationError | undefined;
  for (const scope of scopes.values()) {
    let found: { chatId: string; questions: unknown[] } | undefined;
    try {
      const client = await daemonSession(options, true);
      const { pendingQuestions } = await client.query(
        'core.chat.snapshot.get',
        { scope },
      );
      found = pendingQuestions?.find(
        (pending) => pending.requestId === questionId,
      );
    } catch (error) {
      const typed = typedChatDaemonError(error);
      if (!isChatScopeRefusal(typed)) throw typed;
      refused ??= typed;
      continue;
    }
    if (!found) continue;
    const { chatId, questions } = found;
    const params = daemonQuestionRespondParams(
      chatId,
      questionId,
      questions,
      answers,
    );
    await daemonWrite(operation, options, (client) =>
      client.instruction(operation, params),
    );
    return true;
  }
  if (refused !== undefined) throw refused;
  throw new CanopyOperationError({
    kind: 'not_found',
    code: 'core.chat.question.notFound',
    message: 'The question was not found.',
    retry: { kind: 'never' },
  });
}

/** An adapter whose force, input delivery and question handlers follow the daemon route. */
export function wrapAdapterWithDaemonLiveTurnRoute<
  Adapter extends { readonly instructions?: Partial<Handlers> },
>(
  adapter: Adapter,
  guard: ChatScopeGuard,
  options: ChatLiveTurnRouteOptions = {},
): Adapter {
  const instructions = adapter.instructions;
  if (!instructions) return adapter;
  return {
    ...adapter,
    instructions: {
      ...instructions,
      ...routeChatLiveTurnInstructions(instructions, guard, options),
    },
  };
}

/**
 * The desktop owner of `core.chat.queue.snapshot.get`, daemon route only: in
 * process the channel reads its own queue, so the operation is not served.
 */
export function routeChatQueueSnapshotQuery(
  options: ChatLiveTurnRouteOptions = {},
): Queries['core.chat.queue.snapshot.get'] {
  const op = 'core.chat.queue.snapshot.get';
  return async (params, context) => {
    if (!daemonRouted(options)) throw daemonOnly(op);
    const reader = daemonQueueSnapshotReader(context.caller, op);
    try {
      const client = await daemonSession(options, true);
      const result = await queryDaemonChatQueueSnapshot(
        client,
        reader.params(params),
        context.signal,
      );
      return reader.answer(result);
    } catch (error) {
      throw typedChatDaemonError(error);
    }
  };
}

/** The desktop owner of `core.chat.turn.resume`, as the snapshot query. */
export function routeChatTurnResumeInstruction(
  options: ChatLiveTurnRouteOptions = {},
): Handlers['core.chat.turn.resume'] {
  return async (params, context) => {
    if (!daemonRouted(options)) throw daemonOnly('core.chat.turn.resume');
    assertDaemonChatWriter(context.caller, 'core.chat.turn.resume');
    return daemonWrite('core.chat.turn.resume', options, (client) =>
      client.instruction('core.chat.turn.resume', params, {
        signal: context.signal,
      }),
    );
  };
}
