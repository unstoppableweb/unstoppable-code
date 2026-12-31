import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { parseExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  canopyInvalidArgumentError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  ChatModel,
  ChatQueueUpdatedEvent,
  ChatResumeStoppedTurnResult,
} from '@canopy/desktop-shared/types';
import { CREDIT_HELD_PRESS_REFUSALS } from '@canopy/desktop-shared/lib/ai-credits-funding';
import {
  CoreChatCommandReceiptSchema,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import type { ChatScopeGuard } from './routed-chat-read-types';
import {
  assertDaemonChatWriter,
  daemonOnly,
  daemonQueueSnapshotReader,
  resolveDaemonChatRoute,
  typedChatDaemonError,
  withDaemonQueueEntryIds,
} from './daemon-chat-session';
import {
  assertDaemonRoutableCaller,
  type LiveTurnInstructionName,
  assertNamesNoActor,
  assertNamesNoAgent,
  runNowFacts,
} from './daemon-chat-live-turns-support';
import { daemonChatQueueSnapshotScope } from './daemon-chat-cowork-scope';
import { assertAgentsStopped } from './main-hosted-stopping-agents';
import { capturedChatCommandPairing } from './core-chat-command-adapter';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { remoteQueueSendOf, runRemoteQueueSend } from './remote-queue-actor';
import { assertChatPairingAuthorized } from '../services/chat-dispatch-authorization';
import type { ChatQuestionRespondOutcome } from '../chat-questions/respond';
import { mainHeldChatQuestion } from './main-held-questions';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import {
  type Handlers,
  type Queries,
  type Session,
  type ChatLiveTurnRouteOptions,
  type DaemonChatQueueRead,
  type DaemonChatRunningWork,
  type LiveTurnParams,
  readsResumeBilling,
  type ResumedChatTurn,
  assertDispatchedQuestion,
  daemonRunningWork,
  daemonSession,
  daemonWrite,
  questionScope,
} from './live-turns-route-session';
export type { ChatLiveTurnRouteOptions } from './live-turns-route-session';
import {
  sendDaemonWindowAnswer,
  type DaemonWindowAnswerRequest,
} from './daemon-chat-window-answer-route';
import {
  sendDaemonAgentAnswer,
  type DaemonAgentAnswerRequest,
} from './daemon-chat-portal-answer-route';
export {
  AGENT_ANSWER_SENDER_REFUSAL,
  AGENT_ANSWER_UNSERVED_REFUSAL,
  AGENT_ANSWER_PARTS_REFUSAL,
  type DaemonAgentAnswerRequest,
} from './daemon-chat-portal-answer-route';

export const DAEMON_CHAT_LIVE_TURN_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = Object.freeze({ darwin: true, linux: true, win32: true });

export const daemonRouted = (options: ChatLiveTurnRouteOptions): boolean =>
  resolveDaemonChatRoute(DAEMON_CHAT_LIVE_TURN_PLATFORMS, options)() ===
  'daemon';

export const daemonHostsChatTurns = (): boolean => daemonRouted({});

export type CreditRefusalCheck = (
  press: {
    readonly model: ChatModel;
    readonly auto: boolean;
    readonly credits: 'chosen' | 'running' | undefined;
  },
  chat: { projectId: string; worktreeId: string; chatId: string },
) => Promise<keyof typeof CREDIT_HELD_PRESS_REFUSALS | undefined>;

const REQUEUES: ReadonlySet<string> = new Set([
  'resend',
  'resend-original',
  'queue',
  'save',
]);

const noAgentStopping = (
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  chatId: string,
): Promise<void> => {
  const { workspaceId: projectId, worktreeId } =
    canonicalDaemonRoutedChatScope(scope);
  return assertAgentsStopped({ projectId, worktreeId, chatId });
};

export function routeChatLiveTurnInstructions(
  inProcess: Partial<Pick<Handlers, LiveTurnInstructionName>>,
  guard: ChatScopeGuard,
  creditRefusalOf: CreditRefusalCheck,
  options: ChatLiveTurnRouteOptions = {},
): Partial<Pick<Handlers, LiveTurnInstructionName>> {
  const routed: Partial<Pick<Handlers, LiveTurnInstructionName>> = {};
  function installLiveTurnInstruction(name: LiveTurnInstructionName): void {
    const handler = inProcess[name] as
      | ((params: unknown, context: CanopyHandlerContext) => Promise<unknown>)
      | undefined;
    if (!handler) return;
    routed[name] = (async (
      params: LiveTurnParams,
      context: CanopyHandlerContext,
    ) => {
      assertNamesNoAgent(name, params);
      if (!daemonRouted(options)) return handler(params, context);
      const paired =
        name === 'core.chat.inputDelivery.action' &&
        params.action === 'dismiss' &&
        remoteBridgeOfCaller(context.caller)?.bridgeId != null
          ? capturedChatCommandPairing(params)
          : undefined;
      assertNamesNoActor(name, params);
      const force =
        name === 'core.chat.queue.entry.force'
          ? (params as CanopyInstructionParams<'core.chat.queue.entry.force'>)
          : undefined;
      const { action, chatId } = params;
      if (
        params.scope &&
        chatId !== undefined &&
        (force || (action !== undefined && REQUEUES.has(action)))
      )
        await noAgentStopping(params.scope, chatId);
      const remote = force && (await remoteQueueSendOf(force, context.caller));
      if (paired) assertChatPairingAuthorized(paired);
      else if (!remote) {
        assertDaemonChatWriter(context.caller, name);
        assertDaemonRoutableCaller(name);
      }
      assertDispatchedQuestion(name, params);
      if (name === 'core.chat.question.respond') {
        const asked = params as Parameters<
          Handlers['core.chat.question.respond']
        >[0];
        const held = mainHeldChatQuestion(asked.questionId, asked.chatId);
        if (held) {
          const { respondToHeldQuestion } =
            await import('../chat-questions/held-answer');
          return respondToHeldQuestion(held, asked, context, options);
        }
      }
      const { scope, commandId } = params;
      if (
        commandId !== undefined &&
        context.metadata.idempotencyKey !== commandId
      )
        throw canopyInvalidArgumentError(
          'Chat command id must match the idempotency key.',
        );
      const { deadlineAt, traceparent, tracestate } = context.metadata;
      const daemonParams = scope
        ? {
            ...params,
            scope: canonicalDaemonRoutedChatScope(scope),
            ...(force && runNowFacts(force, remote)),
          }
        : params;
      const write = (): Promise<unknown> =>
        daemonWrite(name, options, (client) => {
          assertChatPairingAuthorized(paired);
          if (scope && name === 'core.chat.question.respond')
            questionScope(client, scope);
          return client.instruction(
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
          );
        });
      const run = async (): Promise<unknown> => {
        const reason =
          force && (await creditHeldRefusal(force, creditRefusalOf, options));
        if (reason)
          return {
            commandId: force.commandId,
            revision: 0,
            outcome: 'rejected',
            reason,
          };
        return scope
          ? guard(
              { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
              write,
            )
          : write();
      };
      return remote && force
        ? runRemoteQueueSend(force, remote, async () =>
            CoreChatCommandReceiptSchema.parse(await run()),
          )
        : run();
    }) as never;
  }
  installLiveTurnInstruction('core.chat.queue.entry.force');
  installLiveTurnInstruction('core.chat.inputDelivery.action');
  installLiveTurnInstruction('core.chat.question.respond');
  return routed;
}

const BILLING_CHOICE: ReadonlySet<string> = new Set([
  'aiCreditsRouting',
  'subscriptionBillingOverride',
]);

async function creditHeldRefusal(
  {
    scope,
    chatId,
    entryId,
  }: CanopyInstructionParams<'core.chat.queue.entry.force'>,
  creditRefusalOf: CreditRefusalCheck,
  options: ChatLiveTurnRouteOptions,
): Promise<string | undefined> {
  try {
    const client = await daemonSession(options, true);
    const { snapshots } = await queryDaemonChatQueueSnapshot(client, { scope });
    const queued = snapshots.find((snapshot) => snapshot.chatId === chatId);
    const row = queued?.queue.find(
      ({ id }) => id === withDaemonQueueEntryIds({ entryId }).entryId,
    );
    if (row?.heldUntilRetry !== true) return undefined;
    const { workspaceId, worktreeId } = canonicalDaemonRoutedChatScope(scope);
    const { tabs } = await client.query('core.chat.snapshot.get', {
      scope: { workspaceId, worktreeId },
    });
    const tab = tabs.items.find((item) => item.chatId === chatId);
    const model = tab?.settings?.model ?? tab?.modelId;
    if (!model) return undefined;
    const [{ readHostedTurnSettings }, { creditsPayNextTurn }] =
      await Promise.all([
        import('./daemon-chat-hosted-turn-settings'),
        import('../lib/turn-session-reuse'),
      ]);
    const chat = { projectId: workspaceId, worktreeId, chatId };
    const billing = await readHostedTurnSettings(chat, {
      askOnce: true,
      includeBillingChoice: true,
      session: () => Promise.resolve(client),
      ...(options.route && { route: options.route }),
    });
    if (billing.status === 'missing') return undefined;
    if (
      billing.status === 'unread' ||
      billing.unreadable.some((field) => BILLING_CHOICE.has(field))
    )
      return CREDIT_HELD_PRESS_REFUSALS.unknown;
    const next = {
      model,
      auto: tab?.settings?.modelSelectionMode === 'auto',
    };
    const refusal = await creditRefusalOf(
      {
        ...next,
        credits: await creditsPayNextTurn(chat, next, billing.stored),
      },
      chat,
    );
    return refusal && CREDIT_HELD_PRESS_REFUSALS[refusal];
  } catch {
    return undefined;
  }
}

export async function queryDaemonChatQueueSnapshot(
  client: Session,
  params: Parameters<Queries['core.chat.queue.snapshot.get']>[0],
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<Queries['core.chat.queue.snapshot.get']>>> {
  const { sent, answer } = daemonChatQueueSnapshotScope(params);
  const read = async (): Promise<
    Awaited<ReturnType<Queries['core.chat.queue.snapshot.get']>>
  > =>
    answer(
      await (signal
        ? client.query('core.chat.queue.snapshot.get', sent, { signal })
        : client.query('core.chat.queue.snapshot.get', sent)),
    );
  const { workspaceId: projectId, worktreeId } = sent.scope;
  if (projectId !== PIPELINE_EDITOR_PROJECT_ID) return read();
  const { runWithWorkflowScopeAccess } =
    await import('../pipeline-editor/workflow-scope-access');
  return runWithWorkflowScopeAccess({ projectId, worktreeId }, read);
}

export async function readDaemonChatQueue(
  scope: { projectId: string; worktreeId: string },
  options: ChatLiveTurnRouteOptions = {},
): Promise<DaemonChatQueueRead | null> {
  if (!daemonRouted(options)) return null;
  try {
    const client = await daemonSession(options, true);
    const { snapshots, unreadChatIds = [] } =
      await queryDaemonChatQueueSnapshot(client, {
        scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      });
    return {
      snapshots: snapshots as unknown as ChatQueueUpdatedEvent[],
      unreadChatIds,
    };
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export async function readDaemonChatQueueSnapshot(
  scope: { projectId: string; worktreeId: string },
  options: ChatLiveTurnRouteOptions = {},
): Promise<ChatQueueUpdatedEvent[] | null> {
  return (await readDaemonChatQueue(scope, options))?.snapshots ?? null;
}

export async function readDaemonChatRunningWork(
  scope: { projectId: string; worktreeId: string },
  options: ChatLiveTurnRouteOptions = {},
): Promise<DaemonChatRunningWork | null> {
  if (!daemonRouted(options)) return null;
  try {
    const client = await daemonSession(options, true);
    const result = await queryDaemonChatQueueSnapshot(client, {
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      runningTurnsOnly: true,
      backgroundWork: true,
    });
    return daemonRunningWork(result);
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export async function resumeDaemonStoppedChatTurn(
  request: ResumedChatTurn,
  options: ChatLiveTurnRouteOptions = {},
): Promise<ChatResumeStoppedTurnResult | null> {
  if (!daemonRouted(options)) return null;
  await assertAgentsStopped(request);
  return daemonWrite('core.chat.turn.resume', options, (client) =>
    client.instruction('core.chat.turn.resume', {
      scope: { workspaceId: request.projectId, worktreeId: request.worktreeId },
      chatId: request.chatId,
      userMessageId: request.userMessageId,
      ...(request.billing &&
        readsResumeBilling(client) && { billing: request.billing }),
    }),
  );
}

export async function respondDaemonChatQuestion(
  request: DaemonWindowAnswerRequest,
  options: ChatLiveTurnRouteOptions = {},
): Promise<true | null> {
  if (!request.remote && mainHeldChatQuestion(request.requestId)) return null;
  return daemonRouted(options)
    ? sendDaemonWindowAnswer(request, options)
    : null;
}

export function wrapAdapterWithDaemonLiveTurnRoute<
  Adapter extends { readonly instructions?: Partial<Handlers> },
>(
  adapter: Adapter,
  guard: ChatScopeGuard,
  creditRefusalOf: CreditRefusalCheck,
  options: ChatLiveTurnRouteOptions = {},
): Adapter {
  const instructions = adapter.instructions;
  if (!instructions) return adapter;
  return {
    ...adapter,
    instructions: {
      ...instructions,
      ...routeChatLiveTurnInstructions(
        instructions,
        guard,
        creditRefusalOf,
        options,
      ),
    },
  };
}

export async function respondDaemonChatQuestionAsAgent(
  request: DaemonAgentAnswerRequest,
  options: ChatLiveTurnRouteOptions = {},
): Promise<ChatQuestionRespondOutcome | null> {
  if (!daemonRouted(options)) return null;
  const held = mainHeldChatQuestion(request.questionId);
  if (
    held &&
    held.question.questionOwner === undefined &&
    parseExternalAgentSender(request.agentSent) &&
    request.canCommit?.() === true
  )
    return null;
  return sendDaemonAgentAnswer(request, options);
}

export function routeChatQueueSnapshotQuery(
  options: ChatLiveTurnRouteOptions = {},
): Queries['core.chat.queue.snapshot.get'] {
  const op = 'core.chat.queue.snapshot.get';
  return async (params, context) => {
    if (!daemonRouted(options)) throw daemonOnly(op);
    if (params.scope.workspaceId === PIPELINE_EDITOR_PROJECT_ID)
      assertDaemonChatWriter(context.caller, op);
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

export function routeChatTurnResumeInstruction(
  options: ChatLiveTurnRouteOptions = {},
): Handlers['core.chat.turn.resume'] {
  return async (params, context) => {
    if (!daemonRouted(options)) throw daemonOnly('core.chat.turn.resume');
    assertDaemonChatWriter(context.caller, 'core.chat.turn.resume');
    await noAgentStopping(params.scope, params.chatId);
    return daemonWrite('core.chat.turn.resume', options, (client) =>
      client.instruction('core.chat.turn.resume', params, {
        signal: context.signal,
      }),
    );
  };
}
