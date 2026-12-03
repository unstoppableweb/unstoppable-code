import type { BotPin, BotRecord } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import {
  BotRegistryError,
  getBotRegistryStore,
  type BotRegistryStore,
} from './registry-store';
import { isBotsExperimentEnabled } from './gate';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { savedLocalProjectExists } from './saved-projects';
export { isBotsExperimentEnabled } from './gate';

interface BotVisibilityDependencies {
  store: BotRegistryStore;
  isEnabled: () => boolean;
  projectExists: (projectId: string) => Promise<boolean>;
}

export function createBotVisibility(dependencies: BotVisibilityDependencies): {
  readVisibleBots(): Promise<BotRecord[]>;
  readVisibleBot(botId: string): Promise<BotRecord>;
  projectVisible(record: BotRecord): Promise<BotRecord>;
  pinnedProjectIds(botId: string): Promise<string[]>;
  memoryBotIds(): Promise<BotId[]>;
} {
  async function withVisiblePins(
    record: BotRecord,
    warning: { logged: boolean },
  ): Promise<BotRecord> {
    const pins: BotPin[] = [];
    for (const pin of record.pins) {
      try {
        if (await dependencies.projectExists(pin.projectId)) pins.push(pin);
      } catch {
        if (!warning.logged) {
          warning.logged = true;
          try {
            logMainProcessWarn(
              '[bots] Saved project pin could not be verified; hiding it.',
            );
          } catch {
            // A logging failure must not block visibility checks.
          }
        }
      }
    }
    return { ...record, pins };
  }

  async function readVisibleBots(): Promise<BotRecord[]> {
    // A read never changes the disk; a writer load does the recovery.
    await dependencies.store.loadForRead();
    const enabled = dependencies.isEnabled();
    const records = dependencies.store
      .snapshot()
      .filter(
        (record) =>
          record.deletedAt === null &&
          (enabled || record.botId === APP_ADVISOR_BOT_ID),
      );
    const visible: BotRecord[] = [];
    const warning = { logged: false };
    for (const record of records)
      visible.push(await withVisiblePins(record, warning));
    // With Bots off the default Bot lists as it did before it had a Primary
    // (BOTS-20, N1): no reader shows or opens it. The registry keeps the name
    // for when Bots turn on again, and main still protects the chat.
    return dependencies.isEnabled()
      ? visible
      : visible
          .filter((record) => record.botId === APP_ADVISOR_BOT_ID)
          .map((record) => ({ ...record, primaryChatId: null }));
  }

  async function readVisibleBot(botId: string): Promise<BotRecord> {
    const record = (await readVisibleBots()).find((bot) => bot.botId === botId);
    if (!record) throw new BotRegistryError('unknown_bot');
    return record;
  }

  /** Filter pins on the supplied record, including a replayed receipt. */
  function projectVisible(record: BotRecord): Promise<BotRecord> {
    return withVisiblePins(record, { logged: false });
  }

  /**
   * The Bot's pinned project ids, in pin order. None with the `bots`
   * experiment off, for a Bot no longer visible, or when the registry cannot
   * be read.
   */
  async function pinnedProjectIds(botId: string): Promise<string[]> {
    if (!dependencies.isEnabled()) return [];
    try {
      return (await readVisibleBot(botId)).pins.map((pin) => pin.projectId);
    } catch {
      return [];
    }
  }

  /**
   * The Bots whose memory the memory Explorer lists (BOTS-25 phase 03): each
   * Bot the registry lists while the `bots` experiment is on, none while it
   * is off, also when it turns off during the read.
   */
  async function memoryBotIds(): Promise<BotId[]> {
    if (!dependencies.isEnabled()) return [];
    const bots = await readVisibleBots();
    return dependencies.isEnabled() ? bots.map((bot) => bot.botId) : [];
  }

  return {
    readVisibleBots,
    readVisibleBot,
    projectVisible,
    pinnedProjectIds,
    memoryBotIds,
  };
}

function mainBotVisibility(): ReturnType<typeof createBotVisibility> {
  return createBotVisibility({
    store: getBotRegistryStore(),
    isEnabled: isBotsExperimentEnabled,
    projectExists: savedLocalProjectExists,
  });
}

export async function readVisibleBots(): Promise<BotRecord[]> {
  return mainBotVisibility().readVisibleBots();
}

export async function readVisibleBot(botId: string): Promise<BotRecord> {
  return mainBotVisibility().readVisibleBot(botId);
}

export function projectVisible(record: BotRecord): Promise<BotRecord> {
  return mainBotVisibility().projectVisible(record);
}

/**
 * The calling Bot's pinned project ids, in pin order, for its own
 * `projects.list` (BOTS-05 P3). None with the `bots` experiment off, for a
 * Bot no longer visible, or when the registry cannot be read: the listing
 * then keeps its plain order.
 */
export async function readBotPinnedProjectIds(
  botId: string,
): Promise<string[]> {
  return mainBotVisibility().pinnedProjectIds(botId);
}

/** The Bots whose memory the person can browse; none with Bots off. */
export async function readMemoryBotIds(): Promise<BotId[]> {
  return mainBotVisibility().memoryBotIds();
}
