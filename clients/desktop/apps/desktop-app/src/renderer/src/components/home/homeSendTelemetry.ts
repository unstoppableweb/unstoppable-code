import { getProviderForChatModel } from '@canopy/desktop-shared/types';
import {
  HOME_COMPOSER_KEY,
  trackChatMessageSend,
} from '@/lib/chatMessageSendTelemetry';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  resolveHomeAiCreditsRouted,
  resolveHomeEffectiveModelSettings,
  useHomeComposerStore,
} from '@/stores/homeComposerStore';

export function trackHomeChatSend(): void {
  const {
    workspaceId,
    model,
    thinkingLevel,
    executionHarness,
    modelSelectionMode,
    text,
    attachments,
    scheduledSendDraft,
    planMode,
  } = useHomeComposerStore.getState();
  if (scheduledSendDraft || (!text.trim() && attachments.length === 0)) return;
  const effectiveModel = resolveHomeEffectiveModelSettings(
    workspaceId,
    model,
    thinkingLevel,
    executionHarness,
  ).model;
  trackChatMessageSend({
    surface: 'home',
    composerKey: HOME_COMPOSER_KEY,
    provider:
      executionHarness ?? getProviderForChatModel(effectiveModel) ?? 'claude',
    model: effectiveModel,
    isAutoModel: modelSelectionMode === 'auto',
    isAiCreditsBilled: resolveHomeAiCreditsRouted(workspaceId, effectiveModel),
    isPlanMode:
      planMode && workspaceId !== null && !isCoworkChatTarget(workspaceId),
  });
}
