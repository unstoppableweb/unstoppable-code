import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { BotIdSchema } from '@canopy/protocol/canopy-core/core/bots/record';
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

export type ControllerBotIdentityRead = (
  botId: BotId,
) => RemoteChatBotIdentity | undefined;

export type ControllerBotImageUrlRead = (
  botId: BotId,
) => Promise<string | undefined>;

export type ControllerBotRegistryRefresh = () => Promise<void>;

export interface ControllerBotIdentityExtras {
  readonly imageUrl?: ControllerBotImageUrlRead;
  readonly refresh?: ControllerBotRegistryRefresh;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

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
  const parsed = RemoteChatBotIdentitySchema.safeParse(identity);
  return parsed.success ? parsed.data : undefined;
}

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

const REFRESH_WAIT_MS = 500;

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

export function orchestratorHelloGlyph(
  read: ControllerBotIdentityRead | undefined,
): HelloResult['orchestratorGlyph'] {
  if (read === undefined) return undefined;
  const glyph = readIdentity(APP_ADVISOR_BOT_ID, read)?.glyph;
  return glyph?.kind === 'default' ? undefined : glyph;
}

export async function phoneOrchestratorIdentity(
  readName: () => string | undefined,
  read: ControllerBotIdentityRead | undefined,
  extras: ControllerBotIdentityExtras,
): Promise<PhoneOrchestratorIdentity> {
  const identity =
    read === undefined
      ? undefined
      : await readIdentityWithImage(APP_ADVISOR_BOT_ID, read, extras);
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

export interface ControllerCustomBotPrimary {
  readonly botId: BotId;
  readonly primaryChatId: string | null;
}

export type ControllerCustomBotsRead = () => Promise<
  readonly ControllerCustomBotPrimary[]
>;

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

async function withImageUrl(
  bot: unknown,
  readImage: ControllerBotImageUrlRead | undefined,
): Promise<unknown> {
  if (!isRecord(bot) || !isRecord(bot.glyph) || bot.glyph.kind !== 'default')
    return bot;
  const botId = BotIdSchema.safeParse(bot.botId);
  if (!botId.success) return bot;
  const imageUrl = await readImageUrl(botId.data, readImage);
  return imageUrl === undefined ? bot : { ...bot, imageUrl };
}

export async function projectControllerBotList(
  channel: string,
  controllerKind: string,
  result: unknown,
  extras: ControllerBotIdentityExtras,
): Promise<unknown> {
  if (
    channel !== IPC_CHANNELS.botsList ||
    controllerKind !== 'browser' ||
    !isRecord(result) ||
    !Array.isArray(result.bots)
  )
    return result;
  await refreshWithin(extras.refresh);
  const bots = await Promise.all(
    result.bots.map((bot: unknown) => withImageUrl(bot, extras.imageUrl)),
  );
  return { ...result, bots };
}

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
