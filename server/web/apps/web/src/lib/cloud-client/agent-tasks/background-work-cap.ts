/**
 * When the composer warns that a cloud chat's background work is about to
 * stop for lack of user activity (CAN-5280, security B1). Core says when to
 * start (`warnAt`) and when it stops the work (`capExpiresAt`); both are null
 * while a turn holds the work, so no warning shows then.
 */
import type { CloudChatBackgroundWork } from './cloud-background-work-store';

const MINUTE_MS = 60_000;

export interface BackgroundWorkCapWarning {
  readonly capExpiresAtMs: number;
  /** Keep running is offered: Core can move the cap and the viewer may. */
  readonly extendable: boolean;
}

interface CapTimes {
  readonly warnAtMs: number;
  readonly capExpiresAtMs: number;
}

function capTimes(chat: CloudChatBackgroundWork | null): CapTimes | null {
  const work = chat?.cap === true ? chat.work : null;
  if (work === null || work === undefined || work.liveTaskCount === 0)
    return null;
  if (work.warnAt === null || work.capExpiresAt === null) return null;
  const warnAtMs = Date.parse(work.warnAt);
  const capExpiresAtMs = Date.parse(work.capExpiresAt);
  if (!Number.isFinite(warnAtMs) || !Number.isFinite(capExpiresAtMs))
    return null;
  return { warnAtMs, capExpiresAtMs };
}

/** The warning to show at `nowMs`, or null before `warnAt` or without work. */
export function backgroundWorkCapWarning(
  chat: CloudChatBackgroundWork | null,
  nowMs: number,
): BackgroundWorkCapWarning | null {
  const times = capTimes(chat);
  if (times === null || nowMs < times.warnAtMs) return null;
  return {
    capExpiresAtMs: times.capExpiresAtMs,
    extendable: chat?.work?.extendable === true && chat.canExtend,
  };
}

/**
 * Milliseconds until the warning next changes: its start at `warnAt`, then
 * each minute its countdown drops. Null when nothing is counting down.
 */
export function backgroundWorkCapNextChangeMs(
  chat: CloudChatBackgroundWork | null,
  nowMs: number,
): number | null {
  const times = capTimes(chat);
  if (times === null) return null;
  if (nowMs < times.warnAtMs) return times.warnAtMs - nowMs;
  const remaining = times.capExpiresAtMs - nowMs;
  if (remaining <= MINUTE_MS) return null;
  const sinceBoundary = remaining % MINUTE_MS;
  return sinceBoundary === 0 ? MINUTE_MS : sinceBoundary;
}
