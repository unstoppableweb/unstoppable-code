/**
 * Client-side snooze + shown-guard for the mobile-app interstitial (CAN-1939).
 *
 * Two independent pieces of state, deliberately in two different stores:
 *
 * - **Snooze** (`localStorage`): an ISO deadline written when the visitor taps
 *   "Not now". It must outlive the tab, otherwise a dismissal would be undone
 *   by the next cold load.
 * - **Shown guard** (`sessionStorage`): a per-tab marker written the moment the
 *   sheet becomes visible, so a hard reload — or crossing from the root
 *   `AppShell` to the protected-layout `AppShell`, which remounts the
 *   component — does not re-present a prompt the visitor already saw.
 *
 * Everything here is best-effort and defensive, mirroring
 * `components/remote-control/remote-control-selection-persistence.ts`: storage access is
 * wrapped in `try/catch` (private mode / sandboxed iframes can throw), reads
 * validate the decoded shape before trusting it, and every failure degrades to
 * "not snoozed / not shown" rather than throwing. Suppressing a promo is the
 * risky direction, so an unreadable store must never suppress.
 *
 * The storage is injectable so the node-environment unit tests can exercise the
 * round trip without a DOM.
 */

/**
 * The minimal `Storage` surface this module needs. `window.localStorage` and
 * `window.sessionStorage` are both structurally assignable to it, and unit
 * tests can pass a small in-memory implementation — avoiding a jsdom dependency
 * or the awkward `Storage` index signature when constructing a fake.
 */
export interface MobileAppPromptStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** `localStorage` key holding the ISO snooze deadline. */
export const MOBILE_APP_PROMPT_SNOOZE_KEY =
  'canopy:mobile-app-prompt:snooze:v1';

/** `sessionStorage` key marking the prompt as already shown in this tab. */
export const MOBILE_APP_PROMPT_SHOWN_KEY = 'canopy:mobile-app-prompt:shown:v1';

/** How long a "Not now" keeps the prompt away: one day. */
export const MOBILE_APP_PROMPT_SNOOZE_MS = 24 * 60 * 60 * 1000;

/**
 * Upper bound on a stored deadline. A value further out than this cannot have
 * come from {@link snoozeMobileAppPrompt} at the current clock, so it is either
 * a corrupt write or the leftover of a device whose clock was badly skewed.
 * Treating it as *not* snoozed keeps a single bad write from suppressing the
 * prompt forever; the next dismissal simply rewrites a sane deadline.
 */
const MAX_SNOOZE_HORIZON_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Resolve the real browser store, or `null` when unavailable (SSR, private
 * mode, disabled storage). Used as the default argument for the helpers below;
 * tests override it with an in-memory storage.
 */
function browserStorage(
  kind: 'local' | 'session',
): MobileAppPromptStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    // Accessing storage can throw in sandboxed iframes / hardened privacy
    // modes. The prompt is a nicety, so degrade silently.
    return null;
  }
}

interface PersistedSnooze {
  /** ISO-8601 timestamp; the prompt stays hidden until this moment. */
  until: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Decode a persisted snooze payload, or `null` for malformed JSON, an
 * unexpected shape, or an unparseable date. Pure and DOM-free so the validation
 * is unit-testable directly.
 */
function parsePersistedSnooze(raw: string): PersistedSnooze | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(decoded)) return null;
  const until = decoded.until;
  if (typeof until !== 'string' || until.length === 0) return null;
  if (Number.isNaN(Date.parse(until))) return null;
  return { until };
}

/**
 * Whether the interstitial is currently snoozed.
 *
 * Returns `false` — i.e. "show it" — for every failure mode: no storage, a
 * throwing store, malformed JSON, an unparseable date, an elapsed deadline, or
 * a deadline beyond {@link MAX_SNOOZE_HORIZON_MS}.
 */
export function isMobileAppPromptSnoozed(
  storage: MobileAppPromptStorage | null = browserStorage('local'),
  now: number = Date.now(),
): boolean {
  if (!storage) return false;
  let raw: string | null;
  try {
    raw = storage.getItem(MOBILE_APP_PROMPT_SNOOZE_KEY);
  } catch {
    return false;
  }
  if (!raw) return false;
  const parsed = parsePersistedSnooze(raw);
  if (!parsed) return false;
  const until = Date.parse(parsed.until);
  if (until <= now) return false;
  // Clock skew / corrupt write guard — see MAX_SNOOZE_HORIZON_MS.
  if (until > now + MAX_SNOOZE_HORIZON_MS) return false;
  return true;
}

/**
 * Record a dismissal: hide the interstitial for
 * {@link MOBILE_APP_PROMPT_SNOOZE_MS}. Storage failures are swallowed — the
 * worst case is that the prompt reappears on the next visit.
 */
export function snoozeMobileAppPrompt(
  storage: MobileAppPromptStorage | null = browserStorage('local'),
  now: number = Date.now(),
): void {
  if (!storage) return;
  const payload: PersistedSnooze = {
    until: new Date(now + MOBILE_APP_PROMPT_SNOOZE_MS).toISOString(),
  };
  try {
    storage.setItem(MOBILE_APP_PROMPT_SNOOZE_KEY, JSON.stringify(payload));
  } catch {
    // Quota / disabled-storage failures are non-fatal.
  }
}

/** Whether the interstitial has already been presented in this tab/session. */
export function hasShownMobileAppPrompt(
  storage: MobileAppPromptStorage | null = browserStorage('session'),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(MOBILE_APP_PROMPT_SHOWN_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Mark the interstitial as presented for this tab/session. Called when the
 * sheet actually becomes visible, not when it is merely eligible, so an
 * unmount before the arming delay elapses does not burn the one showing.
 */
export function markMobileAppPromptShown(
  storage: MobileAppPromptStorage | null = browserStorage('session'),
): void {
  if (!storage) return;
  try {
    storage.setItem(MOBILE_APP_PROMPT_SHOWN_KEY, '1');
  } catch {
    // Non-fatal: the guard degrades to "may show again this session".
  }
}
