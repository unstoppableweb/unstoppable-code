import type { PreferencesData } from '@canopy/desktop-shared/types';
import { BRAND } from '@canopy/brand/current';
import type { OnboardingProfilePatch } from '@canopy/protocol/plugin-catalog';
import { requestCanopyCloudJson } from '../canopy-cloud/client';
import {
  loadCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import { readPreferencesFile } from '../lib/preferences-store';

const ONBOARDING_PROFILE_PATH = `/api/v1/${BRAND.web.apiNamespace}/account/onboarding-profile`;
const ONBOARDING_PROFILE_TIMEOUT_MS = 5_000;

function hasOwn(
  value: Partial<PreferencesData>,
  key: keyof PreferencesData,
): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function buildOnboardingProfilePatch(
  preferences: PreferencesData,
  changedPreferences: Partial<PreferencesData> = preferences,
): OnboardingProfilePatch {
  const patch: OnboardingProfilePatch = {};
  const roleChanged =
    hasOwn(changedPreferences, 'profileRoles') ||
    hasOwn(changedPreferences, 'profileRole') ||
    hasOwn(changedPreferences, 'profileRoleDetail');
  if (roleChanged) {
    patch.profileRole = preferences.profileRole ?? null;
    patch.profileRoles =
      preferences.profileRoles ??
      (preferences.profileRole ? [preferences.profileRole] : []);
    patch.profileRoleDetail =
      (preferences.profileRoles?.includes('other') ?? false) ||
      preferences.profileRole === 'other'
        ? (preferences.profileRoleDetail ?? null)
        : null;
  }

  const attributionChanged =
    hasOwn(changedPreferences, 'attributionSource') ||
    hasOwn(changedPreferences, 'attributionSourceDetail');
  if (attributionChanged) {
    patch.attributionSource = preferences.attributionSource ?? null;
    patch.attributionSourceDetail =
      preferences.attributionSource === 'other'
        ? (preferences.attributionSourceDetail ?? null)
        : null;
  }

  return patch;
}

async function refreshCuratedRecommendations(): Promise<void> {
  try {
    const { syncCuratedPluginsForRefresh } =
      await import('../plugins/plugin-service');
    await syncCuratedPluginsForRefresh({
      force: true,
      providerNudge: 'background',
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('Failed to refresh curated plugin recommendations:', error);
  }
}

export async function syncOnboardingProfilePreferences(
  preferences: PreferencesData,
  changedPreferences: Partial<PreferencesData> = preferences,
): Promise<void> {
  const patch = buildOnboardingProfilePatch(preferences, changedPreferences);
  if (Object.keys(patch).length === 0) return;

  await requestCanopyCloudJson(ONBOARDING_PROFILE_PATH, {
    method: 'PATCH',
    body: JSON.stringify(patch),
    timeoutMs: ONBOARDING_PROFILE_TIMEOUT_MS,
  });

  if ('profileRole' in patch) {
    await refreshCuratedRecommendations();
  }
}

async function reconcileCurrentProfile(): Promise<void> {
  try {
    const preferences = await readPreferencesFile();
    await syncOnboardingProfilePreferences(preferences);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('Failed to sync onboarding profile to the cloud:', error);
  }
}

export function startOnboardingProfileSync(): () => void {
  let disposed = false;
  let lastApiKey: string | null = null;

  const reconcileAccount = (account: { apiKey?: string } | null): void => {
    const apiKey = account?.apiKey?.trim() ?? '';
    if (disposed) return;
    if (apiKey.length === 0) {
      lastApiKey = null;
      return;
    }
    if (apiKey === lastApiKey) return;
    lastApiKey = apiKey;
    void reconcileCurrentProfile();
  };

  const unsubscribe = subscribeCanopyCloudAccountChanges(reconcileAccount);
  void loadCanopyCloudAccount()
    .then(reconcileAccount)
    .catch((): void => {});

  return (): void => {
    disposed = true;
    unsubscribe();
  };
}
