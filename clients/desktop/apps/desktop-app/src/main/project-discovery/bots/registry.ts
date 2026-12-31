import { ORCHESTRATOR_LABEL, orchestratorDisplayName } from '@canopy/protocol';
import { botsSectionRows } from '@canopy/protocol/bots-section';
import type { BotKind } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { BotRow } from '@canopy/desktop-shared/lib/bot-discovery';
import type { BotImageGlyph } from '@canopy/protocol/bot-glyph';
import type { RemoteChatBotIdentity } from '@canopy/protocol/remote-control';
import {
  admitBotEffect,
  type BotEffectAdmission,
} from '../../bots/bot-effect-admission';
import { readBotPrimary } from '../../bots/primary-chat';
import { getBotRegistryStore } from '../../bots/store-runtime';
import { isBotsExperimentEnabled } from '../../bots/visibility';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { DiscoveryError } from '../errors';

export interface RegisteredBot {
  botId: BotId;
  projectId: string;
  kind: BotKind;
  name: string;
  capabilities: BotRow['capabilities'];
}

const advisor: RegisteredBot = {
  botId: APP_ADVISOR_BOT_ID,
  projectId: APP_ADVISOR_PROJECT_ID,
  kind: 'default',
  name: ORCHESTRATOR_LABEL,
  capabilities: {
    listTasks: true,
    readChats: true,
    sendMessages: true,
    createTasks: true,
    createChats: true,
    watchChats: true,
  },
};

/**
 * Load saved Bots before a synchronous lookup needs the registry snapshot.
 * A lookup never changes the disk; a writer load does the recovery.
 */
export async function ensureBotRegistryLoaded(): Promise<void> {
  try {
    await getBotRegistryStore().loadForRead();
  } catch (error) {
    try {
      logMainProcessWarn(
        '[bots] Bot registry could not be loaded; continuing with the default Bot.',
        error,
      );
    } catch {
      // A logging failure must not turn a degraded read into a failed lookup.
    }
  }
}

function customBot(record: {
  botId: BotId;
  kind: BotKind;
  name: string;
  deletedAt: string | null;
  archive?: { state: 'archiving' | 'archived' };
}): RegisteredBot | null {
  // BOTS-56: an archived Bot is no target. An archiving one still is, so the
  // archive can delete its watcher rows; its turns are refused at dispatch.
  if (
    record.kind !== 'custom' ||
    record.deletedAt !== null ||
    record.archive?.state === 'archived'
  )
    return null;
  return {
    botId: record.botId,
    projectId: projectIdForBotId(record.botId),
    kind: record.kind,
    name: record.name,
    capabilities: {
      listTasks: true,
      readChats: true,
      sendMessages: true,
      createTasks: true,
      createChats: true,
      watchChats: true,
    },
  };
}

/** Public IDs only: the internal workspace ID is never a bot alias. */
export function requireBot(botId: string): RegisteredBot {
  const bot = registeredBots().find((candidate) => candidate.botId === botId);
  if (!bot) throw new DiscoveryError('unknown_bot', 'Bot was not found.');
  return bot;
}

/** A custom Bot is ready only while its registry record names a Primary chat. */
export function requireBotWorkspace(botId: string): RegisteredBot {
  const bot = requireBot(botId);
  if (bot.kind === 'custom' && readBotPrimary(botId) === null)
    throw new DiscoveryError(
      'unsupported_action',
      'Bot workspace is not available yet.',
    );
  return bot;
}

/** Load and repair a custom Bot's Primary before allowing workspace effects. */
export async function requireBotWorkspaceReady(
  botId: string,
  admission: BotEffectAdmission,
): Promise<RegisteredBot> {
  await ensureBotRegistryLoaded();
  const bot = await admitBotEffect(admission, () => requireBot(botId));
  if (bot.kind === 'custom') {
    // Break the registry -> provisioning -> chat-state dependency cycle.
    const { ensureBotPrimaryReady } =
      await import('../../bots/primary-provisioning');
    const targetAdmission = admission.withBot(bot.botId);
    await admitBotEffect(targetAdmission, () =>
      ensureBotPrimaryReady(bot.botId, targetAdmission),
    );
  }
  return admitBotEffect(admission.withBot(botId), () =>
    requireBotWorkspace(botId),
  );
}

export function registeredBots(): readonly RegisteredBot[] {
  if (!isBotsExperimentEnabled()) return [advisor];
  const records = getBotRegistryStore().snapshot();
  const customBots = records.flatMap((record) => {
    const bot = customBot(record);
    return bot ? [bot] : [];
  });
  // CAN-10062: with Bots on, the Orchestrator lists under the person's name
  // for it; it still answers to "Orchestrator" (botNamesFor).
  const stored = records.find((record) => record.botId === APP_ADVISOR_BOT_ID);
  return [
    { ...advisor, name: orchestratorDisplayName(stored?.name) },
    ...customBots,
  ];
}

/**
 * The Orchestrator's custom name as the registry last read it (CAN-10102),
 * for a phone's hello: undefined with Bots off or without a custom name.
 */
export function orchestratorCustomName(): string | undefined {
  const name = registeredBots().find(
    (bot) => bot.botId === APP_ADVISOR_BOT_ID,
  )?.name;
  return name === undefined || name === ORCHESTRATOR_LABEL ? undefined : name;
}

/**
 * A Bot's image avatar as the registry last read it, for the cloud URL a
 * phone loads it from (CAN-10020): undefined with Bots off, for an unknown,
 * deleted or archived Bot, or any other glyph. The same Bots as
 * {@link remoteChatBotIdentity} names.
 */
export function remoteBotImageGlyph(botId: BotId): BotImageGlyph | undefined {
  if (!isBotsExperimentEnabled()) return undefined;
  if (!registeredBots().some((candidate) => candidate.botId === botId))
    return undefined;
  const glyph = getBotRegistryStore()
    .snapshot()
    .find((record) => record.botId === botId)?.glyph;
  return glyph?.kind === 'image' ? glyph : undefined;
}

/**
 * The custom Bots a phone's `bots:list` lists: the Bots section's custom
 * rows in its order (`botsSectionRows`, so none hidden from the sidebar and
 * pinned ones first), none with Bots off, and none still archiving, which
 * the phone can't show as such and whose sends are refused.
 */
export function remoteListedCustomBotIds(): BotId[] {
  if (!isBotsExperimentEnabled()) return [];
  return botsSectionRows(getBotRegistryStore().snapshot())
    .filter(
      (bot) => bot.kind === 'custom' && bot.archive?.state !== 'archiving',
    )
    .map((bot) => bot.botId);
}

/**
 * A chat's Bot as the registry last read it, for a phone's `chat:get-state`
 * (display only): undefined with Bots off or for an unknown, deleted or
 * archived Bot. An image avatar goes out as the default glyph, never its
 * bytes (`RemoteChatBotIdentity`); its cloud URL is read separately
 * ({@link remoteBotImageGlyph}).
 */
export function remoteChatBotIdentity(
  botId: BotId,
): RemoteChatBotIdentity | undefined {
  if (!isBotsExperimentEnabled()) return undefined;
  const bot = registeredBots().find((candidate) => candidate.botId === botId);
  if (!bot) return undefined;
  const glyph = getBotRegistryStore()
    .snapshot()
    .find((record) => record.botId === botId)?.glyph;
  return {
    botId: bot.botId,
    name: bot.name,
    glyph:
      glyph === undefined || glyph.kind === 'image'
        ? { kind: 'default' }
        : glyph,
  };
}
