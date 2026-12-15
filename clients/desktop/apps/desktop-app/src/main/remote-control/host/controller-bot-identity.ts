import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  REMOTE_CHAT_BOT_IDENTITY_FIELD,
  RemoteChatBotIdentitySchema,
  type HelloResult,
  type RemoteChatBotIdentity,
} from '@canopy/protocol/remote-control';

/**
 * A phone's display-only Bot identity per chat: the Remote Control host
 * adds the chat's Bot (ID, name, glyph) to a `chat:get-state` reply for a
 * mobile controller, so voice mode and the chat header can show who the
 * phone is talking to. The core's reply is never changed for any other
 * controller, and a lookup that fails or finds no Bot leaves the reply as
 * it was: never a failed or delayed reply.
 */

/** Reads the Bot behind a Bot ID from the host's Bots registry snapshot. */
export type ControllerBotIdentityRead = (
  botId: BotId,
) => RemoteChatBotIdentity | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A Bot's identity as the wire bounds it, or undefined for none. */
function readIdentity(
  botId: BotId,
  read: ControllerBotIdentityRead,
): RemoteChatBotIdentity | undefined {
  let identity: RemoteChatBotIdentity | undefined;
  try {
    identity = read(botId);
  } catch {
    return undefined;
  }
  if (identity === undefined) return undefined;
  // Bounded as the wire declares; a record that doesn't fit sends nothing.
  const parsed = RemoteChatBotIdentitySchema.safeParse(identity);
  return parsed.success ? parsed.data : undefined;
}

/** The identity to send, or undefined for no field. */
function identityFor(
  request: unknown,
  read: ControllerBotIdentityRead,
): RemoteChatBotIdentity | undefined {
  if (!isRecord(request) || typeof request.projectId !== 'string')
    return undefined;
  const botId = botIdForProjectId(request.projectId);
  if (botId === null) return undefined;
  return readIdentity(botId, read);
}

/**
 * The Orchestrator's picked avatar for a phone's hello (CAN-10020), from
 * the same read as its chats' identity, so the Bots experiment gate and the
 * image rule apply alike; undefined for the default mark or a failed read,
 * never a failed hello.
 */
export function orchestratorHelloGlyph(
  read: ControllerBotIdentityRead | undefined,
): HelloResult['orchestratorGlyph'] {
  if (read === undefined) return undefined;
  const glyph = readIdentity(APP_ADVISOR_BOT_ID, read)?.glyph;
  return glyph?.kind === 'default' ? undefined : glyph;
}

/**
 * A `chat:get-state` result with the chat's Bot identity, for a mobile
 * controller; any other channel, controller or result passes through.
 */
export function projectControllerBotIdentity(
  channel: string,
  controllerKind: string,
  args: readonly unknown[],
  result: unknown,
  read: ControllerBotIdentityRead | undefined,
): unknown {
  if (
    channel !== IPC_CHANNELS.chatGetState ||
    controllerKind !== 'mobile' ||
    read === undefined ||
    !isRecord(result)
  )
    return result;
  const identity = identityFor(args[0], read);
  if (identity === undefined) return result;
  return { ...result, [REMOTE_CHAT_BOT_IDENTITY_FIELD]: identity };
}
