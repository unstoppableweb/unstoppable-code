import { z } from 'zod';
import {
  BotAgentGlyphSchema,
  BotIdSchema,
  BotNameSchema,
} from '../canopy-core/core/bots/record';

/**
 * The Bot a chat belongs to, as a phone shows it (voice mode, chat header):
 * its ID, name and glyph, display only. The Remote Control host adds it as
 * `bot` to a `chat:get-state` reply for an admitted mobile controller, and
 * only for a chat in a Bot's project while the Bots experiment is on; the
 * core never sets it, and browsers and desktops read the Bot registry
 * instead. Absent means no Bot identity, including from hosts that predate
 * it.
 *
 * Never image bytes: an image avatar goes out as the default glyph. The
 * reply is read again on every chat change and Cowork refresh, and an image
 * of up to 128 KB would ride along each time. A renamed Bot or a new glyph
 * shows on the phone's next `chat:get-state`.
 */
export const RemoteChatBotIdentitySchema = z.object({
  botId: BotIdSchema,
  name: BotNameSchema,
  glyph: BotAgentGlyphSchema,
});
export type RemoteChatBotIdentity = z.infer<typeof RemoteChatBotIdentitySchema>;

/** The `chat:get-state` reply field that carries it. */
export const REMOTE_CHAT_BOT_IDENTITY_FIELD = 'bot';
