import { useMemo, useSyncExternalStore } from 'react';
import {
  taskRowModelFallback,
  type ModelFallbackNoticeFacts,
} from '@canopy/app-state';
import type {
  ChatModel,
  ModelPreferenceFallback,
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

/**
 * The replaced-model notice of the Default Bot model row (CAN-7405) for
 * `shownModel`, the saved model the row shows. A saved choice the in-use
 * preferences replace comes from main's list. Otherwise, when new Bot chats
 * start on a stand-in for the shown model (CAN-8597: the shipped
 * Orchestrator model on a computer with no Codex sign-in starts them on
 * Claude), it names the model they start on, from the seed new Bot chats
 * get. The stand-in is this computer's: a window showing a paired computer
 * reads only that computer's list.
 */
export function defaultBotModelNotice(
  fallbacks: readonly ModelPreferenceFallback[] | null,
  shownModel: ChatModel,
  modelDefaults: ChatState['modelDefaults'],
): ModelFallbackNoticeFacts | null {
  const listed = taskRowModelFallback(fallbacks, 'defaultBot');
  if (listed !== null) return listed;
  if (readRemoteControlContext().mode !== 'local') return null;
  const standIn = botStartStandIn(APP_ADVISOR_PROJECT_ID, modelDefaults);
  return standIn?.configured === shownModel
    ? {
        storedModel: shownModel,
        inUseModel: standIn.startModel,
        status: 'unavailable',
      }
    : null;
}

/**
 * {@link defaultBotModelNotice}, re-read when the lane and model facts the
 * seed reads settle (sign-in, registry, policy), or the chat defaults change.
 */
export function useDefaultBotModelNotice(
  shownModel: ChatModel | undefined,
): ModelFallbackNoticeFacts | null {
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
  return useMemo(
    () =>
      shownModel === undefined
        ? null
        : defaultBotModelNotice(fallbacks, shownModel, modelDefaults),
    // The seed also reads the lane and model fact singletons; their
    // versions are the rest of its input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fallbacks, shownModel, modelDefaults, laneFactsVersion, modelFactsVersion],
  );
}
