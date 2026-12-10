// ---------------------------------------------------------------------------
// The note a Slack thread follow-up (CAN-7832) is sent with. A follow-up is a
// message in the thread that didn't mention the bot, so the Orchestrator
// first decides whether it is meant for it, and answers with exactly the
// no-reply marker when it isn't. The note travels with the text, so a desktop
// that predates the follow-up guidance still gets the instruction.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  SLACK_FOLLOW_UP_NOTE_PREFIX,
  SLACK_NO_REPLY_MARKER,
} from '@canopy/protocol/remote-control/channels';

/** The note that starts every follow-up's text. */
export const SLACK_FOLLOW_UP_NOTE =
  `${SLACK_FOLLOW_UP_NOTE_PREFIX} they wrote in the thread after your last reply, without mentioning you. Decide first whether it continues your conversation with them, or whether they're talking to someone else in the thread. You only see their messages, not other people's. Answer if it's for you, a question about your reply, or something you can help with. If it's for someone else, or doesn't need an answer (like thanks), reply with exactly ` +
  SLACK_NO_REPLY_MARKER +
  ' and nothing else. When unsure, stay quiet.]';

/** The text a follow-up is sent with: the note, a blank line, their text. */
export function slackFollowUpText(text: string): string {
  return `${SLACK_FOLLOW_UP_NOTE}\n\n${text}`;
}
