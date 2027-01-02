export type PlanReviewAuthorKind = 'user' | 'agent' | 'remote';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function formatPlanCommentTime(
  iso: string,
  nowMs: number = Date.now(),
): { relative: string; absolute: string } {
  const date = new Date(iso);
  const ms = date.getTime();
  if (Number.isNaN(ms)) {
    return { relative: '', absolute: iso };
  }
  const absolute = date.toLocaleString();
  const diff = Math.max(0, nowMs - ms);
  if (diff < 45 * SECOND) {
    return { relative: 'just now', absolute };
  }
  if (diff < HOUR) {
    return { relative: `${Math.floor(diff / MINUTE)}m ago`, absolute };
  }
  if (diff < DAY) {
    return { relative: `${Math.floor(diff / HOUR)}h ago`, absolute };
  }
  if (diff < 7 * DAY) {
    return { relative: `${Math.floor(diff / DAY)}d ago`, absolute };
  }
  return {
    relative: date.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    }),
    absolute,
  };
}
