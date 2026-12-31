import type { NoticeIntent } from '../primitives/Notice';

export const SUCCESS_TOAST_LIFETIME_MS = 6_000;

export const INFO_TOAST_LIFETIME_MS = 8_000;

export const OPEN_TARGET_TOAST_LIFETIME_MS = 15_000;

export const HELD_TOAST_LIFETIME_MS = 60_000;

export function toastStackLifetimeMs(
  intent: NoticeIntent,
  defaultMs: number,
  holdMs?: number,
): number {
  if (intent === 'destructive' || intent === 'attention') return 0;
  if (holdMs !== undefined) return holdMs;
  if (intent === 'positive') return SUCCESS_TOAST_LIFETIME_MS;
  return defaultMs;
}
