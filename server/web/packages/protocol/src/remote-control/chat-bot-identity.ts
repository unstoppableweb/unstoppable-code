import { z } from 'zod';
import {
  BotAgentGlyphSchema,
  BotIdSchema,
  BotNameSchema,
} from '../canopy-core/core/bots/record';

export const REMOTE_BOT_IMAGE_URL_MAX_LENGTH = 2_048;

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

export const RemoteChatBotIdentitySchema = z.object({
  botId: BotIdSchema,
  name: BotNameSchema,
  glyph: BotAgentGlyphSchema,
  imageUrl: RemoteBotImageUrlSchema.optional(),
});
export type RemoteChatBotIdentity = z.infer<typeof RemoteChatBotIdentitySchema>;

export const REMOTE_CHAT_BOT_IDENTITY_FIELD = 'bot';

export const PhoneOrchestratorIdentitySchema = z.object({
  name: BotNameSchema.optional(),
  glyph: BotAgentGlyphSchema.optional(),
  imageUrl: RemoteBotImageUrlSchema.optional(),
});
export type PhoneOrchestratorIdentity = z.infer<
  typeof PhoneOrchestratorIdentitySchema
>;

export const PhoneCustomBotSchema = z.object({
  botId: BotIdSchema,
  primaryChatId: z.string().min(1).nullable(),
  name: BotNameSchema,
  glyph: BotAgentGlyphSchema.optional(),
  imageUrl: RemoteBotImageUrlSchema.optional(),
});
export type PhoneCustomBot = z.infer<typeof PhoneCustomBotSchema>;
