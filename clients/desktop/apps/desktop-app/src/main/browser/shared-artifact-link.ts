import { setTimeout as delay } from 'node:timers/promises';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { parseSharedArtifactShareUrl } from '@canopy/protocol/shared-artifacts';
import { mintAuthenticatedCloudPageUrl } from '../canopy-cloud/authenticated-cloud-page';
import { getCanopyCloudBaseUrl } from '../canopy-cloud/config';
import { loadCanopyCloudAccount } from '../lib/canopy-cloud-account-store';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { openExternalGuarded } from '../lib/open-external';
import { readPreferencesFile } from '../lib/preferences-store';
import { normalizeSafeExternalBrowserUrl } from './browser-url-policy';
import { getDefaultBrowserRegistrationService } from './default-browser-registration';

const SIGN_IN_WAIT_MS = 4_000;

async function isThisAppTheDefaultBrowser(): Promise<boolean> {
  const [preferences, registration] = await Promise.all([
    readPreferencesFile(),
    getDefaultBrowserRegistrationService().refresh(),
  ]);
  return (
    preferences.useAsSystemDefaultBrowser === true || registration.registered
  );
}

async function requestSignedInUrl(path: string): Promise<string | null> {
  const account = await loadCanopyCloudAccount();
  if (account === null || isGuestAccount(account)) return null;
  if (await isThisAppTheDefaultBrowser()) return null;
  const signedInUrl = await mintAuthenticatedCloudPageUrl(path);
  if (signedInUrl === null)
    logMainProcessWarn(
      'No sign-in link was made for the shared artifact, so it opens signed out',
    );
  return signedInUrl;
}

async function mintSignedInUrl(url: string): Promise<string | null> {
  try {
    const link = parseSharedArtifactShareUrl(url, getCanopyCloudBaseUrl());
    if (link === null) return null;
    const signedInUrl = await Promise.race([
      requestSignedInUrl(link.path),
      delay(SIGN_IN_WAIT_MS, undefined, { ref: false }),
    ]);
    if (signedInUrl !== undefined) return signedInUrl;
    logMainProcessWarn(
      'Signing in the shared artifact link took too long, so it opens signed out',
    );
    return null;
  } catch (error) {
    logMainProcessError(
      'Could not sign in the shared artifact link, so it opens signed out',
      error,
    );
    return null;
  }
}

export async function openSharedArtifactSignedIn(
  rawUrl: string,
): Promise<boolean> {
  const url = normalizeSafeExternalBrowserUrl(rawUrl);
  if (url === null) return false;
  const signedInUrl = await mintSignedInUrl(url);
  if (signedInUrl === null) return false;
  try {
    await openExternalGuarded(signedInUrl);
    return true;
  } catch {
    logMainProcessWarn(
      'The signed-in shared artifact link did not open, so it opens signed out',
    );
    return false;
  }
}
