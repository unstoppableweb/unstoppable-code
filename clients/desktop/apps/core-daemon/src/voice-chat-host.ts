import type { PersistedChatTab } from './voice-chat-reads';
import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  canopyPermissionDeniedError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreVoiceConversationHandlers,
  VoiceAgentUnavailableError,
  VoiceChatUnavailableError,
  type VoiceModelRequest,
  type CoreVoiceConversationHost,
} from '@canopy/core-runtime/voice';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import { isConfinementError } from '@canopy/core-runtime/node/chat/storage/confined-fs';
import { validateId } from '@canopy/core-runtime/node/identifiers';
import {
  VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS,
  VOICE_GRANTS,
  VOICE_SEND_LOGIN_REVISION,
  billedTurnRefusal,
  CHAT_CREDITS_REFUSAL_MESSAGES,
  chatTurnBillingChoice,
  type VoiceBridgeIdentity,
  type VoiceChatTarget,
  type VoiceSenderLogin,
  type CanopyCallerDescriptor,
  type WorkerAgentVoiceChatBilling,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  type BotId,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import {
  admitChatReadScope,
  assertDerivedChatStorageConfined,
} from './chat-host-reads';
import { retiredChatScopeReason } from './chat-host-ports';
import { loginRefusalShown } from './chat-turn-launch';
import { getProviderForModel } from './chat-repository-port';
import { voiceContextMessages, sentMessageIdIn } from './voice-context';
import { readHandoffActivity } from './voice-handoff-activity';
import { readHandoffReply } from './voice-handoff-reply';
import { voiceTranscriptReads, voiceTurnState } from './voice-chat-reads';
import { sendVoiceHandoff, type VoiceSendPorts } from './voice-send';

export interface DaemonVoiceServices {
  readonly productName: string;
  checkPairing?(
    bridge: VoiceBridgeIdentity,
  ): Promise<
    | { paired: boolean; connectionUnknown?: true; senderLabel?: string }
    | undefined
  >;
  runModel<T>(
    request: VoiceModelRequest<T>,
    executionContext: string | undefined,
    chatBilling?: () => WorkerAgentVoiceChatBilling,
  ): Promise<T>;
  handoffAsksFirst(): Promise<boolean>;
  botName?(botId: BotId): Promise<string | undefined>;
}
interface Options extends VoiceSendPorts {
  dataRoot: string;
  services: DaemonVoiceServices | undefined;
  getRepository: () => ChatStateV2Repository | undefined;
  requireWriter: () => void;
  admit: <T>(
    scope: { projectId: string; worktreeId: string },
    run: () => Promise<T>,
  ) => Promise<T>;
}

export const DAEMON_VOICE_OPERATIONS = [
  'core.voice.agent.reply',
  'core.voice.handoff.answer',
  'core.voice.handoff.follow',
  'core.voice.handoff.report',
] as const;

function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.voice.chatUnavailable',
    message: "Voice mode can't use this chat.",
    retry: { kind: 'never' },
  });
}

async function withChatRefusals<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (isConfinementError(error)) throw unavailable();
    throw error;
  }
}

function chatProviderOf(
  tab: PersistedChatTab,
): Pick<WorkerAgentVoiceChatBilling, 'chatProvider'> {
  const provider =
    tab.providerType ??
    (tab.model ? getProviderForModel(tab.model) : undefined);
  return provider === 'claude' || provider === 'codex'
    ? { chatProvider: provider }
    : {};
}

function chatBillingOf(tab: PersistedChatTab): WorkerAgentVoiceChatBilling {
  const choice = chatTurnBillingChoice(tab, Date.now());
  if (!choice)
    throw new VoiceAgentUnavailableError(
      CHAT_CREDITS_REFUSAL_MESSAGES[
        billedTurnRefusal(
          'billing_ai_credits_unavailable',
          tab.executionContext,
        )
      ],
    );
  if (choice.kind === 'subscription') return { chatSubscription: true };
  if (choice.kind === 'default') return {};
  return {
    chatCredits: {
      activatedAt: choice.activatedAt ?? 0,
      ...(choice.scope !== 'persistent' && { untilReset: true as const }),
    },
  };
}

export function createDaemonVoiceModule(options: Options): RuntimeModule {
  const services = (): DaemonVoiceServices => {
    if (!options.services) throw unavailable();
    return options.services;
  };
  const identities = new WeakMap<CanopyCallerDescriptor, VoiceBridgeIdentity>();
  const logins = new WeakMap<CanopyCallerDescriptor, VoiceSenderLogin>();
  const repository = (): ChatStateV2Repository => {
    const live = options.getRepository();
    if (!live) throw unavailable();
    return live;
  };
  const authorize = async (
    caller: CanopyCallerDescriptor,
  ): Promise<{ senderLabel?: string }> => {
    const identity = identities.get(caller);
    if (!identity) {
      if (caller.principalId !== 'local-desktop-user') throw unavailable();
      return {};
    }
    const result = await services()
      .checkPairing?.(identity)
      .catch(() => undefined);
    if (!result?.paired) throw unavailable();
    return result.senderLabel ? { senderLabel: result.senderLabel } : {};
  };
  const showRefusal = async (
    { projectId, worktreeId, chatId }: VoiceChatTarget,
    messageId: string,
    text: string,
  ): Promise<void> => {
    const scope = { projectId, worktreeId };
    const id = 'voice-refused-' + messageId;
    await options.admit(scope, async () => {
      await repository().transactWith(
        scope,
        (current) => {
          const tab = current.tabsFile.tabs.find((each) => each.id === chatId);
          if (!tab || tab.readOnly || tab.messages.some((m) => m.id === id))
            return [];
          return [
            {
              type: 'message.upserted',
              chatId,
              ...(tab.messages.some((m) => m.id === messageId) && {
                afterMessageId: messageId,
              }),
              message: {
                id,
                role: 'system',
                timestamp: Date.now(),
                blocks: [{ type: 'text', text }],
              },
            },
          ];
        },
        {
          source: 'renderer-command',
          mutationId: chatId + ':' + id,
          chatIds: [chatId],
        },
      );
    });
  };
  const admit = async (
    {
      target,
      bridge,
      login,
    }: {
      target: VoiceChatTarget;
      bridge?: VoiceBridgeIdentity;
      login?: VoiceSenderLogin;
    },
    context: CanopyHandlerContext,
  ): Promise<CanopyHandlerContext> => {
    if (
      !context.caller.grants.includes(VOICE_GRANTS.write) ||
      !context.caller.grants.includes('core.chat.write')
    )
      throw canopyPermissionDeniedError(
        'Voice mode requires chat write access.',
      );
    if (!options.services) throw unavailable();
    options.requireWriter();
    const { projectId, worktreeId, chatId } = target;
    const caller: CanopyCallerDescriptor = {
      ...context.caller,
      principalId: bridge
        ? 'remote-device:' + bridge.controllerDeviceId
        : 'local-desktop-user',
      clientInstanceId: bridge
        ? 'remote-bridge:' + String(bridge.bridgeId)
        : 'voice-mode',
      grants: [VOICE_GRANTS.write, 'core.chat.write'],
    };
    if (bridge) identities.set(caller, bridge);
    if (login) logins.set(caller, login);
    await authorize(caller);
    if (
      projectId === PIPELINE_EDITOR_PROJECT_ID ||
      worktreeId === PIPELINE_EDITOR_WORKTREE_ID ||
      retiredChatScopeReason(projectId, worktreeId) !== null
    )
      throw unavailable();
    const scope = { workspaceId: projectId, worktreeId };
    admitChatReadScope(scope, caller);
    try {
      validateChatScopeIds(projectId, worktreeId);
      validateId(chatId, 'chatId');
      await assertDerivedChatStorageConfined(options.dataRoot, scope);
    } catch {
      throw unavailable();
    }
    return { ...context, caller };
  };
  const tabFor = async ({
    projectId,
    worktreeId,
    chatId,
  }: VoiceChatTarget): Promise<PersistedChatTab | undefined> => {
    const state = await repository().getState(
      { projectId, worktreeId },
      { chatIds: [] },
      { initializeIfMissing: false },
    );
    return state.tabsFile.tabs.find(
      (tab) =>
        tab.id === chatId && !tab.readOnly && (tab.kind ?? 'chat') === 'chat',
    );
  };
  const host: CoreVoiceConversationHost = {
    enabled: () => options.services !== undefined,
    get productName(): string {
      return services().productName;
    },
    async chatContext(target, caller) {
      await authorize(caller);
      if (!(await tabFor(target))) return null;
      const page =
        await voiceTranscriptReads(repository()).transcriptPage(target);
      const botId = botIdForProjectId(target.projectId);
      return {
        agentLabel:
          botId === null
            ? "the chat's agent"
            : ((await services().botName?.(botId)) ??
              (botId === APP_ADVISOR_BOT_ID ? 'the Orchestrator' : 'the Bot')),
        messages: voiceContextMessages(page.messages),
      };
    },
    async recordTurn(target, turn, caller) {
      const { projectId, worktreeId, chatId } = target;
      const scope = { projectId, worktreeId };
      const messageId = 'voice-' + turn.turnId;
      await options.admit(scope, async () => {
        await repository().transactWith(
          scope,
          async (current, _revision, transaction) => {
            const tab = current.tabsFile.tabs.find((tab) => tab.id === chatId);
            if (!tab || tab.readOnly || (tab.kind ?? 'chat') !== 'chat')
              throw new VoiceChatUnavailableError();
            if (
              transaction.hasRemovedMessage(messageId) ||
              tab.messages.some((m) => m.id === messageId)
            )
              return [];
            await authorize(caller);
            const timestamp = Date.now();
            const anchor = turn.afterTurnId && 'voice-' + turn.afterTurnId;
            return [
              {
                type: 'message.upserted',
                chatId,
                ...(anchor &&
                  tab.messages.some((m) => m.id === anchor) && {
                    afterMessageId: anchor,
                  }),
                message: {
                  id: messageId,
                  role: 'system',
                  timestamp,
                  blocks: [
                    {
                      type: 'voice_turn',
                      speaker: turn.speaker,
                      text: turn.text,
                      timestamp,
                      sessionId: turn.sessionId,
                      ...(turn.handoffId && { handoffId: turn.handoffId }),
                    },
                  ],
                },
              },
            ];
          },
          {
            source: 'renderer-command',
            mutationId: chatId + ':' + messageId,
            chatIds: [chatId],
          },
        );
      });
    },
    async sendHandoff(target, message, caller) {
      await authorize(caller);
      const tab = await tabFor(target);
      if (!tab) throw new VoiceChatUnavailableError();
      await sendVoiceHandoff(options, target, tab, message, caller, {
        remote: identities.has(caller),
        bridge: identities.get(caller),
        login: logins.get(caller),
        quick: message.quick,
        authorize: () => authorize(caller),
        checkPairing: async () => {
          const identity = identities.get(caller);
          if (!identity) return 'unavailable';
          const result = await services()
            .checkPairing?.(identity)
            .catch(() => undefined);
          if (result?.connectionUnknown) return 'unknown_connection';
          if (result?.paired === false) return 'revoked';
          return result?.paired === true ? 'paired' : 'unavailable';
        },
      }).catch(async (error: unknown) => {
        const shown = loginRefusalShown(error);
        if (shown)
          await showRefusal(target, message.messageId, shown).catch(
            () => undefined,
          );
        throw error;
      });
    },
    async handoffSendState(target, messageId, caller) {
      try {
        await authorize(caller);
        return await options.messageState(target, messageId);
      } catch (error) {
        options.onError(error, 'voice:handoff-state');
        return 'unknown';
      }
    },
    async handoffState(target, messageId, caller) {
      await authorize(caller);
      return voiceTurnState(repository(), target, messageId);
    },
    async handoffReply(target, messageId, caller) {
      await authorize(caller);
      return readHandoffReply(voiceTranscriptReads(repository()), {
        ...target,
        userMessageId: messageId,
      });
    },
    async handoffActivity(target, messageId, caller) {
      await authorize(caller);
      return readHandoffActivity(voiceTranscriptReads(repository()), {
        ...target,
        userMessageId: messageId,
      });
    },
    async sentMessageId(target, text, sentAfter, caller) {
      await authorize(caller);
      return sentMessageIdIn(
        (await voiceTranscriptReads(repository()).transcriptPage(target))
          .messages,
        text,
        sentAfter,
      );
    },
    async runModel<T>(request: VoiceModelRequest<T>): Promise<T> {
      const tab = await tabFor(request.target);
      if (!tab) throw unavailable();
      return services().runModel(request, tab.executionContext, () => ({
        ...chatProviderOf(tab),
        ...chatBillingOf(tab),
      }));
    },
    handoffAsksFirst: () => services().handoffAsksFirst(),
    newId: () => randomUUID(),
    now: Date.now,
  };
  const { instructions } = createCoreVoiceConversationHandlers(host);
  return defineRuntimeModule({
    name: 'core.daemon.voice-conversation',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.voice.agent.reply':
          VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS['core.voice.agent.reply'],
        'core.voice.handoff.answer':
          VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS[
            'core.voice.handoff.answer'
          ],
        'core.voice.handoff.follow':
          VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS[
            'core.voice.handoff.follow'
          ],
        'core.voice.handoff.report':
          VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS[
            'core.voice.handoff.report'
          ],
      },
      streams: {},
    },
    schemaRevisions: {
      'core.voice.agent.reply': VOICE_SEND_LOGIN_REVISION,
      'core.voice.handoff.answer': VOICE_SEND_LOGIN_REVISION,
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.voice.agent.reply': (params, context) =>
          withChatRefusals(async () =>
            instructions['core.voice.agent.reply'](
              params,
              await admit(params, context),
            ),
          ),
        'core.voice.handoff.answer': (params, context) =>
          withChatRefusals(async () =>
            instructions['core.voice.handoff.answer'](
              params,
              await admit(params, context),
            ),
          ),
        'core.voice.handoff.follow': (params, context) =>
          withChatRefusals(async () =>
            instructions['core.voice.handoff.follow'](
              params,
              await admit(params, context),
            ),
          ),
        'core.voice.handoff.report': (params, context) =>
          withChatRefusals(async () =>
            instructions['core.voice.handoff.report'](
              params,
              await admit(params, context),
            ),
          ),
      },
    },
  });
}
