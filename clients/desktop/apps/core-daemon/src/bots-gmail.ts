import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import { createGmailModule } from '@canopy/core-runtime/node/bots';
import type { BotId } from '@canopy/protocol/chat-targets';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import type { DaemonBotsCoreBundle } from './bots';

export function createDaemonGmail(options: {
  dataRoot: string;
  os: PlatformOperatingSystem;
  bots: DaemonBotsCoreBundle;
  /** Daemon custody can poll only for Bots stored as Personal. */
  personalOnly: boolean;
  locked: () => boolean;
  enabled: (
    key:
      | typeof CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key
      | typeof CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key
      | typeof CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key,
  ) => boolean;
}): RuntimeModule {
  const { core, gate } = options.bots;
  return createGmailModule({
    now: () => Date.now(),
    dataRoot: options.dataRoot,
    refresh: gate.refresh,
    enabled: () =>
      gate.isEnabled() &&
      options.enabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotTriggers.key),
    shellEnabled: () =>
      options.enabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModes.key) &&
      options.enabled(CLIENT_FEATURE_FLAGS.canopyDesktopBotModesShell.key),
    visible: () => core.visibility.readVisibleBots(),
    ...(options.personalOnly && {
      // The default Bot belongs to every scope. Never infer a legacy Bot's
      // owner from its pins or the current workspace.
      personalBots: async (): Promise<ReadonlySet<BotId>> => {
        await core.store.loadForRead();
        return new Set(
          core.store
            .snapshot()
            .filter(
              (bot) =>
                bot.deletedAt === null &&
                bot.kind === 'custom' &&
                bot.ownerScope?.kind === 'personal',
            )
            .map((bot) => bot.botId),
        );
      },
    }),
    settings: async (botId) => {
      const settings = await core.settings.readForArchive(botId, {
        strictRead: true,
      });
      const gmail = settings.triggers.gmail;
      return gmail?.events.new_mail === true ? gmail : null;
    },
    syncDirectory: async (folder) => {
      await flushDirectory(folder, { os: options.os });
    },
    locked: options.locked,
    log: (message) => {
      process.stderr.write(message + '\n');
    },
  });
}
