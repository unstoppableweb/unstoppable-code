import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import { createChatPluginModule } from '@canopy/core-runtime/node/catalog/chat-plugins/module';
import { projectClaudePluginForLaunch } from '@canopy/execution-engine/node/plugins/claude-mod-projection';

/**
 * CAN-9911: core-daemon is the sole writer of `<data>/chat-plugins`
 * (storage row `chat_plugins`) on macOS, Linux and Windows. Electron main
 * resolves each launch's skills and plugins and asks for the generated
 * folders over `core.catalog.chatPlugin.*`.
 */
export function createDaemonChatPluginBundle(options: {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
}): ReturnType<typeof createChatPluginModule> {
  return createChatPluginModule({
    dataRoot: options.canonicalDataRoot,
    platform: options.os,
    projectForLaunch: (projection) => projectClaudePluginForLaunch(projection),
  });
}

export function createDaemonChatPluginModule(options: {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
}): RuntimeModule {
  return createDaemonChatPluginBundle(options).module;
}
