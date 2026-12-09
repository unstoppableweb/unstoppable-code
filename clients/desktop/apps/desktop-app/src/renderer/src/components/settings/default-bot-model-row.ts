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

/** What the Default Bot model row (BOTS-26) shows for a stored choice. */
export interface DefaultBotModelRow {
  /** The model and thinking level the row shows. */
  readonly shown: ProviderModelSelection;
  /**
   * The saved model, which a thinking change still expects to be saved and
   * keeps; differs from `shown.model` while a stand-in is shown.
   */
  readonly configuredModel: ProviderModelSelection['model'];
  /** A saved choice this computer replaces (CAN-8111, CAN-8597). */
  readonly notice: ModelFallbackNoticeFacts | null;
}

/**
 * The Default Bot model row for `stored`, the saved choice. A saved choice
 * main's in-use preferences replace keeps its notice (CAN-8111). When new
 * Bot chats start on a stand-in (CAN-8597), the shipped Orchestrator model,
 * which nobody chose, shows the stand-in, the model they start on, with no
 * warning: on a computer with no Codex sign-in that is Claude. The saved
 * value is not rewritten, so a later sign-in brings it back. Any other saved
 * model keeps showing with the notice naming the stand-in, so a lost sign-in
 * or a model an organization blocked still says so. With nothing this
 * computer can run, no stand-in is named and the row keeps the saved model.
 * The stand-in is this computer's: a window showing a paired computer reads
 * only that computer's list.
 */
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
  // Every Bot target is a chat target on the same chat lane, so the
  // Orchestrator's seed is the one every Bot chat without its own model gets.
  const standIn = botStartStandIn(APP_ADVISOR_PROJECT_ID, modelDefaults);
  if (standIn?.configured !== stored.model) return { ...kept, notice: null };
  // The seed treats a saved shipped model as untouched (`resolveBotTabStart`),
  // so a deliberate pick of it reads the same; keep the two checks in step.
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
      // The seed's level for the stand-in, from the saved level, so a
      // thinking change shows at once instead of after the defaults reload.
      thinkingLevel: clampThinkingLevelForModel(
        stored.thinkingLevel,
        standIn.startModel,
      ),
    },
    configuredModel: stored.model,
    notice: null,
  };
}

/**
 * {@link defaultBotModelRow}, re-read when the lane and model facts the
 * seed reads settle (sign-in, registry, policy), or the chat defaults change.
 */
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
    // The seed also reads the lane and model fact singletons; their
    // versions are the rest of its input.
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
