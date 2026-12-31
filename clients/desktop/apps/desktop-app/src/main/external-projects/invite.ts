import type {
  ExternalProjectImportInviteState,
  ExternalProjectProvider,
} from '@canopy/desktop-shared/types';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  markExternalProjectInviteShown,
  readExternalProjectImportLedger,
} from './ledger';
import { readExternalProviderPresenceInDaemon } from '../canopy-runtime/electron-daemon-external-provider-presence-access';

/**
 * One-time invitation for installs that finished onboarding before the bulk
 * project import existed (CAN-2439). Fresh installs meet the flow inside the
 * onboarding wizard instead, and any scan (from the wizard, Settings, or the
 * checklist) retires the invite because the user has already seen the flow.
 *
 * The invite only fires when a provider store holds evidence that did not
 * come from Canopy itself (core-daemon's `core.workspace.externalProviderPresence.get`, CAN-9912), so a user who never
 * ran Claude Code or Codex on their own is not nudged toward an empty scan.
 */

type ProviderPresence = Record<ExternalProjectProvider, boolean>;

/**
 * core-daemon reads the provider stores and memoizes the probe; Electron main
 * only asks. An unanswered probe is no evidence, so the invite stays down.
 */
export async function readProviderPresenceByProvider(): Promise<ProviderPresence> {
  return (await readExternalProviderPresenceInDaemon()).providers;
}

export async function hasAnyProviderStore(): Promise<boolean> {
  return (await readExternalProviderPresenceInDaemon()).providerStoresPresent;
}

export async function readExternalProjectImportInvite(): Promise<ExternalProjectImportInviteState> {
  // The ledger is a small local file; consult it before the (memoized)
  // presence probe so a retired invite decides without any provider I/O.
  const ledger = await readExternalProjectImportLedger();
  const retired =
    ledger.inviteShownAt !== null ||
    ledger.lastScanAt !== null ||
    Object.keys(ledger.imports).length > 0;
  // A retired invite never probes: entry points that need presence for
  // their own gate ask through `external-projects:provider-presence`.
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
    // Retire before answering so a second window asking at the same moment
    // already sees a retired invite; the renderer's acknowledgement is then
    // a harmless repeat. Strictly once per install, not once per window.
    await markExternalProjectInviteShown().catch(() => undefined);
  }
  return { show: onboarded, providerStoresPresent };
}
