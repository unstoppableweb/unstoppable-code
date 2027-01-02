import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import type { ConfigCommitEvents } from '@canopy/core-runtime/node/preferences/commit-events';
import { createCoreConfigUpdateHandlers } from '@canopy/core-runtime/node/preferences/config-update';
import type { DaemonPreferences } from '@canopy/core-runtime/node/preferences/daemon-document';
import {
  CONFIG_GRANTS,
  CORE_CONFIG_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { createDaemonPreferenceThinkingLevels } from './preference-model-facts';
import type { WriteLatch } from './write-latch';

export const DAEMON_CONFIG_UPDATE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CONFIG_GRANTS.write];

export function createDaemonConfigUpdateModule(
  preferences: DaemonPreferences,
  latch: Pick<WriteLatch, 'admit'>,
  events: ConfigCommitEvents,
): RuntimeModule {
  const handlers = createCoreConfigUpdateHandlers({
    preferences,
    events,
    thinkingLevelsForModel: createDaemonPreferenceThinkingLevels(),
    admitWrite: () => latch.admit('client'),
  });
  return defineRuntimeModule({
    name: 'core.config.update',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CONFIG_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
