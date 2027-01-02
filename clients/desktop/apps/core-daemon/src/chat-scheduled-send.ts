import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { VoiceHandoffSendState } from '@canopy/core-runtime/voice';
import {
  chatTurnLaunchRevisionOf,
  CoreChatMessageSendParamsSchema,
  CoreChatMessageSendResultSchema,
  CoreChatTurnLaunchIntentSchema,
  CoreChatTurnLaunchResultSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import {
  DAEMON_CHAT_AGENT_SEND_GRANT,
  type ChatTurnLaunchAttemptRecord,
  type PersistedChatTab,
} from './chat-host-ports';
import { SCHEDULE_ENDS } from './chat-scheduled-standing';
import {
  ChatTurnWaitsForMainError,
  type DaemonChatTurnLaunchReceipt,
} from './chat-turn-launch';

type SentOwner = ChatTurnLaunchAttemptRecord['sentOwner'];
type ScheduledRun = NonNullable<ChatTurnLaunchAttemptRecord['scheduledRun']>;

export const SCHEDULED_SEND_UNSURE =
  "This message may have been sent to the chat already, so it isn't sent again. Look in the chat.";
export const SCHEDULED_SEND_NOT_STARTED =
  "This message is in the chat, but the agent didn't get it, and it isn't sent again. Send it from the chat.";
export const SCHEDULED_SENDER_CHANGED =
  "Claude is now signed in with another account than when this schedule was saved, or the sign-in can't be checked. Sign in with that account, or save the schedule again in the app.";
const CHAT_UNAVAILABLE =
  'The background service could not send this message to the chat.';

interface ScheduledSend {
  readonly signIn: string;
  readonly run: ScheduledRun;
  readonly whyNotNow: () => Promise<string | undefined>;
}

const senders = new WeakMap<CanopyHandlerContext, ScheduledSend>();

export const scheduledRunOf = (
  context: CanopyHandlerContext | undefined,
): ScheduledRun | undefined => context && senders.get(context)?.run;

export const isScheduledSend = (
  context: CanopyHandlerContext | undefined,
): boolean => context !== undefined && senders.has(context);

const notSent = (message: string, reason: string): CanopyOperationError =>
  new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    details: { reason, effects: 'none' },
    retry: { kind: 'never' },
  });

export function assertScheduledSender(
  context: CanopyHandlerContext | undefined,
  owner: SentOwner,
): void {
  const signIn = context && senders.get(context)?.signIn;
  if (
    signIn === undefined ||
    (owner?.kind === 'personal' && owner.signIn === signIn)
  )
    return;
  throw notSent(SCHEDULED_SENDER_CHANGED, 'schedule_sender_changed');
}

export async function assertScheduledSendStands(
  context: CanopyHandlerContext | undefined,
): Promise<void> {
  const reason = await (context && senders.get(context))?.whyNotNow();
  if (reason !== undefined) throw notSent(reason, 'schedule_send_ended');
}

export interface ScheduledChatSendRequest {
  readonly target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly tab: PersistedChatTab;
  readonly messageId: string;
  readonly text: string;
  readonly inputMode: 'typed' | 'voice';
  readonly schedule: { readonly id: string; readonly name?: string };
  readonly signIn: string;
  readonly run: ScheduledRun;
  readonly whyNotNow: () => Promise<string | undefined>;
  readonly isCanceled: () => boolean;
  readonly caller: Omit<CanopyCallerDescriptor, 'grants'>;
  readonly signal: AbortSignal;
}

export type ScheduledChatTarget = ScheduledChatSendRequest['target'];

interface SavedScheduledSend {
  (request: ScheduledChatSendRequest): Promise<'sent' | 'queued'>;
  readonly isInChat: (
    target: ScheduledChatTarget,
    messageId: string,
  ) => Promise<boolean>;
}

export interface ScheduledChatSend extends SavedScheduledSend {
  readonly endWaiting: (
    runId: string,
    target: ScheduledChatTarget | undefined,
  ) => Promise<void>;
}

export interface ScheduledChatSendPorts {
  readonly messaging: RuntimeModule;
  readonly launch: RuntimeModule;
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'hasMessage'>
    | undefined;
  readonly messageState: (
    target: ScheduledChatSendRequest['target'],
    messageId: string,
  ) => Promise<VoiceHandoffSendState>;
  readonly withdraw: (
    target: ScheduledChatTarget,
    messageId: string,
    receipt: DaemonChatTurnLaunchReceipt,
  ) => Promise<void>;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly approvalRevision?: (
    target: ScheduledChatSendRequest['target'],
  ) => number | null;
}

export function createScheduledChatSend(
  ports: ScheduledChatSendPorts,
): SavedScheduledSend {
  const isInChat = async (
    target: ScheduledChatSendRequest['target'],
    messageId: string,
  ): Promise<boolean> => {
    const { projectId, worktreeId, chatId } = target;
    const repository = ports.repository();
    if (!repository) throw new Error(CHAT_UNAVAILABLE);
    return (
      (await repository.hasMessage(
        { projectId, worktreeId },
        chatId,
        messageId,
      )) || (await ports.messageState(target, messageId)) !== 'not_running'
    );
  };
  const send = async (
    request: ScheduledChatSendRequest,
  ): Promise<'sent' | 'queued'> => {
    const { target, tab, messageId, text, signal } = request;
    const { projectId, worktreeId, chatId } = target;
    const sendMessage =
      ports.messaging.handlers.instructions['core.chat.message.send'];
    const launch = ports.launch.handlers.instructions['core.chat.turn.launch'];
    const repository = ports.repository();
    const cwdRootId = await ports.fileRoots?.voiceRoot?.(
      { projectId, worktreeId },
      tab.selectedRepoId,
    );
    const policyRevision = ports.approvalRevision?.(target);
    if (
      !sendMessage ||
      !launch ||
      !repository ||
      !cwdRootId ||
      policyRevision == null
    )
      throw new Error(CHAT_UNAVAILABLE);

    const stateNow = (): Promise<VoiceHandoffSendState> =>
      ports
        .messageState(target, messageId)
        .catch((): VoiceHandoffSendState => 'unknown');
    let waits = false;
    const goesOn = async (): Promise<'sent' | 'queued'> => {
      switch (await stateNow()) {
        case 'goes_on':
          return 'sent';
        case 'held':
          return 'queued';
        case 'not_running':
          throw new Error(SCHEDULED_SEND_NOT_STARTED);
        default:
          throw new Error(SCHEDULED_SEND_UNSURE);
      }
    };
    const unlessItGoesOn = async (
      failure: unknown,
    ): Promise<'sent' | 'queued'> => {
      const state = await stateNow();
      if (state === 'goes_on') return waits ? 'queued' : 'sent';
      if (state === 'held') return 'queued';
      if (state === 'unknown')
        throw Object.assign(new Error(SCHEDULED_SEND_UNSURE), {
          cause: failure,
        });
      throw failure;
    };

    const saved =
      (await repository.hasMessage(
        { projectId, worktreeId },
        chatId,
        messageId,
      )) || (await stateNow()) !== 'not_running';
    if (saved) return goesOn();

    const scope = { workspaceId: projectId, worktreeId };
    const intent = CoreChatTurnLaunchIntentSchema.parse({
      cwdRootId,
      inputMode: request.inputMode,
      model: {
        selectedModelId: tab.model ?? null,
        thinkingLevel: tab.modelConfig?.thinkingLevel ?? null,
        speed: tab.modelConfig?.speed ?? null,
        contextWindow: tab.modelConfig?.contextWindow ?? null,
      },
      approval: { mode: 'ask', policyRevision },
      mode: { planMode: null, codexProposalMode: null },
      capabilities: {
        deferredToolsAllowed: tab.deferredToolsAllowed !== false,
      },
      resume: true,
      reseed: true,
      billing: { from: 'no_composer', sender: 'automation-run' },
    });
    const commandId = `scheduled-send-${messageId}`;
    const context: CanopyHandlerContext = {
      caller: {
        ...request.caller,
        grants: [
          'core.chat.write',
          'core.chat.ingest',
          DAEMON_CHAT_AGENT_SEND_GRANT,
        ],
      },
      requestId: randomUUID(),
      signal: new AbortController().signal,
      metadata: { idempotencyKey: commandId },
    };
    senders.set(context, {
      signIn: request.signIn,
      run: request.run,
      whyNotNow: request.whyNotNow,
    });
    const { id: scheduleId, name } = request.schedule;
    const automationName = name?.trim().slice(0, 512);
    const params = CoreChatMessageSendParamsSchema.parse({
      scope,
      chatId,
      commandId,
      messageId,
      text,
      launchIntent: intent,
      hostSend: {
        feature: 'automation-run',
        initiationSource: 'automation',
        botModeOrigins: [],
        automationRun: {
          scheduleId,
          ...(automationName && { automationName }),
          executionContext: 'personal',
        },
      },
      _meta: context.metadata,
    });
    signal.throwIfAborted();
    let sent: ReturnType<typeof CoreChatMessageSendResultSchema.parse>;
    try {
      sent = CoreChatMessageSendResultSchema.parse(
        await sendMessage(params, context),
      );
    } catch (error) {
      return unlessItGoesOn(error);
    }
    if (sent.outcome === 'already_applied') return goesOn();
    if (sent.outcome !== 'applied' || !sent.launchReceipt)
      return unlessItGoesOn(new Error(sent.reason ?? CHAT_UNAVAILABLE));

    waits = sent.queued === true;
    if (request.isCanceled()) {
      if (!waits) await ports.withdraw(target, messageId, sent.launchReceipt);
      throw new Error(SCHEDULE_ENDS.canceled);
    }
    const launchRequestId = randomUUID();
    const metadata = { idempotencyKey: launchRequestId };
    let result: ReturnType<typeof CoreChatTurnLaunchResultSchema.parse>;
    try {
      const launched = await launch(
        {
          scope,
          chatId,
          messageId,
          receipt: sent.launchReceipt,
          launchRequestId,
          intent,
          revision: chatTurnLaunchRevisionOf(intent),
          _meta: metadata,
        },
        { ...context, requestId: launchRequestId, metadata },
      );
      result = CoreChatTurnLaunchResultSchema.parse(launched);
    } catch (error) {
      if (error instanceof ChatTurnWaitsForMainError) return 'queued';
      return unlessItGoesOn(error);
    }
    switch (result.disposition) {
      case 'accepted':
      case 'pending':
      case 'main_hosted':
        return 'sent';
      case 'parked':
        return 'queued';
      case 'outcome_unknown':
        throw new Error(SCHEDULED_SEND_UNSURE);
      default:
        return unlessItGoesOn(new Error(SCHEDULED_SEND_NOT_STARTED));
    }
  };
  return Object.assign(send, { isInChat });
}
