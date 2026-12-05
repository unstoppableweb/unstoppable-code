import {
  DISCORD_CONVERSATION_READ_PATH,
  DISCORD_CONVERSATION_READ_TIMEOUT_MS,
  discordConversationReadResponseSchema,
} from '@canopy/protocol/messaging-channels/discord-conversation';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

// ---------------------------------------------------------------------------
// The desktop's `conversation.read` reader for Discord tabs (CAN-9007): one
// call to the hosted read with the signed-in account's key. The web pins the
// read to this account's own tab and its live link; the answer is parsed
// with the shared contract, and nothing here logs or keeps its content.
// Every failure is one model-visible sentence that holds no content.
// ---------------------------------------------------------------------------

export const DISCORD_CONVERSATION_TEXTS = Object.freeze({
  notAvailable:
    "Earlier Discord messages for this conversation aren't available. Answer from the message and say so.",
  rateLimited:
    "Discord is limiting reads right now. Answer from the message and say you couldn't read earlier messages.",
  failed:
    "Couldn't read earlier Discord messages just now. Answer from the message and say so.",
});

/** The transport; tests inject a fake. */
export type DiscordConversationTransport = (
  pathname: string,
  init: {
    method: 'POST';
    body: string;
    signal: AbortSignal;
    timeoutMs: number;
  },
) => Promise<unknown>;

const defaultTransport: DiscordConversationTransport = (pathname, init) =>
  requestCanopyCloudJson<unknown>(pathname, init);

function failureText(error: unknown): string {
  if (!(error instanceof CanopyCloudClientError))
    return DISCORD_CONVERSATION_TEXTS.failed;
  if (error.status === 429) return DISCORD_CONVERSATION_TEXTS.rateLimited;
  if (error.status === 404) return DISCORD_CONVERSATION_TEXTS.notAvailable;
  return DISCORD_CONVERSATION_TEXTS.failed;
}

/** Reads earlier messages of a Discord tab's conversation. Never rejects. */
export function createDiscordConversationReader(
  transport: DiscordConversationTransport = defaultTransport,
): (
  input: { readonly chatId: string; readonly cursor?: string },
  signal?: AbortSignal,
) => Promise<string> {
  return async (input, signal) => {
    const deadline = AbortSignal.timeout(DISCORD_CONVERSATION_READ_TIMEOUT_MS);
    try {
      const raw = await transport(DISCORD_CONVERSATION_READ_PATH, {
        method: 'POST',
        body: JSON.stringify({
          chatId: input.chatId,
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        }),
        signal:
          signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
        timeoutMs: DISCORD_CONVERSATION_READ_TIMEOUT_MS + 1_000,
      });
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
