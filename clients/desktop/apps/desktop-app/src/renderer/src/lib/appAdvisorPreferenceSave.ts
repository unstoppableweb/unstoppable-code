import type { PreferencesData } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';

export async function saveAppAdvisorPreferencePatch(
  current: PreferencesData,
  patch: Partial<PreferencesData>,
): Promise<PreferencesData> {
  const saved = await window.api.savePreferences(patch, { view: 'persisted' });
  await window.api
    .loadPreferences()
    .then((runtime) => useAppAdvisorStore.getState().applyPreferences(runtime))
    .catch(reportClientAppError);
  return saved.__preferencesUnconfirmed === true
    ? { ...current, ...patch }
    : saved;
}
