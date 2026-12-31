export const CHANNEL_FOLLOW_UP_WINDOW_MS = 24 * 60 * 60_000;

export interface ChannelFollowUpWindow {
  readonly open: boolean | null;
  readonly anchor: Date | null;
}

export function isFollowUpEligible(
  window: ChannelFollowUpWindow,
  eventTime: Date,
): boolean {
  return (
    window.open === true &&
    window.anchor !== null &&
    eventTime.getTime() <= window.anchor.getTime() + CHANNEL_FOLLOW_UP_WINDOW_MS
  );
}
