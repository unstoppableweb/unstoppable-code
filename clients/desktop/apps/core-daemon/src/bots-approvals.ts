import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import { createCoreBotsApprovalsModule } from '@canopy/core-runtime/node/bots/approvals-module';
import { syncBotDirectory } from '@canopy/core-runtime/node/bots/registry-store';
import type { PipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline';
import { raiseBotOwnerRequest } from './bots-monitors-proposals';
import type { DaemonBotsCoreBundle } from './bots';

const BOT_APPROVAL_OWNER_DEADLINE_MS = 30_000;

/**
 * CAN-10157 (Bot modes S6b): serves `core.bots.approvals.*` and delivers
 * their notices into Bot chats through Electron main's
 * `owner.bots.deliverWatcherMessage`, as proposal notices are. Owed notices
 * are flushed when the owner subscribes (daemon start, reconnect) and after
 * each answer.
 */
export function createDaemonBotsApprovalsModule(options: {
  readonly dataRoot: string;
  /** The host OS: Windows flushes the approvals folder read-write (CAN-10870). */
  readonly os: PlatformOperatingSystem;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly brand: {
    readonly displayName: string;
    readonly toolNamespace: string;
  };
  readonly owner?: Pick<
    PipelineOwnerChannel,
    'broker' | 'ownerSubscribed' | 'onOwnerChange'
  >;
}): RuntimeModule {
  const owner = options.owner;
  const composed = createCoreBotsApprovalsModule({
    dataRoot: options.dataRoot,
    isEnabled: options.botsBundle.gate.isEnabled,
    refreshEnabled: options.botsBundle.gate.refresh,
    brand: options.brand,
    syncDirectory: (directoryPath) =>
      syncBotDirectory(directoryPath, options.os),
    deliverWatcherMessage: async (message) => {
      const answer = await raiseBotOwnerRequest(
        owner,
        { action: 'owner.bots.deliverWatcherMessage', message },
        BOT_APPROVAL_OWNER_DEADLINE_MS,
      );
      if (answer.kind !== 'bots.deliverWatcherMessage') {
        throw new Error(
          'Unexpected owner response for owner.bots.deliverWatcherMessage.',
        );
      }
      return answer.outcome;
    },
  });

  let stopped = false;
  let unsubscribe: (() => void) | null = null;
  if (owner) {
    const flush = (): void => {
      void options.botsBundle.gate
        .refresh()
        .catch(() => false)
        .then((enabled) => {
          if (!stopped && enabled) void composed.notices.flush();
        });
    };
    unsubscribe = owner.onOwnerChange((subscribed) => {
      if (subscribed && !stopped) flush();
    });
    if (owner.ownerSubscribed()) flush();
  }

  return {
    ...composed.module,
    services: [
      ...(composed.module.services ?? []),
      {
        name: 'core.bots.approvals.ownerSubscription',
        plane: 'core',
        stop: {
          3: (): void => {
            stopped = true;
            unsubscribe?.();
            unsubscribe = null;
          },
        },
      },
    ],
  };
}
