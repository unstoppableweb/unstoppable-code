import { useMemo, useSyncExternalStore } from 'react';
import {
  taskRowModelFallback,
  type ModelFallbackNoticeFacts,
} from '@canopy/app-state';
import {
  DEFAULT_APP_ADVISOR_MODEL,
  clampThinkingLevelForModel,
  type ModelPreferenceFallback,
  type ProviderModelSelection,
} from '@canopy/desktop-shared/types';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import { botStartStandIn } from '@/stores/chat/defaults';
import type { ChatState } from '@/stores/chat/state';
import { useChatStore } from '@/stores/chatStore';
import { useModelFallbacks } from '@/stores/modelFallbacksStore';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

export interface DefaultBotModelRow {
  readonly shown: ProviderModelSelection;
  readonly configuredModel: ProviderModelSelection['model'];
  readonly notice: ModelFallbackNoticeFacts | null;
}

export function defaultBotModelRow(
  fallbacks: readonly ModelPreferenceFallback[] | null,
  stored: ProviderModelSelection,
  modelDefaults: ChatState['modelDefaults'],
): DefaultBotModelRow {
  const kept = { shown: stored, configuredModel: stored.model };
  const listed = taskRowModelFallback(fallbacks, 'defaultBot');
  if (listed !== null) return { ...kept, notice: listed };
  if (readRemoteControlContext().mode !== 'local') {
    return { ...kept, notice: null };
  }
  const standIn = botStartStandIn(APP_ADVISOR_PROJECT_ID, modelDefaults);
  if (standIn?.configured !== stored.model) return { ...kept, notice: null };
  if (stored.model !== DEFAULT_APP_ADVISOR_MODEL) {
    return {
      ...kept,
      notice: {
        storedModel: stored.model,
        inUseModel: standIn.startModel,
        status: 'unavailable',
      },
    };
  }
  return {
    shown: {
      model: standIn.startModel,
      thinkingLevel: clampThinkingLevelForModel(
        stored.thinkingLevel,
        standIn.startModel,
      ),
    },
    configuredModel: stored.model,
    notice: null,
  };
}

export function useDefaultBotModelRow(
  stored: ProviderModelSelection | undefined,
): DefaultBotModelRow | null {
  const fallbacks = useModelFallbacks();
  const modelDefaults = useChatStore((state) => state.modelDefaults);
  const laneFactsVersion = useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererBillingLaneFactsVersion,
    getRendererBillingLaneFactsVersion,
  );
  const modelFactsVersion = useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  const storedModel = stored?.model;
  const storedThinkingLevel = stored?.thinkingLevel;
  return useMemo(
    () =>
      storedModel === undefined || storedThinkingLevel === undefined
        ? null
        : defaultBotModelRow(
            fallbacks,
            { model: storedModel, thinkingLevel: storedThinkingLevel },
            modelDefaults,
          ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      fallbacks,
      storedModel,
      storedThinkingLevel,
      modelDefaults,
      laneFactsVersion,
      modelFactsVersion,
    ],
  );
}
