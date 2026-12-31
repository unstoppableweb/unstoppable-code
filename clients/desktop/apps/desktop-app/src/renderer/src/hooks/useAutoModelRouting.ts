import { useCallback, useEffect, useState } from 'react';
import { readDisplayAccount } from '@/lib/mountReads';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { AiCreditsScopeRequest } from '@canopy/desktop-shared/types';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  MODEL_PICKER_AUTO_REASONS,
  modelLibraryRowLock,
} from '@canopy/ui-shared';
import {
  useGetAiCreditsAction,
  useUnlockModelsAction,
} from '@/lib/openBillingPage';
import { resolveModelLibraryLock } from '@/lib/modelLibraryAccess';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useAiCreditsAvailability } from './useAiCreditsAvailability';
import { useIsGuestCredential } from './useIsGuestCredential';
import { useWorkModelLibraryAccess } from './useModelLibraryAccess';

const MODEL_ROUTING_CAPABILITY = 'model-routing-v1';

function useModelRoutingCapability(): boolean | null {
  const [supported, setSupported] = useState<boolean | null>(null);

  useEffect(() => {
    const loadAccount = window.api?.loadCanopyCloudAccount;
    if (typeof loadAccount !== 'function') {
      setSupported(false);
      return;
    }
    let revision = 0;
    const refresh = (): void => {
      const current = ++revision;
      void readDisplayAccount(current === 1 ? 'mount' : 'refresh')
        .then((account) => {
          if (current !== revision) return;
          setSupported(
            account?.capabilities.includes(MODEL_ROUTING_CAPABILITY) === true,
          );
        })
        .catch(() => {
          if (current === revision)
            setSupported((previous) => previous ?? false);
        });
    };
    refresh();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    return (): void => {
      revision++;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    };
  }, []);

  return supported;
}

export interface AutoModelRoutingAvailability {
  readonly offered: boolean;
  readonly unavailableReason?: string;
  readonly unavailableAction?: () => void;
}

export function useAutoModelRoutingAvailability(
  creditsScope?: AiCreditsScopeRequest,
): AutoModelRoutingAvailability {
  const flagEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopySharedAutoModelRouting.key),
  );
  const capability = useModelRoutingCapability();
  const credits = useAiCreditsAvailability(creditsScope);
  const getAiCredits = useGetAiCreditsAction(creditsScope);
  const isGuest = useIsGuestCredential();
  const libraryAccess = useWorkModelLibraryAccess(creditsScope);
  const unlockModels = useUnlockModelsAction(creditsScope);
  const unlockAuto = useCallback((): void => {
    void unlockModels({ source: 'desktop' });
  }, [unlockModels]);

  if (!flagEnabled || capability !== true) return { offered: false };
  const lock = modelLibraryRowLock(
    resolveModelLibraryLock(isGuest, libraryAccess),
  );
  if (lock !== undefined) {
    return {
      offered: true,
      unavailableReason: lock.hint,
      unavailableAction: unlockAuto,
    };
  }
  if (credits.loading) {
    return {
      offered: true,
      unavailableReason: MODEL_PICKER_AUTO_REASONS.creditsLoading,
    };
  }
  if (!credits.eligible) {
    return {
      offered: true,
      unavailableReason: MODEL_PICKER_AUTO_REASONS.noCredits,
      unavailableAction: getAiCredits,
    };
  }
  return { offered: true };
}
