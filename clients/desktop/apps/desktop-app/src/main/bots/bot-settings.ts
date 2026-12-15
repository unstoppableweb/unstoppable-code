/**
 * Compatibility shim for Electron main callers (including untouchable
 * `bots/share/*` and `ipc/bot-share.ts` during Slice B1, CAN-9910). All
 * settings parsing, validation, and atomic persistence now live in
 * `@canopy/core-runtime/node/bots` and execute in `core-daemon`.
 */
import { BRAND } from '@canopy/brand/current';
import {
  BOT_DEFINITION_VERSION,
  BotDefinitionVersionError,
  botSettingsForWrite,
  BotSettingsUnreadableError,
  createBotSettingsStore,
  dismissedInstalledFrom,
  normalizeBotSettings,
  parseBotShareForCleanup,
  type BotCopyBaseline,
  type BotInstalledFrom,
  type BotPendingUpdate,
  type BotSettingsFile,
  type BotSettingsPatch,
  type BotSettingsStore,
  type BotSettingsWriteOptions,
  type BotShareAudience,
  type BotShareCleanupRead,
  type BotSharePendingCreate,
  type BotSharePendingInclude,
  type BotShareRecord,
  type BotShareRecordOptions,
  type BotSharedSource,
} from '@canopy/core-runtime/node/bots/bot-home';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type {
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { syncDirectory, writeFileAtomically } from '../lib/atomic-file';
import { getCustomBotSettingsFilePath } from '../lib/paths';
import {
  assertCustomBotHomeAvailable,
  assertCustomBotHomeAvailableForShareRecord,
  customHomeQueue,
  getBotHomeService,
  guardCustomBotStorage,
} from './bot-home';

export {
  BOT_DEFINITION_VERSION,
  BotDefinitionVersionError,
  botSettingsForWrite,
  BotSettingsUnreadableError,
  dismissedInstalledFrom,
  normalizeBotSettings,
  parseBotShareForCleanup,
  type BotCopyBaseline,
  type BotInstalledFrom,
  type BotPendingUpdate,
  type BotSettingsFile,
  type BotSettingsPatch,
  type BotSettingsWriteOptions,
  type BotShareAudience,
  type BotShareCleanupRead,
  type BotSharePendingCreate,
  type BotSharePendingInclude,
  type BotShareRecord,
  type BotSharedSource,
};

export function getBotSettingsStore(): BotSettingsStore {
  const home = getBotHomeService();
  return createBotSettingsStore({
    home: {
      ...home,
      assertCustomBotHomeAvailable,
      assertCustomBotHomeAvailableForShareRecord,
      customHomeQueue,
      guardCustomBotStorage,
    },
    brandInternalName: BRAND.internalName,
    syncDirectory,
    settingsFilePath: getCustomBotSettingsFilePath,
    writeAtomically: writeFileAtomically,
  });
}

export function readBotSettings(botId: BotId): Promise<BotSettingsFile> {
  return getBotSettingsStore().read(botId);
}

export function readBotSettingsForArchive(
  botId: BotId,
  options?: {
    readonly strictRead?: boolean;
    readonly strictProvenance?: boolean;
  },
): Promise<BotSettingsFile> {
  return getBotSettingsStore().readForArchive(botId, options);
}

export function readBotShareForCleanup(
  botId: BotId,
): Promise<BotShareCleanupRead> {
  return getBotSettingsStore().readShareForCleanup(botId);
}

export function updateBotSettings(
  botId: BotId,
  patch: BotSettingsPatch,
  options?: BotSettingsWriteOptions,
): Promise<BotSettingsFile> {
  return getBotSettingsStore().update(botId, patch, options);
}

export function updateInstalledFrom(
  botId: BotId,
  expectedInstalledContentHash: string,
  change: (stored: BotInstalledFrom) => BotInstalledFrom | 'unchanged' | null,
): Promise<boolean> {
  return getBotSettingsStore().updateInstalledFrom(
    botId,
    expectedInstalledContentHash,
    change,
  );
}

export function recordBotShare(
  botId: BotId,
  share: BotShareRecord | null,
  options?: BotShareRecordOptions,
): Promise<BotSettingsFile> {
  return getBotSettingsStore().recordShare(botId, share, options);
}

export async function readBotTurnPluginSelections(
  botId: BotId,
  preferences: Pick<PreferencesData, 'appAdvisorPluginSelections'>,
): Promise<ChatTabPluginSelections> {
  if (botId === APP_ADVISOR_BOT_ID)
    return preferences.appAdvisorPluginSelections;
  return (await readBotSettings(botId)).definition.pluginSelections;
}
