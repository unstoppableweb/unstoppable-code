import {
  DISCORD_CONVERSATION_READ_PATH,
  DISCORD_CONVERSATION_READ_TIMEOUT_MS,
  discordConversationReadResponseSchema,
} from '@canopy/protocol/messaging-channels/discord-conversation';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

export const DISCORD_CONVERSATION_TEXTS = Object.freeze({
  notAvailable:
    "Earlier Discord messages for this conversation aren't available. Answer from the message and say so.",
  rateLimited:
    "Discord is limiting reads right now. Answer from the message and say you couldn't read earlier messages.",
  failed:
    "Couldn't read earlier Discord messages just now. Answer from the message and say so.",
});

function failureText(error: unknown): string {
  if (!(error instanceof CanopyCloudClientError))
    return DISCORD_CONVERSATION_TEXTS.failed;
  if (error.status === 429) return DISCORD_CONVERSATION_TEXTS.rateLimited;
  if (error.status === 404) return DISCORD_CONVERSATION_TEXTS.notAvailable;
  return DISCORD_CONVERSATION_TEXTS.failed;
}

export function createDiscordConversationReader(): (
  input: { readonly chatId: string; readonly cursor?: string },
  signal?: AbortSignal,
) => Promise<string> {
  return async (input, signal) => {
    const deadline = AbortSignal.timeout(DISCORD_CONVERSATION_READ_TIMEOUT_MS);
    try {
      const raw = await requestCanopyCloudJson<unknown>(
        DISCORD_CONVERSATION_READ_PATH,
        {
          method: 'POST',
          body: JSON.stringify({
            chatId: input.chatId,
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          }),
          signal:
            signal === undefined
              ? deadline
              : AbortSignal.any([signal, deadline]),
          timeoutMs: DISCORD_CONVERSATION_READ_TIMEOUT_MS + 1_000,
        },
      );
      const parsed = discordConversationReadResponseSchema.safeParse(raw);
      if (!parsed.success) return DISCORD_CONVERSATION_TEXTS.failed;
      const { text, cursor } = parsed.data;
      return cursor === null
        ? text
        : `${text}\n\n(Older messages: call conversation.read with cursor "${cursor}".)`;
    } catch (error: unknown) {
      return failureText(error);
    }
  };
}
