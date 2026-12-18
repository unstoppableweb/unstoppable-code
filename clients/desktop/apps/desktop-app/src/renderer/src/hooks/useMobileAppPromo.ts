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

/** Keeps every mounted instance in step when the prompt is closed. */
const MOBILE_APP_PROMO_DISMISSED_EVENT = 'canopy:mobile-app-promo-dismissed';

/**
 * Whether stored preferences say the prompt was closed, or `null` when they
 * can't say: defaults or a recovered copy may predate the dismissal save. A
 * snooze deadline left by the earlier one-day dismissal (or written for an
 * older paired host, see `dismiss`) counts as closed.
 */
function dismissedFromStoredPreferences(
  prefs: Partial<PreferencesData>,
): boolean | null {
  if (!holdsStoredPreferences(prefs)) return null;
  return (
    prefs.mobileInstallCueDismissed === true ||
    prefs.mobileInstallCueSnoozedUntil !== undefined
  );
}

/**
 * The legacy snooze deadline saved beside the dismissal. A paired host that
 * predates `mobileInstallCueDismissed` drops that field on save but keeps
 * this one, and treats a deadline this far out as closed for good.
 */
const LEGACY_SNOOZE_FOREVER = '9999-12-31T23:59:59.999Z';

export interface UseMobileAppPromoResult extends MobileAppPromoState {
  /**
   * Close the promotional prompt for good. The prompt is shown once: after
   * this it never returns, across restarts and updates.
   */
  dismiss: () => void;
}

/**
 * Desktop host for {@link resolveMobileAppPromo}: loads the cloud account and
 * the dismissal preference, subscribes to the live activation probe, and exposes
 * the resolved state plus a dismiss action.
 */
export function useMobileAppPromo(): UseMobileAppPromoResult {
  const [account, setAccount] = useState<CanopyCloudAccountPublicState | null>(
    null,
  );
  // `null` until preferences load, which keeps the prompt hidden meanwhile.
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  // `MobileAppPrompt` mounts in the always-mounted sidebar footer, so without
  // this gate both effects below run at every app start under the
  // default `canopy` brand — where no listing is declared, `links` is empty,
  // and neither surface can ever render. Same argument as the gate inside
  // `useMobileActivation`, one level up: two IPC round trips on the startup
  // path buy nothing. The pure resolver already handles the empty-links case,
  // so leaving the state at its defaults is correct rather than merely cheap.
  const brandDeclaresMobileApps = getBrandMobileApps() !== null;
  // `resolved` is load-bearing, not decorative: `activated` starts `false` and
  // the account load (main-process memory cache) settles well before the
  // activation probe (an HTTPS round trip). Dropping `resolved` would render
  // the prompt during that gap for an already-activated account, so the promo
  // would flash on and then vanish at every app start. A closed prompt never
  // returns, so its probe (which re-runs on every window focus) is skipped.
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
    // A closed prompt stays closed: a slower or older answer never reopens it.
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
        .catch(() => {
          // A failed read can't say the prompt was never closed, so it stays
          // hidden (`null`) until a later read or update can.
        });
    };
    read();
    // A first read the host answered with stand-ins (or not at all) is tried
    // again when the window regains focus, and any confirmed save settles it.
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
    // Closing the dev-only preview hides it for this session and stores
    // nothing, so the real prompt still shows once the preview is off.
    if (isMobileAppPromptPreviewEnabled()) return;
    setDismissed(true);
    window.dispatchEvent(new Event(MOBILE_APP_PROMO_DISMISSED_EVENT));
    const savePreferences = window.api?.savePreferences;
    if (typeof savePreferences === 'function') {
      void savePreferences({
        mobileInstallCueDismissed: true,
        mobileInstallCueSnoozedUntil: LEGACY_SNOOZE_FOREVER,
      }).catch(() => {
        // The in-memory dismissal still applies for this app session; a
        // failed persistence write may let the prompt return after restart.
      });
    }
  }, []);

  const resolved = resolveMobileAppPromo({
    account,
    activated,
    activationResolved,
    dismissed,
  });
  // Dev-only preview: skips the account, activation and stored-dismissal
  // gates; a close hides it for the rest of this session.
  if (isMobileAppPromptPreviewEnabled()) {
    return {
      ...resolved,
      showPromotional: !dismissedInSession && resolved.links.length > 0,
      dismiss,
    };
  }
  return { ...resolved, dismiss };
}
