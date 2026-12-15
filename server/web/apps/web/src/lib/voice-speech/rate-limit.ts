import { createSharedArtifactConcurrencyLimiter } from '@/lib/shared-artifacts/rate-limit';

/**
 * Per-account bounds on cloud speech (`core.voice.speech.synthesize`). Both
 * hold per pod, like the limiters they follow, so they are approximate with
 * several pods; they bound gateway spend, which the account pays for anyway.
 */

/**
 * Requests one account holds at once. A desktop session keeps two phrases in
 * flight, so this leaves room for a second concurrent session.
 */
export const VOICE_SPEECH_IN_FLIGHT_PER_USER = 4;

/**
 * Characters one account may send per hour. A long read aloud is about
 * 10,000; a busy hour of calls stays well under this.
 */
export const VOICE_SPEECH_CHARACTERS_PER_HOUR = 120_000;

export const voiceSpeechInFlightLimiter =
  createSharedArtifactConcurrencyLimiter({
    limit: VOICE_SPEECH_IN_FLIGHT_PER_USER,
  });

export interface CharacterBudgetLimiter {
  /**
   * Reserves `amount` for `key`, or answers the seconds to wait when the
   * window cannot hold it. Reserved characters are never returned: the cap
   * bounds gateway spend, which a failed call may still have incurred.
   */
  reserve(
    key: string,
    amount: number,
    now?: number,
  ): { ok: true } | { ok: false; retryAfterSeconds: number };
  reset(): void;
}

export function createCharacterBudgetLimiter(options: {
  readonly limit: number;
  readonly windowMs: number;
  readonly maxKeys: number;
}): CharacterBudgetLimiter {
  // Insertion order is start order: a renewed window is re-inserted.
  const windows = new Map<string, { start: number; used: number }>();
  const retryAfterSeconds = (start: number, now: number): number =>
    Math.max(1, Math.ceil((start + options.windowMs - now) / 1000));
  function evictExpired(now: number): void {
    for (const [key, window] of windows) {
      if (now - window.start >= options.windowMs) windows.delete(key);
    }
  }
  return {
    reserve(key, amount, now = Date.now()) {
      let window = windows.get(key);
      if (window === undefined || now - window.start >= options.windowMs) {
        if (window !== undefined) windows.delete(key);
        if (windows.size >= options.maxKeys) evictExpired(now);
        // Still full of live windows: refuse rather than drop one, which
        // would reset that account's budget.
        if (windows.size >= options.maxKeys) {
          const oldest = windows.values().next().value;
          return {
            ok: false,
            retryAfterSeconds:
              oldest === undefined ? 1 : retryAfterSeconds(oldest.start, now),
          };
        }
        window = { start: now, used: 0 };
        windows.set(key, window);
      }
      if (window.used + amount > options.limit) {
        return {
          ok: false,
          retryAfterSeconds: retryAfterSeconds(window.start, now),
        };
      }
      window.used += amount;
      return { ok: true };
    },
    reset() {
      windows.clear();
    },
  };
}

export const voiceSpeechCharacterLimiter = createCharacterBudgetLimiter({
  limit: VOICE_SPEECH_CHARACTERS_PER_HOUR,
  windowMs: 60 * 60 * 1000,
  maxKeys: 10_000,
});
