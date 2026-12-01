// Browser persistence, subscription, and state transitions for the consent
// cookie.
//
// The server half (`./request-cookie`) answers "what did this request carry?".
// This module answers "what is true in THIS document right now?" — including a
// choice made moments ago that no server render has seen yet.
//
// Deliberately React-free so the plain-function producers
// (`lib/download-conversion.ts` -> `trackMarketingConversion`) can ask the same
// question the components ask, and get the answer SYNCHRONOUSLY. A gate that
// only updated through an effect would leave a window after "Reject optional"
// in which a click still published a conversion.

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

/**
 * The five states the banner and dialog render from.
 *
 * `saving` and `reloading` are real states even though `document.cookie` is
 * synchronous: the read-back verification and the reload both happen after the
 * visitor's click, and a control that silently did nothing for either of them
 * would be indistinguishable from a broken button.
 */
export type ConsentStatus =
  | 'undecided'
  | 'saved'
  | 'saving'
  | 'save-error'
  | 'reloading';

export interface CookieConsentSnapshot {
  /** `null` means undecided — both optional categories off. */
  readonly preferences: CookiePreferences | null;
  readonly status: ConsentStatus;
  readonly dialogOpen: boolean;
  /** True once the GTM container bootstrap has been inserted in this document. */
  readonly marketingBootstrapStarted: boolean;
  /**
   * The container is resident but consent no longer covers it — the cookie
   * aged out or was deleted while this document stayed open.
   *
   * A resident third-party container cannot be reliably unloaded in place, so
   * the UI offers a reload without interrupting work in progress.
   */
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
  /** Re-read `document.cookie`; observes expiry and other-tab changes. */
  refreshFromDocument(): void;
  noteMarketingBootstrapStarted(): void;
  isAllowed(integration: IntegrationId): boolean;
}

export interface CookieConsentStoreOptions {
  readonly brandId: string;
  /** The validated snapshot the server render carried, if any. */
  readonly initialPreferences: CookiePreferences | null;
  /** Injected so tests can observe the reload instead of navigating. */
  readonly reload?: () => void;
  readonly now?: () => number;
}

/**
 * How long `savePreferences` waits for its scheduled reload to actually
 * navigate before releasing the `reloading` state. Long enough that a real
 * navigation always wins the race, short enough that a refused one does not
 * leave the controls disabled for a noticeable stretch.
 */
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

/**
 * Host-only, `Path=/`, `SameSite=Lax`, `Secure` on HTTPS, and readable by
 * browser JavaScript — the browser store has to be able to read its own write
 * back to verify it, and the enforcement gates read it on every document.
 *
 * No `Domain` attribute on purpose: a host-only cookie keeps one brand's
 * decision from leaking sideways onto a sibling host.
 */
function writeRawCookie(name: string, value: string, maxAge: number): void {
  document.cookie = `${name}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax${secureAttribute()}`;
}

/**
 * `path` must match the original write exactly or the delete silently no-ops.
 * See the same trap documented on `clearCookie` in `marketing-tags/conversions.ts`.
 */
function deleteRawCookie(name: string, path: string): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${name}=; Path=${path}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax${secureAttribute()}`;
  } catch {
    // Housekeeping only: deleting a cookie stops no producer, so a jar that
    // refuses the write (a sandboxed iframe without `allow-same-origin`, a
    // storage-blocked embed) must not throw out of the caller's click handler
    // AFTER the decision itself was already written and verified.
  }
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

/**
 * The stable snapshot a hydrating render reads.
 *
 * Derived purely from the value the server already validated, so the first
 * client render matches the server markup exactly. It is NOT used to enable
 * any integration: enforcement reads the live store, which has reconciled the
 * real browser cookie first.
 */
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
      // An inaccessible cookie jar (a sandboxed frame, storage blocked) is not
      // a decision.
      return null;
    }
  }

  // Reconcile against the real cookie jar immediately. The server snapshot can
  // already be stale — another tab may have saved a choice, or the value may
  // have aged out between the render and this script running — and the stale
  // half must never be the one an integration is enabled from.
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

  /**
   * The preferences an integration may actually be started from, RIGHT NOW.
   *
   * Expiry is re-checked at the point of publication rather than only when the
   * cookie was last read. `refreshFromDocument()` observes expiry on page
   * activation, but a document that simply stays open crosses retention
   * without any activation event, and the next conversion push would otherwise
   * still be published against a decision that has aged out.
   *
   * The rendered state deliberately keeps the stale value: it is
   * `refreshFromDocument()` that turns an expiry into the visible
   * "reload to stop marketing tracking" affordance, and flipping the banner
   * back mid-click would be a worse answer than quietly refusing to publish.
   */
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
    // Deferred one turn so subscribers can paint the enforcement state before
    // navigation. Only a direct save uses this path, after the dialog warned
    // the visitor that committing the change will reload the page.
    window.setTimeout((): void => {
      try {
        reload();
      } catch {
        // The watchdog below restores an actionable retry state.
      }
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
      // A previous failure is history the moment the visitor reopens; the
      // error line belongs to the attempt, not to the dialog.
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
        // Read back through the SAME strict parser the enforcement gates use.
        // A cookie jar that silently dropped the write (storage disabled, a
        // quota refusal) must not be reported as a successful rejection, and
        // must never trigger a reload that would re-read the OLD accepted
        // value on the next document.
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

      // Reload only when a container is actually resident. A first-time
      // rejection, and any change that only touches recordings, cost nothing.
      const reloadRequired =
        marketingBootstrapStarted && verified.marketing !== true;

      preferences = verified;
      marketingShutdownRequired = false;
      // Housekeeping for markers this application owns. The producers are
      // stopped by their own adapters; deleting a cookie stops nothing.
      clearDeniedCookies();
      status = reloadRequired ? 'reloading' : 'saved';
      dialogOpen = reloadRequired ? dialogOpen : false;
      // Synchronous: by the time this returns, `isMarketingAllowedNow()` and
      // every subscriber already report the new choice.
      publish();

      if (reloadRequired) scheduleMarketingShutdownReload();

      return { ok: true, reloadRequired };
    },

    refreshFromDocument(): void {
      if (typeof document === 'undefined') return;
      // A save in flight owns the state; re-reading mid-transition would
      // clobber `saving`/`reloading` with a stale verdict.
      if (status === 'saving' || status === 'reloading') return;

      const next = readDocumentPreferences();
      const nextShutdownRequired =
        marketingBootstrapStarted && next?.marketing !== true;
      // `sameConsentChoices` deliberately ignores the timestamp, so the
      // timestamp has to be compared separately: another tab re-saving the
      // SAME choices refreshes the cookie's `updatedAt`, and without adopting
      // it this document keeps an ageing copy. Once that retained value
      // crosses retention, `effectivePreferences()` reports undecided forever
      // and this very short-circuit prevents recovery, because the choices
      // still compare equal.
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

/**
 * One store per DOCUMENT, never per request.
 *
 * Module state on the server would be shared across concurrent requests and
 * could hand one visitor another visitor's consent, so the server branch
 * returns a throwaway instance and stores nothing.
 */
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

/** Test seam. Never call this from application code. */
export function resetCookieConsentStore(
  replacement: CookieConsentStore | null = null,
): void {
  browserStore = replacement;
}

/**
 * THE synchronous gate for plain-function marketing producers.
 *
 * Fails closed: before the provider mounts, and in any document with no store,
 * marketing is not allowed.
 */
export function isMarketingAllowedNow(): boolean {
  return browserStore === null ? false : browserStore.isAllowed('gtm');
}

/** Same question for session recordings, for symmetry at non-React call sites. */
export function areSessionRecordingsAllowedNow(): boolean {
  return browserStore === null
    ? false
    : browserStore.isAllowed('sessionReplay');
}

/**
 * Whether product actions (feature usage, Datadog's automatic click actions)
 * may send right now. Fails closed with no store. Operational, error and
 * performance actions are not consent gated and never ask this.
 */
export function areProductActionsAllowedNow(): boolean {
  return browserStore === null
    ? false
    : browserStore.isAllowed('productActions');
}
