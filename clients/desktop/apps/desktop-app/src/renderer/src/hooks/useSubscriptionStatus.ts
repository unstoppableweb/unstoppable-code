import { useCallback, useEffect, useState } from 'react';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { organizationBillingPath } from '@canopy/protocol/billing';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import type { CanopyCloudEntitlementsState } from '@canopy/desktop-shared/types';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useCloudConnectGateStore } from '@/stores/cloudConnectGateStore';
import { GUEST_SIGN_IN_CTA_LABEL } from '@/lib/guest-cta-copy';
import { openSettingsPathOrWeb } from '@/lib/navigation/settings-destinations';

export interface UseSubscriptionStatusResult {
  aiCreditsVisible: boolean;
  openBillingPage: () => void;
  billingManageableOrg: { id: string; name: string } | null;
  openBillingPath: (path: string) => void;
  guestCtaVisible: boolean;
  startFreeTrial: (options?: StartFreeTrialOptions) => void;
}

export interface StartFreeTrialOptions {
  title?: string;
  description?: string;
  toastMessage?: string;
}

export function useSubscriptionStatus(): UseSubscriptionStatusResult {
  const billingEnabled = useFeatureFlagsStore((s) =>
    s.isEnabled(CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key),
  );
  const [signedIn, setSignedIn] = useState(false);
  const [guest, setGuest] = useState(false);
  const [accountResolved, setAccountResolved] = useState(false);
  const [entitlements, setEntitlements] =
    useState<CanopyCloudEntitlementsState | null>(null);

  useEffect(() => {
    let cancelled = false;
    let heldIdentity: string | null | undefined;
    let latest = 0;
    const refresh = (): void => {
      const seq = ++latest;
      const stale = (): boolean => cancelled || seq !== latest;
      let entitlementsApplied = false;
      const applyIdentity = (identity: string | null): void => {
        const changed = heldIdentity !== undefined && heldIdentity !== identity;
        heldIdentity = identity;
        if (!changed || entitlementsApplied) return;
        setEntitlements(null);
      };
      const loadAccount = window.api?.loadCanopyCloudAccount;
      const loadEntitlements = window.api?.loadCanopyCloudEntitlements;
      if (typeof loadAccount === 'function') {
        void loadAccount()
          .then((account) => {
            if (stale()) return;
            if (!isConclusiveAccountRead(account)) {
              if (heldIdentity !== undefined) return;
              setSignedIn(false);
              setAccountResolved(true);
              return;
            }
            const isRealUser =
              account.account != null && !isGuestAccount(account);
            setGuest(isGuestAccount(account));
            setSignedIn(isRealUser);
            setAccountResolved(true);
            applyIdentity(isRealUser ? (account.account?.id ?? null) : null);
          })
          .catch(() => {
            if (stale()) return;
            if (heldIdentity !== undefined) return;
            setSignedIn(false);
            setGuest(false);
            setAccountResolved(true);
          });
      } else {
        setSignedIn(false);
        setGuest(false);
        setAccountResolved(true);
        applyIdentity(null);
      }
      if (typeof loadEntitlements === 'function') {
        void loadEntitlements()
          .then((next) => {
            if (stale()) return;
            if (next.resolved) {
              entitlementsApplied = true;
              setEntitlements(next);
            } else {
              setEntitlements((previous) =>
                previous?.resolved === true ? previous : next,
              );
            }
          })
          .catch(() => {
            if (stale()) return;
          });
      } else {
        setEntitlements(null);
      }
    };
    refresh();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    return (): void => {
      cancelled = true;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refresh);
    };
  }, []);

  const aiCreditsVisible = billingEnabled && signedIn;
  const guestCtaVisible = billingEnabled && accountResolved && !signedIn;

  const startFreeTrial = useCallback(
    (options?: StartFreeTrialOptions): void => {
      useCloudConnectGateStore.getState().requestConnect(
        {
          title: options?.title ?? GUEST_SIGN_IN_CTA_LABEL,
          subtitle: null,
          description: options?.description,
          toastMessage:
            options?.toastMessage ??
            (guest
              ? "You're all set. Your guest work is synced."
              : "You're all set."),
          guestBenefits: guest,
        },
        () => {
          window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
        },
      );
    },
    [guest],
  );

  const openBillingPage = useCallback((): void => {
    const manageableOrg =
      entitlements && entitlements.resolved
        ? entitlements.billingManageableOrg
        : null;
    openBillingDestination(
      manageableOrg ? organizationBillingPath(manageableOrg.id) : '/account',
    );
  }, [entitlements]);

  return {
    aiCreditsVisible,
    openBillingPage,
    billingManageableOrg:
      entitlements && entitlements.resolved
        ? entitlements.billingManageableOrg
        : null,
    openBillingPath: openBillingDestination,
    guestCtaVisible,
    startFreeTrial,
  };
}

function openBillingDestination(path: string): void {
  openSettingsPathOrWeb(path);
}
