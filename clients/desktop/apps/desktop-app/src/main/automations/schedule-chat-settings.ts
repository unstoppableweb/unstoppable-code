import { isDeepStrictEqual } from 'node:util';
import {
  requireProviderForModel,
  type ChatCommand,
  type ChatSendMessageRequest,
  type ChatSendTurnOverride,
} from '@canopy/desktop-shared/types';
import type { ExistingTabDispatchOptions } from '../agent-messaging/turn-override';
import {
  resolveBotEffectTarget,
  runNonBotEffect,
} from '../bots/bot-effect-admission';
import type { ChatSendBeforeCommitCheck } from '../services/chat-dispatch-authorization';

type Chat = Pick<
  ExistingTabDispatchOptions,
  | 'model'
  | 'modelConfig'
  | 'planMode'
  | 'pluginSelections'
  | 'providerType'
  | 'executionHarness'
>;

export type ScheduleChatSettings = Pick<
  ChatSendTurnOverride,
  | 'model'
  | 'providerType'
  | 'executionHarness'
  | 'modelConfig'
  | 'planMode'
  | 'pluginSelections'
> & { readonly switchesAgent?: true };

type Target = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

function differs(
  chat: Chat,
  turn: ChatSendTurnOverride,
  field: 'model' | 'modelConfig' | 'planMode' | 'pluginSelections',
): boolean {
  return (
    turn[field] !== undefined &&
    !isDeepStrictEqual(
      turn[field],
      field === 'planMode' ? (chat.planMode ?? false) : chat[field],
    )
  );
}

export function changesChatSettings(
  chat: Chat,
  turn: ChatSendTurnOverride,
): boolean {
  return (
    turn.resetRuntime === true ||
    differs(chat, turn, 'model') ||
    differs(chat, turn, 'modelConfig') ||
    differs(chat, turn, 'planMode') ||
    differs(chat, turn, 'pluginSelections')
  );
}

export function settingsToSave(
  chat: Chat,
  turn: ChatSendTurnOverride,
): ScheduleChatSettings | undefined {
  if (
    !changesChatSettings(chat, turn) ||
    (differs(chat, turn, 'modelConfig') &&
      turn.modelConfig?.thinkingLevel === 'persistent')
  )
    return undefined;
  const switchesAgent =
    turn.resetRuntime === true &&
    ((chat.providerType !== undefined &&
      turn.providerType !== chat.providerType) ||
      (chat.executionHarness !== undefined &&
        turn.executionHarness !== chat.executionHarness));
  return {
    ...((differs(chat, turn, 'model') || switchesAgent) &&
      turn.model && {
        model: turn.model,
        providerType: turn.providerType ?? requireProviderForModel(turn.model),
        ...(switchesAgent && {
          executionHarness: turn.executionHarness,
          switchesAgent: true as const,
        }),
      }),
    ...(differs(chat, turn, 'modelConfig') && {
      modelConfig: turn.modelConfig,
    }),
    ...(differs(chat, turn, 'planMode') && { planMode: turn.planMode }),
    ...(differs(chat, turn, 'pluginSelections') && {
      pluginSelections: turn.pluginSelections,
    }),
  };
}

function commandsOf(
  tabId: string,
  {
    model,
    providerType,
    executionHarness,
    modelConfig,
    planMode,
    pluginSelections,
  }: ScheduleChatSettings,
): readonly (readonly [string, ChatCommand])[] {
  const patch = {
    ...(modelConfig && { modelConfig }),
    ...(planMode !== undefined && { planMode }),
    ...(pluginSelections && { pluginSelections }),
  };
  const commands: (readonly [string, ChatCommand])[] = [];
  if (model && providerType)
    commands.push([
      'model',
      {
        type: 'chat.set_model',
        tabId,
        model,
        providerType,
        ...(executionHarness && { executionHarness }),
      },
    ]);
  if (Object.keys(patch).length > 0)
    commands.push([
      'settings',
      { type: 'chat.patch_tab_settings', tabId, patch },
    ]);
  return commands;
}

export async function saveScheduleChatSettings(
  { projectId, worktreeId, chatId, userMessageId }: Target,
  settings: ScheduleChatSettings,
  beforeCommit?: ChatSendBeforeCommitCheck,
): Promise<void> {
  const effect = resolveBotEffectTarget({ projectId });
  if (effect.kind !== 'non_bot')
    throw new Error("A schedule cannot change a Bot chat's settings here.");
  const [
    { agentChatCreationDispatchOptions },
    { dispatchTrustedChatCommand },
    { isLostReply },
  ] = await Promise.all([
    import('../agent-messaging/creation-orchestration'),
    import('../canopy-runtime/core-chat-command-adapter'),
    import('../canopy-runtime/daemon-chat-send-launch'),
  ]);
  for (const [step, command] of commandsOf(chatId, settings)) {
    const save = async (): ReturnType<typeof dispatchTrustedChatCommand> => {
      const dispatch = agentChatCreationDispatchOptions({});
      if (!dispatch) throw new Error('Chat command dispatch is unavailable.');
      const { executionOptions: _none, ...options } = dispatch;
      void _none;
      return runNonBotEffect(effect.target, () => {
        beforeCommit?.();
        return dispatchTrustedChatCommand(
          {
            schemaVersion: 1,
            commandId: `${userMessageId}:${step}`,
            projectId,
            worktreeId,
            command,
          },
          options,
        );
      });
    };
    const saved = await save().catch((error: unknown) => {
      if (!isLostReply(error)) throw error;
      return save();
    });
    if (saved.outcome !== 'applied' && saved.outcome !== 'already_applied')
      throw new Error(
        saved.reason ??
          "This schedule's settings could not be saved to its chat, so its message was not sent.",
      );
  }
}
