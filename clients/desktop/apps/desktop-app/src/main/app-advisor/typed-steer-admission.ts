import { createHash } from 'node:crypto';
import type {
  ChatSendMessageRequest,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type { BotMode } from '@canopy/protocol/bots/bot-mode';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { isBotModesEnabled } from '../bots/bot-modes-rollout';
import { readBotTurnPluginSelections } from '../bots/bot-settings';
import { isBotsExperimentEnabled } from '../bots/gate';
import { readPreferencesFile } from '../lib/preferences-store';
import { messagingTurnGuidanceFor } from './messaging-turn-guidance';

type SessionShapePreferences = Pick<
  PreferencesData,
  | 'codexMultiAgentAppAdvisorEnabled'
  | 'codexMaxConcurrentSubagents'
  | 'appAdvisorPluginSelections'
>;

interface OrchestratorSessionFlags {
  readonly botModesEnabled: boolean;
  readonly botsExperimentEnabled: boolean;
}

export interface OrchestratorTypedSteerDependencies {
  readonly readFlags: () => OrchestratorSessionFlags;
  readonly readPreferences: () => Promise<SessionShapePreferences>;
  readonly readEffectiveMode: (botId: BotId) => Promise<BotMode>;
  readonly readBotPlugins: (
    botId: BotId,
    preferences: SessionShapePreferences,
  ) => Promise<ChatTabPluginSelections>;
  readonly readCustomBotRevision: (botId: BotId) => Promise<number>;
}

const HOST_DEPENDENCIES: OrchestratorTypedSteerDependencies = {
  readFlags: () => ({
    botModesEnabled: isBotModesEnabled(),
    botsExperimentEnabled: isBotsExperimentEnabled(),
  }),
  readPreferences: readPreferencesFile,
  readEffectiveMode: async (botId) =>
    (
      await (
        await import('../bots/bot-owner-scope')
      ).readBotTurnMode(botId, { strictOrgPolicy: true })
    ).mode,
  readBotPlugins: readBotTurnPluginSelections,
  readCustomBotRevision: async (botId) => {
    const { assertCustomBotHomeAvailable } =
      await import('../bots/bot-services-runtime');
    return (await assertCustomBotHomeAvailable(botId)).revision;
  },
};

async function readBotRecordRevision(
  botId: BotId,
): Promise<number | 'unknown' | null> {
  if (botId === APP_ADVISOR_BOT_ID) return null;
  try {
    return await HOST_DEPENDENCIES.readCustomBotRevision(botId);
  } catch {
    return 'unknown';
  }
}

function sessionShape(
  flags: OrchestratorSessionFlags,
  preferences: SessionShapePreferences,
  messagingGuidance: string | null,
): string {
  return JSON.stringify([
    flags.botModesEnabled,
    flags.botsExperimentEnabled,
    preferences.codexMultiAgentAppAdvisorEnabled,
    preferences.codexMaxConcurrentSubagents ?? null,
    messagingGuidance,
  ]);
}

export async function daemonBotTurnJoinKey(
  chat: Pick<ChatSendMessageRequest, 'projectId' | 'worktreeId' | 'chatId'>,
  botId: BotId,
  shown?: { readonly mode: BotMode | 'unknown' | null },
): Promise<string | null> {
  const flags = HOST_DEPENDENCIES.readFlags();
  const [preferences, messagingGuidance, recordRevision] = await Promise.all([
    HOST_DEPENDENCIES.readPreferences(),
    messagingTurnGuidanceFor(chat.projectId, chat.worktreeId, chat.chatId),
    readBotRecordRevision(botId),
  ]);
  const plugins = await HOST_DEPENDENCIES.readBotPlugins(botId, preferences);
  const mode = shown
    ? shown.mode
    : flags.botModesEnabled && flags.botsExperimentEnabled
      ? await HOST_DEPENDENCIES.readEffectiveMode(botId)
      : null;
  if (mode === 'unknown' || recordRevision === 'unknown') return null;
  return createHash('sha256')
    .update(
      stableStringify([
        sessionShape(flags, preferences, messagingGuidance),
        recordRevision,
        mode,
        plugins,
      ]),
    )
    .digest('hex');
}
