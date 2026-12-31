import { useCallback, useEffect, useState } from 'react';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import type {
  CanopyCloudAccountPublicState,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import {
  isMobileAppPromoEligibleAccount,
  resolveMobileAppPromo,
  type MobileAppPromoState,
} from '@/lib/mobile-app-promo';
import { getBrandMobileApps } from '@/lib/brand';
import { holdsStoredPreferences } from '@/components/settings/stored-preference-reads';
import { subscribePreferencesUpdated } from '@/lib/preferences-events';
import { isMobileAppPromptPreviewEnabled } from '@/components/sidebar/mobile-app-prompt-preview-flag';
import { useMobileActivation } from './useMobileActivation';

const MOBILE_APP_PROMO_DISMISSED_EVENT = 'canopy:mobile-app-promo-dismissed';

function dismissedFromStoredPreferences(
  prefs: Partial<PreferencesData>,
): boolean | null {
  if (!holdsStoredPreferences(prefs)) return null;
  return (
    prefs.mobileInstallCueDismissed === true ||
    prefs.mobileInstallCueSnoozedUntil !== undefined
  );
}

const LEGACY_SNOOZE_FOREVER = '9999-12-31T23:59:59.999Z';

export interface UseMobileAppPromoResult extends MobileAppPromoState {
  dismiss: () => void;
}

export function useMobileAppPromo(): UseMobileAppPromoResult {
  const [account, setAccount] = useState<CanopyCloudAccountPublicState | null>(
    null,
  );
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  const brandDeclaresMobileApps = getBrandMobileApps() !== null;
  const { activated, resolved: activationResolved } = useMobileActivation({
    enabled:
      brandDeclaresMobileApps &&
      dismissed === false &&
      isMobileAppPromoEligibleAccount(account),
  });

  useEffect(() => {
    if (!brandDeclaresMobileApps) {
      return;
    }
    let cancelled = false;
    let readVersion = 0;
    const reload = (): void => {
      const version = ++readVersion;
      setAccount(null);
      const loadAccount = window.api?.loadCanopyCloudAccount;
      if (typeof loadAccount === 'function') {
        void loadAccount()
          .then((next) => {
            if (cancelled || version !== readVersion) return;
            setAccount(next);
          })
          .catch(() => {
            if (cancelled || version !== readVersion) return;
            setAccount(null);
          });
      }
    };
    reload();
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    return (): void => {
      cancelled = true;
      window.removeEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, reload);
    };
  }, [brandDeclaresMobileApps]);

  useEffect(() => {
    if (!brandDeclaresMobileApps) {
      return;
    }
    let cancelled = false;
    const loadPreferences = window.api?.loadPreferences;
    if (typeof loadPreferences !== 'function') {
      setDismissed(false);
      return;
    }
    const apply = (prefs: Partial<PreferencesData>): void => {
      const next = dismissedFromStoredPreferences(prefs);
      if (next === null) return;
      setDismissed((previous) => (previous === true ? true : next));
    };
    let unresolved = true;
    const read = (): void => {
      void loadPreferences()
        .then((prefs) => {
          if (cancelled) return;
          if (holdsStoredPreferences(prefs)) unresolved = false;
          apply(prefs);
        })
        .catch(() => {});
    };
    read();
    const onFocus = (): void => {
      if (unresolved) read();
    };
    window.addEventListener('focus', onFocus);
    const unsubscribe = subscribePreferencesUpdated(apply);
    return (): void => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      unsubscribe();
    };
  }, [brandDeclaresMobileApps]);

  useEffect(() => {
    const syncDismissed = (): void => {
      setDismissed(true);
    };
    window.addEventListener(MOBILE_APP_PROMO_DISMISSED_EVENT, syncDismissed);
    return (): void => {
      window.removeEventListener(
        MOBILE_APP_PROMO_DISMISSED_EVENT,
        syncDismissed,
      );
    };
  }, []);

  const [dismissedInSession, setDismissedInSession] = useState(false);
  const dismiss = useCallback((): void => {
    setDismissedInSession(true);
    if (isMobileAppPromptPreviewEnabled()) return;
    setDismissed(true);
    window.dispatchEvent(new Event(MOBILE_APP_PROMO_DISMISSED_EVENT));
    const savePreferences = window.api?.savePreferences;
    if (typeof savePreferences === 'function') {
      void savePreferences({
        mobileInstallCueDismissed: true,
        mobileInstallCueSnoozedUntil: LEGACY_SNOOZE_FOREVER,
      }).catch(() => {});
    }
  }, []);

  const resolved = resolveMobileAppPromo({
    account,
    activated,
    activationResolved,
    dismissed,
  });
  if (isMobileAppPromptPreviewEnabled()) {
    return {
      ...resolved,
      showPromotional: !dismissedInSession && resolved.links.length > 0,
      dismiss,
    };
  }
  return { ...resolved, dismiss };
}
