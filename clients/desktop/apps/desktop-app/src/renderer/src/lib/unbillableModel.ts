import { useMemo, useSyncExternalStore } from 'react';
import {
  getModelDisplayName,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import {
  personalGatewayEquivalentModel,
  unbillableBuiltInProvider,
} from '@canopy/desktop-shared/lib/default-model-lane';
import { MODEL_PICKER_ROW_CUE_COPY } from '@canopy/ui-shared';
import {
  getRendererBillingLaneAvailability,
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import {
  firstPersonalGatewayDefaultModel,
  personalGatewaySendableModels,
} from '@/stores/chat/defaults';
import { getProviderLabel } from './providerLabels';

export interface UnbillableModelSwitch {
  readonly modelLabel: string;
  readonly reason: string;
  readonly switchModel: ChatModel;
}

export function useUnbillableModelSwitch(
  model: ChatModel | undefined,
): UnbillableModelSwitch | null {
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
  return useMemo(() => {
    void laneFactsVersion;
    void modelFactsVersion;
    if (!model) return null;
    const provider = unbillableBuiltInProvider(
      model,
      getRendererBillingLaneAvailability(),
    );
    if (!provider) return null;
    const switchModel =
      personalGatewayEquivalentModel(model, {
        models: personalGatewaySendableModels(),
      }) ?? firstPersonalGatewayDefaultModel();
    if (!switchModel) return null;
    return {
      modelLabel: getModelDisplayName(model),
      reason: MODEL_PICKER_ROW_CUE_COPY.needsBillingSourceHint(
        getProviderLabel(provider),
      ),
      switchModel,
    };
  }, [laneFactsVersion, modelFactsVersion, model]);
}
