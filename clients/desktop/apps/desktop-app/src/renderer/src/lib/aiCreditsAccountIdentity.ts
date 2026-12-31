import type {
  CreditsAccountIdentity,
  CreditsAccountIdentityReader,
} from '@canopy/app-state/billing/credits';
import { cloudAccountIdentityKey } from '@canopy/desktop-shared/lib/guest-account';
import type { CanopyCloudAccountPublicState } from '@canopy/desktop-shared/types';

export function creditsAccountIdentity(
  account: CanopyCloudAccountPublicState,
): CreditsAccountIdentity {
  if (account.read !== undefined && account.read !== 'ok') {
    return { kind: 'unreadable' };
  }
  const key = cloudAccountIdentityKey(account);
  return key === null ? { kind: 'signed-out' } : { kind: 'account', key };
}

export function desktopCreditsAccountIdentityReader(): CreditsAccountIdentityReader | null {
  const loadAccount = window.api?.loadCanopyCloudAccount;
  if (typeof loadAccount !== 'function') return null;
  return (): Promise<CreditsAccountIdentity> =>
    loadAccount().then(creditsAccountIdentity);
}
