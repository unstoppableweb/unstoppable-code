import {
  BOT_QUIET_TURN_STAMP,
  readBotSilentTurnStamp,
  type BotQuietTurnStamp,
} from '@canopy/agent-transcript/lib/bot-silence';
import { BOT_CHECK_IN_NOTICE_KIND } from '@canopy/core-runtime/node/bots/work-check-ins';
import type { BotSilentTurnTarget, ReadTurnMessages } from './silent-turn';

/**
 * The quiet rule for check-in turns. A turn the host opened with a
 * check-in (`watcherFired.kind` is `Check-in`) that neither applied a
 * TrackWork change nor was granted a suggestion gets a second, separate stamp
 * on its root terminal event, so the renderer neither marks the chat unread
 * nor notifies. The reply itself is unchanged: not marked silent, not
 * folded, shown in the transcript like any reply. A turn already stamped
 * silent keeps that stamp alone.
 *
 * `reported` is the turn's own record: `false` only when the turn ran with
 * a record and reported nothing; `true` or `null` (unknown) leave the event
 * as it was. Any read failure leaves it as it was too.
 */
export async function stampQuietCheckIn<T extends Record<string, unknown>>(
  event: T,
  target: BotSilentTurnTarget,
  readTurnMessages: ReadTurnMessages,
  reported: boolean | null,
): Promise<T | (T & Record<typeof BOT_QUIET_TURN_STAMP, BotQuietTurnStamp>)> {
  if (reported !== false || readBotSilentTurnStamp(event) !== null)
    return event;
  try {
    const turn = await readTurnMessages(target);
    if (turn?.opening.watcherFired?.kind !== BOT_CHECK_IN_NOTICE_KIND)
      return event;
  } catch {
    return event;
  }
  const stamp: BotQuietTurnStamp = { reason: 'check_in_no_report' };
  return { ...event, [BOT_QUIET_TURN_STAMP]: stamp };
}
