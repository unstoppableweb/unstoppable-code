import 'server-only';

export const BUSY_NOTICE_WINDOW_MS = 15 * 60_000;

export function toldBusyThisSpell(
  noticesAt: readonly Date[],
  botLastActiveAt: Date | null,
  now: Date,
): boolean {
  const since = Math.max(
    now.getTime() - BUSY_NOTICE_WINDOW_MS,
    botLastActiveAt?.getTime() ?? 0,
  );
  return noticesAt.some((at) => at.getTime() > since);
}
