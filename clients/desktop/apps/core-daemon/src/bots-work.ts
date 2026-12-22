import type { RuntimeModule } from '@canopy/core-runtime';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { botArchiveLifecycle } from '@canopy/core-runtime/node/bots/registry-store';
import {
  createBotCheckInService,
  nextCheckInDueAt,
  type BotCheckInCandidate,
  type BotCheckInService,
  type BotCheckInSettings,
} from '@canopy/core-runtime/node/bots/work-check-ins';
import {
  createCoreBotsWorkModule,
  type BotWorkCheckInSettings,
} from '@canopy/core-runtime/node/bots/work-module';
import type { BotWorkStore } from '@canopy/core-runtime/node/bots/work-store';
import type { BotId } from '@canopy/protocol/chat-targets';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';
import type { DaemonBotsCoreBundle } from './bots';

const BOT_WORK_OWNER_DEADLINE_MS = 30_000;

export interface DaemonBotsWork {
  readonly module: RuntimeModule;
  readonly store: BotWorkStore;
}

interface StoredCheckInSettings extends BotCheckInSettings {
  readonly offerDismissed: boolean;
}

const CHECK_INS_OFF: StoredCheckInSettings = {
  enabled: false,
  activeHours: null,
  offerDismissed: false,
};

/**
 * Serves `core.bots.work.*`, a Bot's work record, from core-daemon, its only
 * writer, and runs the check-in timer that brings a Bot back to due work.
 * Electron main reaches the record through `daemon-bots-route.ts`; there is
 * no in-process path. A check-in is posted into the Bot's Primary chat
 * through Electron main's `owner.bots.deliverWatcherMessage`, so the timer
 * runs only while the desktop owner is subscribed.
 */
export function createDaemonBotsWork(options: {
  readonly dataRoot: string;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  /** The rollout switch (`canopy-desktop-bot-work`); on when absent. */
  readonly rolloutEnabled?: () => boolean;
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  >;
}): DaemonBotsWork {
  const { core, gate } = options.botsBundle;
  const owner = options.owner;
  const rolloutEnabled = options.rolloutEnabled ?? ((): boolean => true);
  const log = (message: string, error?: unknown): void => {
    const detail = error instanceof Error ? error.message : '';
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', message, error: detail })}\n`,
    );
  };

  async function readCheckInSettings(
    botId: BotId,
  ): Promise<StoredCheckInSettings> {
    try {
      const stored = await core.settings.read(botId);
      return {
        enabled: stored.checkIns.enabled,
        activeHours: stored.activeHours,
        offerDismissed: stored.checkIns.offerDismissedAt !== null,
      };
    } catch {
      // An unreadable or unavailable settings file reads as check-ins off.
      return CHECK_INS_OFF;
    }
  }

  let service: BotCheckInService | null = null;

  const composed = createCoreBotsWorkModule({
    dataRoot: options.dataRoot,
    isEnabled: gate.isEnabled,
    rolloutEnabled,
    refreshEnabled: gate.refresh,
    botExists: async (botId: BotId): Promise<boolean> => {
      await core.store.loadForRead();
      return core.store
        .snapshot()
        .some((record) => record.botId === botId && record.deletedAt === null);
    },
    checkInSettings: async (botId): Promise<BotWorkCheckInSettings> => {
      const settings = await readCheckInSettings(botId);
      return {
        enabled: settings.enabled,
        offerDismissed: settings.offerDismissed,
        activeHours: settings.activeHours,
      };
    },
    suggestionSettings: async (botId) => {
      try {
        const stored = await core.settings.read(botId);
        return {
          suggestionsPerDay: stored.suggestionsPerDay,
          activeHours: stored.activeHours,
        };
      } catch {
        // An unreadable settings file allows no suggestion.
        return { suggestionsPerDay: 0, activeHours: null };
      }
    },
    nextDueAt: async (botId, record) =>
      nextCheckInDueAt(record, await readCheckInSettings(botId), new Date()),
    onWritten: () => service?.poke(),
    log,
  });

  async function candidates(): Promise<readonly BotCheckInCandidate[]> {
    await gate.refresh().catch(() => false);
    if (!gate.isEnabled() || !rolloutEnabled()) return [];
    const withWork = new Set(await composed.store.botIds());
    if (withWork.size === 0) return [];
    await core.store.loadForRead();
    const live = core.store
      .snapshot()
      .filter(
        (record) =>
          withWork.has(record.botId) &&
          record.deletedAt === null &&
          botArchiveLifecycle(record) === 'active',
      );
    const found: BotCheckInCandidate[] = [];
    for (const record of live) {
      const settings = await readCheckInSettings(record.botId);
      if (settings.enabled)
        found.push({
          botId: record.botId,
          settings: {
            enabled: true,
            activeHours: settings.activeHours,
          },
        });
    }
    return found;
  }

  const checkIns = createBotCheckInService({
    store: composed.store,
    ids: composed.ids,
    candidates,
    // Idle only when the gate and switch are on and still no Bot opted in.
    idleWhenEmpty: () => gate.isEnabled() && rolloutEnabled(),
    readLivePrimary: async (botId) => {
      await core.store.loadForRead();
      const record = core.store
        .snapshot()
        .find((candidate) => candidate.botId === botId);
      if (record === undefined || botArchiveLifecycle(record) !== 'active')
        return null;
      const answer = await raiseBotOwnerRequest(
        owner,
        { action: 'owner.bots.readPrimary', botId },
        BOT_WORK_OWNER_DEADLINE_MS,
      );
      if (answer.kind !== 'bots.readPrimary')
        throw new Error(
          'Unexpected owner response for owner.bots.readPrimary.',
        );
      return answer.primary;
    },
    deliver: async (message) => {
      const answer = await raiseBotOwnerRequest(
        owner,
        { action: 'owner.bots.deliverWatcherMessage', message },
        BOT_WORK_OWNER_DEADLINE_MS,
      );
      if (answer.kind !== 'bots.deliverWatcherMessage')
        throw new Error(
          'Unexpected owner response for owner.bots.deliverWatcherMessage.',
        );
      return answer.outcome;
    },
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms);
      timer.unref?.();
      return { cancel: (): void => clearTimeout(timer) };
    },
    brand: options.brand,
    now: () => new Date(),
    log,
  });

  let unsubscribeOwner: (() => void) | null = null;
  let unsubscribeSettings: (() => void) | null = null;
  // Without an owner there is no chat to post into, so no timer runs.
  if (owner) {
    service = checkIns;
    unsubscribeSettings = core.onCheckInSettingsSaved(() => checkIns.poke());
    unsubscribeOwner = owner.onOwnerChange((subscribed) => {
      if (subscribed) checkIns.poke();
    });
    // Started after the daemon is up, never on its start path.
    if (owner.ownerSubscribed()) checkIns.poke();
  }

  return {
    module: {
      ...composed.module,
      services: [
        ...(composed.module.services ?? []),
        {
          name: 'core.bots.work.checkIns',
          plane: 'core',
          stop: {
            3: (): void => {
              checkIns.stop();
              unsubscribeOwner?.();
              unsubscribeOwner = null;
              unsubscribeSettings?.();
              unsubscribeSettings = null;
            },
          },
        },
      ],
    },
    store: composed.store,
  };
}
