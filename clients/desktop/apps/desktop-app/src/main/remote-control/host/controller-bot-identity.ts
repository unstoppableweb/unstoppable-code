import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  PhoneCustomBotSchema,
  PhoneOrchestratorIdentitySchema,
  REMOTE_CHAT_BOT_IDENTITY_FIELD,
  RemoteBotImageUrlSchema,
  RemoteChatBotIdentitySchema,
  type HelloResult,
  type PhoneCustomBot,
  type PhoneOrchestratorIdentity,
  type RemoteChatBotIdentity,
} from '@canopy/protocol/remote-control';

/**
 * A phone's display-only Bot identity per chat: the Remote Control host
 * adds the chat's Bot (ID, name, glyph, and its picture's URL) to a
 * `chat:get-state` reply for a mobile controller, so voice mode and the chat
 * header can show who the phone is talking to. The core's reply is never
 * changed for any other controller, and a lookup that fails or finds no Bot
 * leaves the reply as it was: never a failed reply, and never one that waits
 * on a picture's upload.
 */

/** Reads the Bot behind a Bot ID from the host's Bots registry snapshot. */
export type ControllerBotIdentityRead = (
  botId: BotId,
) => RemoteChatBotIdentity | undefined;

/**
 * Where the cloud stores a Bot's image avatar (CAN-10020): undefined without
 * one, signed out, or while its upload runs. Never waits on the upload.
 */
export type ControllerBotImageUrlRead = (
  botId: BotId,
) => Promise<string | undefined>;

/**
 * Reloads the registry the identity read answers from, when it changed on
 * disk: a Bot's edits commit in the core daemon, so main's snapshot only
 * follows them when something reloads it. Never rejects.
 */
export type ControllerBotRegistryRefresh = () => Promise<void>;

/** The reads a phone's Bot identity takes, beside the identity read. */
export interface ControllerBotIdentityExtras {
  readonly imageUrl?: ControllerBotImageUrlRead;
  readonly refresh?: ControllerBotRegistryRefresh;
}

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

/** A Bot picture's URL as the wire bounds it, or undefined for none. */
async function readImageUrl(
  botId: BotId,
  readImage: ControllerBotImageUrlRead | undefined,
): Promise<string | undefined> {
  if (readImage === undefined) return undefined;
  let url: string | undefined;
  try {
    url = await readImage(botId);
  } catch {
    return undefined;
  }
  return url !== undefined && RemoteBotImageUrlSchema.safeParse(url).success
    ? url
    : undefined;
}

/**
 * How long a phone's identity read waits for the registry reload. A slower
 * reload answers from main's last snapshot, as before the reload existed,
 * rather than delay the reply; the reload still finishes for the next read.
 */
const REFRESH_WAIT_MS = 500;

/** Waits for the reload, but never longer than {@link REFRESH_WAIT_MS}. */
async function refreshWithin(
  refresh: ControllerBotRegistryRefresh | undefined,
): Promise<void> {
  if (refresh === undefined) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    refresh().catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, REFRESH_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * A Bot's identity with its picture's URL, from a registry reloaded when it
 * changed, for a Bot the identity read names (so the Bots experiment gate
 * applies to both).
 */
async function readIdentityWithImage(
  botId: BotId,
  read: ControllerBotIdentityRead,
  extras: ControllerBotIdentityExtras,
): Promise<RemoteChatBotIdentity | undefined> {
  await refreshWithin(extras.refresh);
  const identity = readIdentity(botId, read);
  if (identity === undefined) return undefined;
  const imageUrl = await readImageUrl(botId, extras.imageUrl);
  return imageUrl === undefined ? identity : { ...identity, imageUrl };
}

/** The identity to send, or undefined for no field. */
function identityFor(
  request: unknown,
  read: ControllerBotIdentityRead,
  extras: ControllerBotIdentityExtras,
): Promise<RemoteChatBotIdentity | undefined> {
  if (!isRecord(request) || typeof request.projectId !== 'string')
    return Promise.resolve(undefined);
  const botId = botIdForProjectId(request.projectId);
  if (botId === null) return Promise.resolve(undefined);
  return readIdentityWithImage(botId, read, extras);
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
 * The Orchestrator as a phone's `bots:list` names and draws it (CAN-10020):
 * the hello's name and avatar, and its picture's URL, from the registry as
 * it is now. Empty with Bots off or a registry that can't be read, never a
 * failed reply.
 */
export async function phoneOrchestratorIdentity(
  readName: () => string | undefined,
  read: ControllerBotIdentityRead | undefined,
  extras: ControllerBotIdentityExtras,
): Promise<PhoneOrchestratorIdentity> {
  const identity =
    read === undefined
      ? undefined
      : await readIdentityWithImage(APP_ADVISOR_BOT_ID, read, extras);
  // After the reload, so a rename shows too.
  const name = readName();
  const parsed = PhoneOrchestratorIdentitySchema.safeParse({
    ...(name === undefined ? {} : { name }),
    ...(identity === undefined || identity.glyph.kind === 'default'
      ? {}
      : { glyph: identity.glyph }),
    ...(identity?.imageUrl === undefined
      ? {}
      : { imageUrl: identity.imageUrl }),
  });
  return parsed.success ? parsed.data : {};
}

/** An active custom Bot and the Primary chat a person's send may address. */
export interface ControllerCustomBotPrimary {
  readonly botId: BotId;
  readonly primaryChatId: string | null;
}

/**
 * Lists the custom Bots a phone's `bots:list` names: the Bots section's
 * custom rows in its rule and order (`botsSectionRows`), leaving out a Bot
 * still archiving. Read after the registry reload, so a new Bot shows.
 */
export type ControllerCustomBotsRead = () => Promise<
  readonly ControllerCustomBotPrimary[]
>;

/**
 * The custom Bots a phone's `bots:list` lists after the Orchestrator's entry:
 * each active Bot with its Primary chat ID, name, glyph and picture URL, from
 * the same identity read as its chats, so the Bots experiment gate and the
 * image rule apply alike. A Bot whose identity can't be read is left out;
 * a failed list read sends none, never a failed reply.
 */
export async function phoneCustomBots(
  list: ControllerCustomBotsRead | undefined,
  read: ControllerBotIdentityRead | undefined,
  extras: ControllerBotIdentityExtras,
): Promise<PhoneCustomBot[]> {
  if (list === undefined || read === undefined) return [];
  await refreshWithin(extras.refresh);
  let bots: readonly ControllerCustomBotPrimary[];
  try {
    bots = await list();
  } catch {
    return [];
  }
  const entries = await Promise.all(
    bots.map(async ({ botId, primaryChatId }) => {
      const identity = readIdentity(botId, read);
      if (identity === undefined || botId === APP_ADVISOR_BOT_ID)
        return undefined;
      const imageUrl = await readImageUrl(botId, extras.imageUrl);
      const parsed = PhoneCustomBotSchema.safeParse({
        botId,
        primaryChatId,
        name: identity.name,
        ...(identity.glyph.kind === 'default' ? {} : { glyph: identity.glyph }),
        ...(imageUrl === undefined ? {} : { imageUrl }),
      });
      return parsed.success ? parsed.data : undefined;
    }),
  );
  return entries.filter((entry) => entry !== undefined);
}

/**
 * A `chat:get-state` result with the chat's Bot identity, for a mobile
 * controller; any other channel, controller or result passes through.
 */
export async function projectControllerBotIdentity(
  channel: string,
  controllerKind: string,
  args: readonly unknown[],
  result: unknown,
  read: ControllerBotIdentityRead | undefined,
  extras: ControllerBotIdentityExtras,
): Promise<unknown> {
  if (
    channel !== IPC_CHANNELS.chatGetState ||
    controllerKind !== 'mobile' ||
    read === undefined ||
    !isRecord(result)
  )
    return result;
  const identity = await identityFor(args[0], read, extras);
  if (identity === undefined) return result;
  return { ...result, [REMOTE_CHAT_BOT_IDENTITY_FIELD]: identity };
}
