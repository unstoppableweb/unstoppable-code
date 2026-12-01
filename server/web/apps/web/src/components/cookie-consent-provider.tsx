'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type RefObject,
  type ReactNode,
} from 'react';
import {
  COOKIE_CONSENT_RETENTION_DAYS,
  type IntegrationId,
} from '@/lib/cookie-consent/config';
import type {
  ConsentChoices,
  CookiePreferences,
} from '@/lib/cookie-consent/preferences';
import {
  ensureCookieConsentStore,
  serverCookieConsentSnapshot,
  type ConsentStatus,
  type CookieConsentSnapshot,
  type SavePreferencesResult,
} from '@/lib/cookie-consent/browser-store';

export interface CookieConsentContextValue {
  readonly preferences: CookiePreferences | null;
  readonly status: ConsentStatus;
  readonly dialogOpen: boolean;
  /** The visitor has made an explicit, still-valid choice. */
  readonly decided: boolean;
  readonly marketingBootstrapStarted: boolean;
  readonly marketingShutdownRequired: boolean;
  /**
   * At least one consent-controlled integration is actually configured for
   * this environment and brand.
   *
   * Only the PROMPTING surfaces read this. A visitor is not asked to decide
   * about tracking that cannot run, but the stored decision stays readable and
   * editable either way — `/privacy#cookie-preferences` still works, so a
   * choice made while an integration was configured can be revisited after it
   * is turned off.
   */
  readonly hasGatedIntegrations: boolean;
  /** Datadog session replay can record here (configured, sample rate above 0). */
  readonly sessionReplayConfigured: boolean;
  /** Marketing tags are configured for this environment and brand. */
  readonly marketingConfigured: boolean;
  /**
   * The signed-in "What you share" sheet is showing. The banner stays hidden
   * meanwhile so a visitor is never asked the same thing twice at once.
   */
  readonly dataChoicesPending: boolean;
  setDataChoicesPending(pending: boolean): void;
  /**
   * The sheet was saved in this document. The server's `dataChoicesPending`
   * stays true until the next landing, so a remount after a client navigation
   * must not ask again or hold the banner.
   */
  readonly dataChoicesSaved: boolean;
  markDataChoicesSaved(): void;
  readonly preferencesButtonRef: RefObject<HTMLButtonElement | null>;
  registerPreferencesButton(element: HTMLButtonElement | null): void;
  isAllowed(integration: IntegrationId): boolean;
  openPreferences(): void;
  closePreferences(): void;
  savePreferences(choices: ConsentChoices): SavePreferencesResult;
  noteMarketingBootstrapStarted(): void;
}

function noopSave(): SavePreferencesResult {
  return { ok: false };
}

/**
 * The fallback for a subtree rendered without the provider.
 *
 * Denies everything and persists nothing. A component that forgets the
 * provider therefore loses its integration rather than silently gaining
 * consent, which is the only safe direction for this default to fail in.
 */
const EMPTY_PREFERENCES_BUTTON_REF: RefObject<HTMLButtonElement | null> = {
  current: null,
};

const DENY_ALL: CookieConsentContextValue = Object.freeze({
  preferences: null,
  status: 'undecided',
  dialogOpen: false,
  decided: false,
  marketingBootstrapStarted: false,
  marketingShutdownRequired: false,
  hasGatedIntegrations: false,
  sessionReplayConfigured: false,
  marketingConfigured: false,
  dataChoicesPending: false,
  setDataChoicesPending: (): void => {},
  dataChoicesSaved: false,
  markDataChoicesSaved: (): void => {},
  preferencesButtonRef: EMPTY_PREFERENCES_BUTTON_REF,
  registerPreferencesButton: (): void => {},
  isAllowed: (): boolean => false,
  openPreferences: (): void => {},
  closePreferences: (): void => {},
  savePreferences: noopSave,
  noteMarketingBootstrapStarted: (): void => {},
});

const CookieConsentContext = createContext<CookieConsentContextValue>(DENY_ALL);

const DAY_MS = 24 * 60 * 60 * 1000;
const CONSENT_RETENTION_MS = COOKIE_CONSENT_RETENTION_DAYS * DAY_MS;
// Browsers clamp larger timeout delays. Reschedule in bounded chunks so a
// 180-day decision still gets an expiry callback in a continuously open tab.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function useCookieConsent(): CookieConsentContextValue {
  return useContext(CookieConsentContext);
}

export interface CookieConsentProviderProps {
  /** Scopes the cookie name; one brand's decision never reads another's. */
  readonly brandId: string;
  /**
   * The snapshot the server already validated from the request cookie. Used
   * for the hydrating render only — the store reconciles the live browser
   * cookie before any integration is allowed to start.
   */
  readonly initialPreferences: CookiePreferences | null;
  /**
   * Whether any consent-controlled integration is configured. Resolved on the
   * server from the same configs the initializers receive, so the prompting
   * surfaces never ask about tracking this deployment cannot perform.
   */
  readonly hasGatedIntegrations: boolean;
  /** The root layout's `sessionReplayPossible`. */
  readonly sessionReplayConfigured?: boolean;
  /** Whether the root layout resolved a marketing tags config. */
  readonly marketingConfigured?: boolean;
  readonly children: ReactNode;
}

export function CookieConsentProvider({
  brandId,
  initialPreferences,
  hasGatedIntegrations,
  sessionReplayConfigured = false,
  marketingConfigured = false,
  children,
}: CookieConsentProviderProps): JSX.Element {
  const preferencesButtonRef = useRef<HTMLButtonElement | null>(null);
  const [dataChoicesPending, setDataChoicesPending] = useState(false);
  const [dataChoicesSaved, setDataChoicesSaved] = useState(false);
  const store = useMemo(
    () => ensureCookieConsentStore(brandId, initialPreferences),
    [brandId, initialPreferences],
  );
  const serverSnapshot = useMemo(
    () => serverCookieConsentSnapshot(initialPreferences),
    [initialPreferences],
  );
  const snapshot: CookieConsentSnapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => serverSnapshot,
  );

  useEffect((): (() => void) => {
    const refresh = (): void => {
      store.refreshFromDocument();
    };
    // Reconcile once on mount (the hydrating render read the server snapshot),
    // then on every activation: a cookie can age past retention, be cleared by
    // the browser, or be changed in another tab while this document sits open.
    refresh();
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return (): void => {
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [store]);

  useEffect((): (() => void) | undefined => {
    const updatedAt = snapshot.preferences?.updatedAt;
    if (updatedAt === undefined) return;

    const expiresAt = updatedAt + CONSENT_RETENTION_MS + 1;
    let timer: number | undefined;
    const scheduleExpiryRefresh = (): void => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        store.refreshFromDocument();
        return;
      }
      timer = window.setTimeout(
        scheduleExpiryRefresh,
        Math.min(remaining, MAX_TIMER_DELAY_MS),
      );
    };
    scheduleExpiryRefresh();

    return (): void => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [snapshot.preferences?.updatedAt, store]);

  const value = useMemo<CookieConsentContextValue>(
    () => ({
      preferences: snapshot.preferences,
      status: snapshot.status,
      dialogOpen: snapshot.dialogOpen,
      decided: snapshot.preferences !== null,
      marketingBootstrapStarted: snapshot.marketingBootstrapStarted,
      marketingShutdownRequired: snapshot.marketingShutdownRequired,
      hasGatedIntegrations,
      sessionReplayConfigured,
      marketingConfigured,
      dataChoicesPending,
      setDataChoicesPending,
      dataChoicesSaved,
      markDataChoicesSaved: (): void => setDataChoicesSaved(true),
      preferencesButtonRef,
      registerPreferencesButton: (element: HTMLButtonElement | null): void => {
        preferencesButtonRef.current = element;
      },
      // Resolved through the registry, never by reading a category directly:
      // a producer asks about ITS integration and the registry decides which
      // category governs it. Delegate to the store so every call also checks
      // whether the retained decision has expired since the last render.
      isAllowed: (integration: IntegrationId): boolean =>
        store.isAllowed(integration),
      openPreferences: store.openPreferences,
      closePreferences: store.closePreferences,
      savePreferences: store.savePreferences,
      noteMarketingBootstrapStarted: store.noteMarketingBootstrapStarted,
    }),
    [
      snapshot,
      store,
      hasGatedIntegrations,
      sessionReplayConfigured,
      marketingConfigured,
      dataChoicesPending,
      dataChoicesSaved,
    ],
  );

  return (
    <CookieConsentContext.Provider value={value}>
      {children}
    </CookieConsentContext.Provider>
  );
}
