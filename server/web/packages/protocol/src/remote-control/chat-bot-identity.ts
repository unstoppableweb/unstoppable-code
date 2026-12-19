import { z } from 'zod';
import {
  BotAgentGlyphSchema,
  BotIdSchema,
  BotNameSchema,
} from '../canopy-core/core/bots/record';

/** The longest Bot picture URL a phone is sent, as Slack's `agentImageUrl`. */
export const REMOTE_BOT_IMAGE_URL_MAX_LENGTH = 2_048;

/**
 * Where a Bot's image avatar is stored in its owner's cloud account
 * (`BOT_AVATAR_IMAGE_API_PATH`, the same upload Slack's line uses): an
 * absolute https URL with no user info, so a phone fetches the cloud's
 * normalized PNG, never the image's bytes over the relay or a host path.
 */
export const RemoteBotImageUrlSchema = z
  .string()
  .max(REMOTE_BOT_IMAGE_URL_MAX_LENGTH)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        url.hostname !== '' &&
        url.username === '' &&
        url.password === ''
      );
    } catch {
      return false;
    }
  });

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
 * of up to 128 KB would ride along each time. While a person is signed in on
 * the computer, `imageUrl` carries where the cloud stores that picture
 * instead; a phone that can't load it, or predates it, keeps the default
 * glyph. A renamed Bot or a new glyph shows on the phone's next
 * `chat:get-state`.
 */
export const RemoteChatBotIdentitySchema = z.object({
  botId: BotIdSchema,
  name: BotNameSchema,
  glyph: BotAgentGlyphSchema,
  imageUrl: RemoteBotImageUrlSchema.optional(),
});
export type RemoteChatBotIdentity = z.infer<typeof RemoteChatBotIdentitySchema>;

/** The `chat:get-state` reply field that carries it. */
export const REMOTE_CHAT_BOT_IDENTITY_FIELD = 'bot';

/**
 * The Orchestrator as a phone names and draws it (CAN-10020), as
 * `orchestrator` on a phone's `bots:list` reply beside the Primary chat ID.
 * `name` and `glyph` are the hello's `orchestratorName` and
 * `orchestratorGlyph`; `imageUrl` is where the cloud stores an image avatar,
 * which never rides the hello (that answer can't wait on the upload). The
 * phone reads it after every hello and again when the host pushes
 * `bots:changed`: a registry change, a picture whose upload just finished, or
 * a sign-in change. So a new name, avatar or Reset shows without a reconnect.
 * Each field is absent for the Orchestrator's own label and mark, and the
 * whole object is absent from hosts that predate it, where the hello's
 * fields stand.
 */
export const PhoneOrchestratorIdentitySchema = z.object({
  name: BotNameSchema.optional(),
  glyph: BotAgentGlyphSchema.optional(),
  imageUrl: RemoteBotImageUrlSchema.optional(),
});
export type PhoneOrchestratorIdentity = z.infer<
  typeof PhoneOrchestratorIdentitySchema
>;

/**
 * A custom Bot as a phone's `bots:list` lists it, after the Orchestrator's
 * entry: the custom rows of the desktop's Bots section in its order
 * (`botsSectionRows`: none hidden from the sidebar, deleted or archived),
 * leaving out a Bot still archiving. Each has its Primary chat ID (null
 * while it has none), name, and the glyph and picture URL its chats'
 * identity carries. The phone lists them under Agents and opens a Bot's
 * Primary chat in its Primary scope. Hosts that predate it send the
 * Orchestrator's entry alone.
 */
export const PhoneCustomBotSchema = z.object({
  botId: BotIdSchema,
  primaryChatId: z.string().min(1).nullable(),
  name: BotNameSchema,
  glyph: BotAgentGlyphSchema.optional(),
  imageUrl: RemoteBotImageUrlSchema.optional(),
});
export type PhoneCustomBot = z.infer<typeof PhoneCustomBotSchema>;
