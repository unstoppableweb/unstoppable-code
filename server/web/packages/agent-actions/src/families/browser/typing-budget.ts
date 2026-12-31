const KEYSTROKE_OVERHEAD_MS = 15;

export const BROWSER_TYPING_BUDGET_MAX_MS = 60_000;

export function browserTypingBudgetMs(characters: number, delayMs = 0): number {
  if (!Number.isFinite(characters) || characters <= 0) return 0;
  const delay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
  return Math.ceil(characters) * (delay + KEYSTROKE_OVERHEAD_MS);
}

export interface BrowserTypeTextLimit {
  readonly minDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxLength: number;
}

export const BROWSER_TYPE_TEXT_LIMITS: readonly BrowserTypeTextLimit[] = [
  { minDelayMs: 0, maxDelayMs: 0, maxLength: 4_000 },
  { minDelayMs: 1, maxDelayMs: 5, maxLength: 3_000 },
  { minDelayMs: 6, maxDelayMs: 15, maxLength: 2_000 },
  { minDelayMs: 16, maxDelayMs: 45, maxLength: 1_000 },
  { minDelayMs: 46, maxDelayMs: 105, maxLength: 500 },
  { minDelayMs: 106, maxDelayMs: 285, maxLength: 200 },
  { minDelayMs: 286, maxDelayMs: 500, maxLength: 100 },
];

export function browserTypeTextLimit(delayMs = 0): number {
  return (
    BROWSER_TYPE_TEXT_LIMITS.find(
      (band) => delayMs >= band.minDelayMs && delayMs <= band.maxDelayMs,
    )?.maxLength ?? 0
  );
}
