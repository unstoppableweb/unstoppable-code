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
  readonly decided: boolean;
  readonly marketingBootstrapStarted: boolean;
  readonly marketingShutdownRequired: boolean;
  readonly hasGatedIntegrations: boolean;
  readonly sessionReplayConfigured: boolean;
  readonly marketingConfigured: boolean;
  readonly dataChoicesPending: boolean;
  setDataChoicesPending(pending: boolean): void;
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
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function useCookieConsent(): CookieConsentContextValue {
  return useContext(CookieConsentContext);
}

export interface CookieConsentProviderProps {
  readonly brandId: string;
  readonly initialPreferences: CookiePreferences | null;
  readonly hasGatedIntegrations: boolean;
  readonly sessionReplayConfigured?: boolean;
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
