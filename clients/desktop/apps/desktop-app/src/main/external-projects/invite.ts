import type { ExternalProjectImportInviteState } from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  markExternalProjectInviteShown,
  readExternalProjectImportLedger,
} from './ledger';
import { readExternalProviderPresenceInDaemon } from '../canopy-runtime/electron-daemon-external-provider-presence-access';

export async function hasAnyProviderStore(): Promise<boolean> {
  return (await readExternalProviderPresenceInDaemon()).providerStoresPresent;
}

export async function readExternalProjectImportInvite(): Promise<ExternalProjectImportInviteState> {
  const ledger = await readExternalProjectImportLedger();
  const retired =
    ledger.inviteShownAt !== null ||
    ledger.lastScanAt !== null ||
    Object.keys(ledger.imports).length > 0;
  if (retired) return { show: false, providerStoresPresent: false };
  const providerStoresPresent = await hasAnyProviderStore();
  if (!providerStoresPresent) {
    return { show: false, providerStoresPresent };
  }
  const preferences = await readPreferencesFile().catch(() => null);
  const onboarded =
    Array.isArray(preferences?.onboardingCompleted) &&
    preferences.onboardingCompleted.length > 0;
  if (onboarded) {
    await markExternalProjectInviteShown().catch(() => undefined);
  }
  return { show: onboarded, providerStoresPresent };
}
