import { useMemo, useSyncExternalStore } from 'react';
import type { ChatModel, ThinkingLevel } from '@canopy/desktop-shared/types';
import {
  resolveHomeEffectiveModelSettings,
  useHomeComposerStore,
} from '@/stores/homeComposerStore';
import { useChatStore } from '@/stores/chatStore';
import {
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';

export function useHomeEffectiveModelSettings(
  workspaceId: string | null,
  model: ChatModel | undefined,
  thinkingLevel: ThinkingLevel | undefined,
): ReturnType<typeof resolveHomeEffectiveModelSettings> {
  const modelDefaults = useChatStore((s) => s.modelDefaults);
  const executionHarness = useHomeComposerStore((s) => s.executionHarness);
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
      resolveHomeEffectiveModelSettings(
        workspaceId,
        model,
        thinkingLevel,
        executionHarness,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      workspaceId,
      model,
      thinkingLevel,
      executionHarness,
      modelDefaults,
      laneFactsVersion,
      modelFactsVersion,
    ],
  );
}
