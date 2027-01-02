import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import { createChatPluginModule } from '@canopy/core-runtime/node/catalog/chat-plugins/module';
import { projectClaudePluginForLaunch } from '@canopy/execution-engine/node/plugins/claude-mod-projection';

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
