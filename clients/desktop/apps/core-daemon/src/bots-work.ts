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
  type CoreBotsWorkModuleOptions,
} from '@canopy/core-runtime/node/bots/work-module';
import type { BotWorkStore } from '@canopy/core-runtime/node/bots/work-store';
import type { BotWorkApplyResult } from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import { raiseBotOwnerRequest, requestBot } from './bots-monitors-proposals';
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

type WorkMutationListener = (change: {
  readonly botId: string;
  readonly item: BotWorkApplyResult['item'];
  readonly deleted: boolean;
}) => void;

interface BotWorkWrites {
  readonly tell: NonNullable<CoreBotsWorkModuleOptions['onWritten']>;
  readonly listen: (listener: WorkMutationListener) => () => void;
}

export function createBotWorkWrites(): BotWorkWrites {
  const listeners = new Set<WorkMutationListener>();
  return {
    tell: (botId, { kind, item }) => {
      if (kind === 'question') return;
      for (const listener of [...listeners])
        listener({ botId, item, deleted: kind === 'delete' });
    },
    listen: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

export function createDaemonBotsWork(options: {
  readonly dataRoot: string;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly rolloutEnabled: () => boolean;
  readonly onWritten?: BotWorkWrites['tell'];
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  >;
}): DaemonBotsWork {
  const { core, gate } = options.botsBundle;
  const { owner, rolloutEnabled } = options;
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
        return { suggestionsPerDay: 0, activeHours: null };
      }
    },
    nextDueAt: async (botId, record) =>
      nextCheckInDueAt(record, await readCheckInSettings(botId), new Date()),
    onWritten: (botId, change) => {
      service?.poke();
      options.onWritten?.(botId, change);
    },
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
    idleWhenEmpty: () => gate.isEnabled() && rolloutEnabled(),
    readLivePrimary: async (botId) => {
      await core.store.loadForRead();
      const record = core.store
        .snapshot()
        .find((candidate) => candidate.botId === botId);
      if (record === undefined || botArchiveLifecycle(record) !== 'active')
        return null;
      const answer = await requestBot(
        options,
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
  if (owner) {
    service = checkIns;
    unsubscribeSettings = core.onCheckInSettingsSaved(() => checkIns.poke());
    unsubscribeOwner = owner.onOwnerChange((subscribed) => {
      if (subscribed) checkIns.poke();
    });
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
