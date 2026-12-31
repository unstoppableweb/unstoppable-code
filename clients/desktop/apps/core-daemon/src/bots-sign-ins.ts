import type { RuntimeModule } from '@canopy/core-runtime';
import { createCoreBotsSignInsModule } from '@canopy/core-runtime/node/bots/sign-ins-module';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { DaemonBotsCoreBundle } from './bots';

export interface DaemonBotsSignIns {
  readonly module: RuntimeModule;
  readonly forgetBot: (botId: BotId) => Promise<void>;
}

function warn(message: string, error?: unknown): void {
  const detail = error instanceof Error ? error.message : '';
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', message, error: detail })}\n`,
  );
}

export function createDaemonBotsSignIns(options: {
  readonly dataRoot: string;
  readonly botsBundle: DaemonBotsCoreBundle;
}): DaemonBotsSignIns {
  const { core, gate } = options.botsBundle;
  const { module, store } = createCoreBotsSignInsModule({
    dataRoot: options.dataRoot,
    isEnabled: gate.isEnabled,
    refreshEnabled: gate.refresh,
    liveBotIds: async (): Promise<ReadonlySet<BotId>> => {
      await core.store.loadForRead();
      return new Set(
        core.store
          .snapshot()
          .filter((record) => record.deletedAt === null)
          .map((record) => record.botId),
      );
    },
    log: warn,
  });
  return {
    module,
    forgetBot: async (botId) => {
      try {
        await store.removeBot(botId);
      } catch (error) {
        warn("Could not remove a deleted Bot's login items", error);
      }
    },
  };
}
