import { loggedCode } from '@canopy/core-runtime/node/bots/registry-store';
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

export async function ensureBotRegistryLoaded(): Promise<void> {
  try {
    await getBotRegistryStore().loadForRead();
  } catch (error) {
    try {
      logMainProcessWarn(
        '[bots] Bot registry could not be loaded; continuing with the default Bot.',
        loggedCode(error),
      );
    } catch {}
  }
}

function customBot(record: {
  botId: BotId;
  kind: BotKind;
  name: string;
  deletedAt: string | null;
  archive?: { state: 'archiving' | 'archived' };
}): RegisteredBot | null {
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

export function requireBot(botId: string): RegisteredBot {
  const bot = registeredBots().find((candidate) => candidate.botId === botId);
  if (!bot) throw new DiscoveryError('unknown_bot', 'Bot was not found.');
  return bot;
}

export function requireBotWorkspace(botId: string): RegisteredBot {
  const bot = requireBot(botId);
  if (bot.kind === 'custom' && readBotPrimary(botId) === null)
    throw new DiscoveryError(
      'unsupported_action',
      'Bot workspace is not available yet.',
    );
  return bot;
}

export async function requireBotWorkspaceReady(
  botId: string,
  admission: BotEffectAdmission,
): Promise<RegisteredBot> {
  await ensureBotRegistryLoaded();
  const bot = await admitBotEffect(admission, () => requireBot(botId));
  if (bot.kind === 'custom') {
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
  const stored = records.find((record) => record.botId === APP_ADVISOR_BOT_ID);
  return [
    { ...advisor, name: orchestratorDisplayName(stored?.name) },
    ...customBots,
  ];
}

export function orchestratorCustomName(): string | undefined {
  const name = registeredBots().find(
    (bot) => bot.botId === APP_ADVISOR_BOT_ID,
  )?.name;
  return name === undefined || name === ORCHESTRATOR_LABEL ? undefined : name;
}

export function remoteBotImageGlyph(botId: BotId): BotImageGlyph | undefined {
  if (!isBotsExperimentEnabled()) return undefined;
  if (!registeredBots().some((candidate) => candidate.botId === botId))
    return undefined;
  const glyph = getBotRegistryStore()
    .snapshot()
    .find((record) => record.botId === botId)?.glyph;
  return glyph?.kind === 'image' ? glyph : undefined;
}

export function remoteListedCustomBotIds(): BotId[] {
  if (!isBotsExperimentEnabled()) return [];
  return botsSectionRows(getBotRegistryStore().snapshot())
    .filter(
      (bot) => bot.kind === 'custom' && bot.archive?.state !== 'archiving',
    )
    .map((bot) => bot.botId);
}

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
