import type {
  AgentProviderType,
  ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import { getProviderForModel } from '@canopy/desktop-shared/types';
import type {
  PreferencesData,
  ProviderModelSelection,
} from '@canopy/protocol/preferences';
import { resolveBotChatStartSelection } from '../agents/agent-default-model';
import { isBotsExperimentEnabled } from '../bots/gate';
import { readPersistedChatDispatchMetadata } from '../lib/chat-tabs-reader';
import { resolveLaneSubstitutedProviderType } from '../lib/lane-substituted-provider';
import { readPreferencesFile } from '../lib/preferences-store';
import { resolveFreshPinHarness } from '../models/fresh-pin-harness';

export type BotTurnSelection = Required<
  Pick<ChatSendMessageRequest, 'model' | 'executionHarness'>
> &
  Pick<ChatSendMessageRequest, 'thinkingLevel' | 'modelConfig'> & {
    readonly providerType: AgentProviderType;
  };

function botStartSelection(
  preferences: PreferencesData,
  { projectId, providerType }: ChatSendMessageRequest,
): Promise<ProviderModelSelection> {
  const named =
    providerType && preferences.defaultBotModelByProvider?.[providerType];
  return resolveBotChatStartSelection(
    named ? { ...preferences, defaultBotProvider: providerType } : preferences,
    projectId,
  );
}

export async function resolveBotTurnSelection(
  request: ChatSendMessageRequest,
): Promise<BotTurnSelection> {
  const preferences = await readPreferencesFile();
  const stored = await readPersistedChatDispatchMetadata(
    request.projectId,
    request.worktreeId,
    request.chatId,
  );
  const storedModel =
    request.model === undefined && request.providerType === undefined
      ? stored.model
      : undefined;
  const start =
    request.model === undefined &&
    storedModel === undefined &&
    isBotsExperimentEnabled()
      ? await botStartSelection(preferences, request)
      : undefined;
  const model =
    request.model ?? storedModel ?? start?.model ?? preferences.appAdvisorModel;
  const lane = resolveLaneSubstitutedProviderType({
    explicitModel: request.model ?? storedModel,
    requestedProviderType: request.providerType,
    selectedModel: model,
  });
  const providerType =
    lane ??
    (storedModel === undefined
      ? undefined
      : (stored.providerType ?? getProviderForModel(storedModel))) ??
    request.providerType ??
    getProviderForModel(model) ??
    'claude';
  const fresh = resolveFreshPinHarness(model, { intent: 'app-advisor' });
  const executionHarness =
    (request.model !== undefined &&
    stored.hasConversation === false &&
    stored.executionHarnessExplicitlyChosen !== true
      ? fresh
      : undefined) ??
    (lane ? fresh : undefined) ??
    stored.executionHarness ??
    (stored.model
      ? resolveFreshPinHarness(stored.model, { intent: 'app-advisor' })
      : undefined) ??
    fresh ??
    (providerType === 'codex' ? 'codex' : 'claude');
  const thinkingLevel =
    request.thinkingLevel ??
    (storedModel === undefined ? undefined : stored.thinkingLevel) ??
    start?.thinkingLevel ??
    preferences.appAdvisorThinkingLevel;
  const modelConfig =
    request.modelConfig ??
    (storedModel === undefined ? undefined : stored.modelConfig);
  return {
    model,
    providerType,
    executionHarness,
    ...(thinkingLevel && { thinkingLevel }),
    ...(modelConfig && { modelConfig }),
  };
}
