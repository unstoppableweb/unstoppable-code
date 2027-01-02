import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import { appAdvisorHomeDir } from '@canopy/core-runtime/node/app-advisor';
import { createCoreBotsDecisionsModule } from '@canopy/core-runtime/node/bots/decisions-module';
import type { BotWorkStore } from '@canopy/core-runtime/node/bots/work-store';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import { orchestratorDisplayName } from '@canopy/protocol/ui-labels';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';
import { createDaemonWorkspacePortS2Members } from './chat-workspace-port-s2';
import type { DaemonBotsCoreBundle } from './bots';
import type { DaemonTelemetrySyncModuleHandle } from './telemetry-sync/module';

const BOT_DECISIONS_OWNER_DEADLINE_MS = 30_000;

export function createDaemonBotsDecisionsModule(options: {
  readonly dataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly workStore: Pick<BotWorkStore, 'read'>;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly rolloutEnabled: () => boolean;
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  >;
  readonly answerDeliveryWaitMs?: number;
  readonly deliveryRetryBaseMs?: number;
  readonly now?: () => Date;
  readonly phoneAlerts?: {
    readonly isEnabled: () => boolean;
    readonly telemetrySync: Pick<
      DaemonTelemetrySyncModuleHandle,
      'sendDecisionAlert' | 'lastUserActivityAt'
    >;
  };
}): {
  readonly module: RuntimeModule;
  readonly removeBot: (botId: BotId) => Promise<void>;
} {
  const { core, gate } = options.botsBundle;
  const { owner, phoneAlerts } = options;
  const log = (message: string, error?: unknown): void => {
    const detail = error instanceof Error ? error.message : '';
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', message, error: detail })}\n`,
    );
  };

  const worktrees = createDaemonWorkspacePortS2Members({
    dataRoot: options.dataRoot,
  });
  const botName = async (botId: BotId): Promise<string | undefined> => {
    await core.store.loadForRead();
    const name = core.store
      .snapshot()
      .find((record) => record.botId === botId)?.name;
    return botId === APP_ADVISOR_BOT_ID ? orchestratorDisplayName(name) : name;
  };
  const composed = createCoreBotsDecisionsModule({
    dataRoot: options.dataRoot,
    isEnabled: gate.isEnabled,
    rolloutEnabled: options.rolloutEnabled,
    refreshEnabled: gate.refresh,
    botExists: async (botId: BotId): Promise<boolean> => {
      if (botId === APP_ADVISOR_BOT_ID) return true;
      await core.store.loadForRead();
      return core.store
        .snapshot()
        .some((record) => record.botId === botId && record.deletedAt === null);
    },
    readWork: async (botId) => (await options.workStore.read(botId)).items,
    brand: options.brand,
    onWritten: (botId: BotId): void => {
      core.emitEvent({ kind: 'decisions_changed', botId });
    },
    artifactRoots: (record): Promise<readonly string[]> => {
      const roots: string[] = [];
      const linked = record.content.links.worktree;
      if (linked !== undefined) {
        try {
          roots.push(worktrees.getWorktreeDir(linked.projectId, linked.taskId));
        } catch (error) {
          log('[bots] Could not resolve a decision worktree folder', error);
        }
      }
      roots.push(
        record.botId === APP_ADVISOR_BOT_ID
          ? appAdvisorHomeDir(options.dataRoot)
          : core.home.customBotHomeDir(record.botId),
      );
      return Promise.resolve(roots);
    },
    ...(options.now && { now: options.now }),
    ...(phoneAlerts && {
      alerts: {
        isEnabled: phoneAlerts.isEnabled,
        lastActiveAt: phoneAlerts.telemetrySync.lastUserActivityAt,
        send: async (alert): Promise<boolean> => {
          const name = await botName(alert.botId);
          if (name === undefined && alert.state === 'waiting') return false;
          return phoneAlerts.telemetrySync.sendDecisionAlert({
            ...alert.openedIn,
            decisionId: alert.decisionId,
            state: alert.state,
            since: alert.since,
            botName: name ?? '',
            title: alert.title,
          });
        },
      },
    }),
    canDeliver: () => owner?.ownerSubscribed() === true,
    deliver: async (message) => {
      const answer = await raiseBotOwnerRequest(
        owner,
        { action: 'owner.bots.deliverWatcherMessage', message },
        BOT_DECISIONS_OWNER_DEADLINE_MS,
      );
      if (answer.kind !== 'bots.deliverWatcherMessage')
        throw new Error(
          'Unexpected owner response for owner.bots.deliverWatcherMessage.',
        );
      return answer.outcome;
    },
    syncDirectory: async (directoryPath) => {
      await flushDirectory(directoryPath, { os: options.os });
    },
    log,
    ...(options.answerDeliveryWaitMs !== undefined && {
      answerDeliveryWaitMs: options.answerDeliveryWaitMs,
    }),
    ...(options.deliveryRetryBaseMs !== undefined && {
      deliveryRetryBaseMs: options.deliveryRetryBaseMs,
    }),
  });

  let stopped = false;
  let unsubscribeOwner: (() => void) | null = null;
  if (owner) {
    const resume = (): void => {
      void gate
        .refresh()
        .catch(() => false)
        .then(() => {
          if (stopped) return;
          void composed.linkWork();
          void composed.flush();
        });
    };
    unsubscribeOwner = owner.onOwnerChange((subscribed) => {
      if (subscribed && !stopped) resume();
    });
    if (owner.ownerSubscribed()) resume();
  }

  const unsubscribeRegistry = core.store.onCommitted(composed.recheck);

  const module: RuntimeModule = {
    ...composed.module,
    services: [
      ...(composed.module.services ?? []),
      {
        name: 'core.bots.decisions.ownerSubscription',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
            unsubscribeOwner?.();
            unsubscribeOwner = null;
            unsubscribeRegistry();
          },
        },
      },
    ],
  };
  return {
    module,
    removeBot: (botId) => composed.removeBot(botId),
  };
}
