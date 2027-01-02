import type { PreferencesData } from '../../types';
import {
  normalizeDomainPreferences,
  type ModelSelectionValidation,
} from '@canopy/core-runtime/node/preferences/domain';
import { normalizeClientLocalPreferences } from './client-local-preferences';

export {
  normalizeOrgSharingNoticesSeen,
  normalizeDomainPreferences,
} from '@canopy/core-runtime/node/preferences/domain';

export function normalizePreferences(
  data: Partial<PreferencesData> | Record<string, unknown> | undefined,
  modelSelectionValidation: ModelSelectionValidation = 'runtime',
): PreferencesData {
  return {
    ...normalizeDomainPreferences(data, modelSelectionValidation),
    ...normalizeClientLocalPreferences(data),
  };
}
