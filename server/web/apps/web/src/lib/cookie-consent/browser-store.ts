import {
  COOKIE_CONSENT_MAX_AGE_SECONDS,
  type IntegrationId,
} from '@/lib/cookie-consent/config';
import {
  cookiePreferencesName,
  createCookiePreferences,
  deniedIntegrationCookies,
  isCookiePreferencesExpired,
  isIntegrationAllowed,
  parseCookiePreferences,
  sameConsentChoices,
  serializeCookiePreferences,
  type ConsentChoices,
  type CookiePreferences,
} from '@/lib/cookie-consent/preferences';

export type ConsentStatus =
  | 'undecided'
  | 'saved'
  | 'saving'
  | 'save-error'
  | 'reloading';

export interface CookieConsentSnapshot {
  readonly preferences: CookiePreferences | null;
  readonly status: ConsentStatus;
  readonly dialogOpen: boolean;
  readonly marketingBootstrapStarted: boolean;
  readonly marketingShutdownRequired: boolean;
}

export type SavePreferencesResult =
  | { ok: true; reloadRequired: boolean }
  | { ok: false };

export interface CookieConsentStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): CookieConsentSnapshot;
  openPreferences(): void;
  closePreferences(): void;
  savePreferences(choices: ConsentChoices): SavePreferencesResult;
  refreshFromDocument(): void;
  noteMarketingBootstrapStarted(): void;
  isAllowed(integration: IntegrationId): boolean;
}

export interface CookieConsentStoreOptions {
  readonly brandId: string;
  readonly initialPreferences: CookiePreferences | null;
  readonly reload?: () => void;
  readonly now?: () => number;
}

const RELOAD_WATCHDOG_MS = 2000;

function readRawCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const prefix = `${name}=`;
  for (const entry of document.cookie.split(';')) {
    const trimmed = entry.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }
  return null;
}

function secureAttribute(): string {
  return typeof location !== 'undefined' && location.protocol === 'https:'
    ? '; Secure'
    : '';
}

function writeRawCookie(name: string, value: string, maxAge: number): void {
  document.cookie = `${name}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secureAttribute()}`;
}

function deleteRawCookie(name: string, path: string): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${name}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax${secureAttribute()}`;
  } catch {}
}

function buildSnapshot(
  preferences: CookiePreferences | null,
  status: ConsentStatus,
  dialogOpen: boolean,
  marketingBootstrapStarted: boolean,
  marketingShutdownRequired: boolean,
): CookieConsentSnapshot {
  return Object.freeze({
    preferences,
    status,
    dialogOpen,
    marketingBootstrapStarted,
    marketingShutdownRequired,
  });
}

export function serverCookieConsentSnapshot(
  preferences: CookiePreferences | null,
): CookieConsentSnapshot {
  return buildSnapshot(
    preferences,
    preferences === null ? 'undecided' : 'saved',
    false,
    false,
    false,
  );
}

export function createCookieConsentStore(
  options: CookieConsentStoreOptions,
): CookieConsentStore {
  const cookieName = cookiePreferencesName(options.brandId);
  const now = options.now ?? ((): number => Date.now());
  const reload =
    options.reload ??
    ((): void => {
      if (typeof window !== 'undefined') window.location.reload();
    });
  const listeners = new Set<() => void>();

  function readDocumentPreferences(): CookiePreferences | null {
    try {
      return parseCookiePreferences(readRawCookie(cookieName), now());
    } catch {
      return null;
    }
  }

  let preferences: CookiePreferences | null =
    typeof document === 'undefined'
      ? options.initialPreferences
      : readDocumentPreferences();
  let status: ConsentStatus = preferences === null ? 'undecided' : 'saved';
  let dialogOpen = false;
  let marketingBootstrapStarted = false;
  let marketingShutdownRequired = false;
  let snapshot = buildSnapshot(
    preferences,
    status,
    dialogOpen,
    marketingBootstrapStarted,
    marketingShutdownRequired,
  );

  function effectivePreferences(): CookiePreferences | null {
    if (preferences === null) return null;
    return isCookiePreferencesExpired(preferences, now()) ? null : preferences;
  }

  function publish(): void {
    snapshot = buildSnapshot(
      preferences,
      status,
      dialogOpen,
      marketingBootstrapStarted,
      marketingShutdownRequired,
    );
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function clearDeniedCookies(): void {
    for (const cookie of deniedIntegrationCookies(preferences)) {
      deleteRawCookie(cookie.name, cookie.path);
    }
  }

  function scheduleMarketingShutdownReload(): void {
    if (typeof window === 'undefined') return;
    window.setTimeout((): void => {
      try {
        reload();
      } catch {}
    }, 0);
    window.setTimeout((): void => {
      if (status !== 'reloading') return;
      marketingShutdownRequired =
        marketingBootstrapStarted && preferences?.marketing !== true;
      status = preferences === null ? 'undecided' : 'saved';
      publish();
    }, RELOAD_WATCHDOG_MS);
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },

    getSnapshot(): CookieConsentSnapshot {
      return snapshot;
    },

    openPreferences(): void {
      if (dialogOpen) return;
      dialogOpen = true;
      if (status === 'save-error') {
        status = preferences === null ? 'undecided' : 'saved';
      }
      publish();
    },

    closePreferences(): void {
      if (!dialogOpen) return;
      dialogOpen = false;
      if (status === 'save-error') {
        status = preferences === null ? 'undecided' : 'saved';
      }
      publish();
    },

    savePreferences(choices: ConsentChoices): SavePreferencesResult {
      if (typeof document === 'undefined') return { ok: false };

      status = 'saving';
      publish();

      const desired = createCookiePreferences(choices, now());
      let verified: CookiePreferences | null = null;
      try {
        writeRawCookie(
          cookieName,
          serializeCookiePreferences(desired),
          COOKIE_CONSENT_MAX_AGE_SECONDS,
        );
        verified = parseCookiePreferences(readRawCookie(cookieName), now());
      } catch {
        verified = null;
      }

      if (
        verified === null ||
        verified.updatedAt !== desired.updatedAt ||
        !sameConsentChoices(verified, desired)
      ) {
        status = 'save-error';
        publish();
        return { ok: false };
      }

      const reloadRequired =
        marketingBootstrapStarted && verified.marketing !== true;

      preferences = verified;
      marketingShutdownRequired = false;
      clearDeniedCookies();
      status = reloadRequired ? 'reloading' : 'saved';
      dialogOpen = reloadRequired ? dialogOpen : false;
      publish();

      if (reloadRequired) scheduleMarketingShutdownReload();

      return { ok: true, reloadRequired };
    },

    refreshFromDocument(): void {
      if (typeof document === 'undefined') return;
      if (status === 'saving' || status === 'reloading') return;

      const next = readDocumentPreferences();
      const nextShutdownRequired =
        marketingBootstrapStarted && next?.marketing !== true;
      const unchanged =
        next?.updatedAt === preferences?.updatedAt &&
        sameConsentChoices(next, preferences) &&
        nextShutdownRequired === marketingShutdownRequired;
      if (unchanged) return;

      preferences = next;
      marketingShutdownRequired = nextShutdownRequired;
      status = next === null ? 'undecided' : 'saved';
      publish();
    },

    noteMarketingBootstrapStarted(): void {
      if (marketingBootstrapStarted) return;
      marketingBootstrapStarted = true;
      publish();
    },

    isAllowed(integration: IntegrationId): boolean {
      return isIntegrationAllowed(integration, effectivePreferences());
    },
  };
}

let browserStore: CookieConsentStore | null = null;

export function ensureCookieConsentStore(
  brandId: string,
  initialPreferences: CookiePreferences | null,
): CookieConsentStore {
  if (typeof document === 'undefined') {
    return createCookieConsentStore({ brandId, initialPreferences });
  }
  if (browserStore === null) {
    browserStore = createCookieConsentStore({ brandId, initialPreferences });
  }
  return browserStore;
}

export function resetCookieConsentStore(
  replacement: CookieConsentStore | null = null,
): void {
  browserStore = replacement;
}

export function isMarketingAllowedNow(): boolean {
  return browserStore === null ? false : browserStore.isAllowed('gtm');
}

export function areSessionRecordingsAllowedNow(): boolean {
  return browserStore === null
    ? false
    : browserStore.isAllowed('sessionReplay');
}

export function areProductActionsAllowedNow(): boolean {
  return browserStore === null
    ? false
    : browserStore.isAllowed('productActions');
}
