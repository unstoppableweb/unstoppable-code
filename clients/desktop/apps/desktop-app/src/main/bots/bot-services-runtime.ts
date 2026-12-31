import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  BotHomeUnavailableError,
  createBotHomeService,
  isCustomBotHomeAvailable,
  type BotHomeAvailabilityOptions,
  type BotShareRecordOptions,
  type BotHomeService,
} from '@canopy/core-runtime/node/bots/bot-home';
import {
  BotRegistryError,
  readBotRegistryLoadState,
  createBotVisibility,
  type BotRegistryStore,
  type BotVisibility,
  type BotVisibilityDependencies,
} from '@canopy/core-runtime/node/bots/registry-store';
import type { BotPin, BotRecord } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_BOT_ID,
  botIdForProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
  AppAdvisorClaudeMdSaveResponse,
} from '@canopy/desktop-shared/types';
import { syncDirectory } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getAppAdvisorHomeDir, getDataDir } from '../lib/paths';
import { isBotsExperimentEnabled } from './gate';
import {
  getBotRegistryStore,
  mainBotPinScope,
  savedLocalProjectExists,
} from './store-runtime';
import { markBotSessionsForInstructionsChange } from '@canopy/core-runtime/node/agent/session';

export {
  createBotVisibility,
  isBotsExperimentEnabled,
  type BotVisibility,
  type BotVisibilityDependencies,
};

let cachedHome: {
  readonly dataDir: string;
  readonly store: BotRegistryStore;
  readonly service: BotHomeService;
} | null = null;

export function getBotHomeService(): BotHomeService {
  const dataDir = getDataDir();
  const store = getBotRegistryStore();
  if (
    cachedHome === null ||
    cachedHome.dataDir !== dataDir ||
    cachedHome.store !== store
  ) {
    const platform = hostOperatingSystem();
    cachedHome = {
      dataDir,
      store,
      service: createBotHomeService({
        dataRoot: dataDir,
        isEnabled: isBotsExperimentEnabled,
        store,
        ...(platform ? { platform } : {}),
        syncDirectory,
      }),
    };
  }
  return cachedHome.service;
}

export async function assertCustomBotHomeAvailable(
  botId: BotId,
  options?: BotHomeAvailabilityOptions,
): Promise<BotRecord> {
  return getBotHomeService().assertCustomBotHomeAvailable(botId, options);
}

export async function assertCustomBotHomeAvailableForShareRecord(
  botId: BotId,
  options?: BotShareRecordOptions,
): Promise<BotRecord> {
  return getBotHomeService().assertCustomBotHomeAvailableForShareRecord(
    botId,
    options,
  );
}

export async function assertBotTurnHomeAvailable(
  projectId: string,
): Promise<BotId> {
  const botId = botIdForProjectId(projectId);
  if (botId === null) throw new Error(`${projectId} is not a Bot project.`);
  if (botId === APP_ADVISOR_BOT_ID) return APP_ADVISOR_BOT_ID;
  try {
    await getBotHomeService().assertCustomBotHomeAvailable(botId);
  } catch (error) {
    if (
      error instanceof BotHomeUnavailableError &&
      error.reason === 'unknown_bot'
    ) {
      const { status } = await readBotRegistryLoadState(
        getBotRegistryStore(),
        botId,
        { readOnly: true },
      );
      if (status === 'unreadable' || status === 'unsupported')
        throw new BotRegistryError('storage_failed');
    }
    throw error;
  }
  return botId;
}

export async function isBotAvailable(projectId: string): Promise<boolean> {
  const botId = botIdForProjectId(projectId);
  if (botId === null || !isBotsExperimentEnabled()) return false;
  return (
    botId === APP_ADVISOR_BOT_ID ||
    isCustomBotHomeAvailable(getBotHomeService(), getBotRegistryStore(), botId)
  );
}

export function customHomeQueue(
  botId: BotId,
): ReturnType<ReturnType<typeof getBotHomeService>['customHomeQueue']> {
  return getBotHomeService().customHomeQueue(botId);
}

export async function ensureBotTurnHome(botId: BotId): Promise<string> {
  if (botId === APP_ADVISOR_BOT_ID) {
    const { ensureAppAdvisorHomeScaffold } =
      await import('../lib/app-advisor-workspace');
    await ensureAppAdvisorHomeScaffold();
    return getAppAdvisorHomeDir();
  }
  return getBotHomeService().ensureCustomBotTurnHome(botId);
}

export async function readBotInstructions(
  botId: BotId,
): Promise<AppAdvisorClaudeMdLoadResponse> {
  if (botId === APP_ADVISOR_BOT_ID) {
    const { readAppAdvisorClaudeMd } =
      await import('../lib/app-advisor-workspace');
    return readAppAdvisorClaudeMd();
  }
  return getBotHomeService().readCustomBotInstructions(botId);
}

function reloadBotSessions(botId: BotId): void {
  try {
    markBotSessionsForInstructionsChange(projectIdForBotId(botId));
  } catch (error) {
    logMainProcessWarn(
      `[bots] Saved instructions reach running chats at their next session: ${error instanceof Error ? error.name : 'unknown error'}.`,
    );
  }
}

export async function saveBotInstructions(
  botId: BotId,
  request: AppAdvisorClaudeMdSaveRequest,
): Promise<AppAdvisorClaudeMdSaveResponse> {
  const revision =
    botId === APP_ADVISOR_BOT_ID
      ? await (
          await import('../lib/app-advisor-workspace')
        ).saveAppAdvisorClaudeMd(request)
      : await getBotHomeService().saveCustomBotInstructions(botId, request);
  reloadBotSessions(botId);
  return revision;
}

export function flushBotInstructionsDurably(botId: BotId): Promise<void> {
  return getBotHomeService().flushCustomBotInstructionsDurably(botId);
}

export function guardCustomBotProjectEntry(
  projectId: string,
  targets: readonly string[] = [],
): Promise<void> {
  return getBotHomeService().guardCustomBotProjectEntry(projectId, targets);
}

export function guardCustomBotStorage(
  projectId: string,
  targets: readonly string[],
): Promise<void> {
  return getBotHomeService().guardCustomBotStorage(projectId, targets);
}

export function guardCustomBotArchiveCapture(
  projectId: string,
  paths: readonly string[],
): Promise<void> {
  return getBotHomeService().guardCustomBotArchiveCapture(projectId, paths);
}

export function guardBotOwnedPath(
  path: string,
  ownerProjectId?: string,
): Promise<string> {
  return getBotHomeService().guardBotOwnedPath(path, ownerProjectId);
}

let cachedVisibility: {
  readonly store: BotRegistryStore;
  readonly visibility: BotVisibility;
} | null = null;

export function getBotVisibility(): BotVisibility {
  const store = getBotRegistryStore();
  if (cachedVisibility === null || cachedVisibility.store !== store) {
    cachedVisibility = {
      store,
      visibility: createBotVisibility({
        store,
        isEnabled: isBotsExperimentEnabled,
        projectExists: savedLocalProjectExists,
        pinScope: mainBotPinScope,
        log: (message) => logMainProcessWarn(message),
      }),
    };
  }
  return cachedVisibility.visibility;
}

export async function readVisibleBots(): Promise<BotRecord[]> {
  return getBotVisibility().readVisibleBots();
}

export async function readVisibleBot(botId: string): Promise<BotRecord> {
  return getBotVisibility().readVisibleBot(botId);
}

export function projectVisible(record: BotRecord): Promise<BotRecord> {
  return getBotVisibility().projectVisible(record);
}

export function readBotPinsInScope(record: BotRecord): Promise<BotPin[]> {
  return getBotVisibility().pinsInScope(record);
}

export async function readBotPinnedProjectIds(
  botId: string,
): Promise<string[]> {
  return getBotVisibility().pinnedProjectIds(botId);
}

export async function readMemoryBotIds(): Promise<BotId[]> {
  return getBotVisibility().memoryBotIds();
}
