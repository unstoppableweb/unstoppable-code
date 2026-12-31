import { useEffect, useState } from 'react';
import { selectableOllamaModels } from '@canopy/desktop-shared/lib/default-model-lane';
import {
  resolveKnownModel,
  type OllamaState,
} from '@canopy/desktop-shared/types';
import type { BillingReadinessFactState } from '@canopy/app-state/provider-choice';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { setRendererOllamaReadyModels } from '@/stores/billingLaneRuntime';

function readyModelsOf(state: OllamaState): readonly string[] {
  if (state.mode === 'managed' && !state.installation.ready) return [];
  return selectableOllamaModels(
    state.models,
    (model) => resolveKnownModel(model) !== undefined,
  );
}

export function useOllamaReadiness(): BillingReadinessFactState {
  const [readyModels, setReadyModels] = useState<readonly string[] | undefined>(
    undefined,
  );
  useEffect(() => {
    let cancelled = false;
    const apply = (models: readonly string[]): void => {
      if (cancelled) return;
      setReadyModels(models);
      setRendererOllamaReadyModels(models);
    };
    const offStatus = window.api.onOllamaStatus((state) => {
      apply(readyModelsOf(state));
    });
    const timer = window.setTimeout(() => {
      window.api
        .getOllamaState()
        .then((state) => apply(readyModelsOf(state)))
        .catch((error: unknown) => {
          void toAppError(resolveClientAppError(error));
          apply([]);
        });
    }, 0);
    return (): void => {
      cancelled = true;
      window.clearTimeout(timer);
      offStatus();
    };
  }, []);
  if (readyModels === undefined) return 'unknown';
  return readyModels.length > 0 ? 'ready' : 'unavailable';
}
