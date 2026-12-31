import { useMemo } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { copilotServiceRefusal } from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import { useObservabilityStore } from '@/stores/observabilityStore';
import {
  useCopilotRefusalRepair,
  type CopilotRefusalRepair,
} from './useCopilotRefusalRepair';

export function useCopilotUsageRepair(shown: boolean): CopilotRefusalRepair {
  const info = useObservabilityStore((state) =>
    shown
      ? state.usage.providers.find(({ provider }) => provider === 'copilot')
          ?.errorInfo
      : undefined,
  );
  const refresh = useObservabilityStore(
    (state) => state.refreshProviderUsageDetails,
  );
  const repair = info?.copilotRepair;
  const text = info?.message;
  const refusal = useMemo(
    () =>
      repair && text !== undefined
        ? { message: text, repair }
        : copilotServiceRefusal(undefined, text),
    [repair, text],
  );
  return useCopilotRefusalRepair(refusal, () => {
    void refresh('copilot').catch(reportClientAppError);
  });
}
