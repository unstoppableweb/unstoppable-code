export interface MobileAppPromptStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const MOBILE_APP_PROMPT_SNOOZE_KEY =
  'canopy:mobile-app-prompt:snooze:v1';

export const MOBILE_APP_PROMPT_SHOWN_KEY = 'canopy:mobile-app-prompt:shown:v1';

export const MOBILE_APP_PROMPT_SNOOZE_MS = 24 * 60 * 60 * 1000;

const MAX_SNOOZE_HORIZON_MS = 2 * 24 * 60 * 60 * 1000;

function browserStorage(
  kind: 'local' | 'session',
): MobileAppPromptStorage | null {
  if (typeof window === 'undefined') return null;
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

interface PersistedSnooze {
  until: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
  if (until > now + MAX_SNOOZE_HORIZON_MS) return false;
  return true;
}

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
  } catch {}
}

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

export function markMobileAppPromptShown(
  storage: MobileAppPromptStorage | null = browserStorage('session'),
): void {
  if (!storage) return;
  try {
    storage.setItem(MOBILE_APP_PROMPT_SHOWN_KEY, '1');
  } catch {}
}
