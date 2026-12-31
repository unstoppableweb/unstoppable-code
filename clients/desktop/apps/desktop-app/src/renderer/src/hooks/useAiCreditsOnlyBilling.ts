import { useSyncExternalStore } from 'react';
import { isAiCreditsOnlyBilling } from '@canopy/desktop-shared/lib/default-model-lane';
import {
  getRendererBillingLaneAvailability,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';

const getSnapshot = (): boolean =>
  isAiCreditsOnlyBilling(getRendererBillingLaneAvailability());

export function useAiCreditsOnlyBilling(): boolean {
  return useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getSnapshot,
    getSnapshot,
  );
}
