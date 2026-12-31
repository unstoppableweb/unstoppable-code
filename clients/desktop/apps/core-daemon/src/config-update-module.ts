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

/**
 * Grant added to the launching desktop's proven peer connection when the
 * daemon serves `core.config.update` (CAN-9905). `core.config.read` is
 * already in `DAEMON_PREFERENCE_CALLER_GRANTS`; this adds `core.config.write`
 * exclusively to the proven desktop peer, never to windows or other clients.
 * The runtime profiles admit `core.config.update` in authority mode, so this
 * grant is the only gate: no other grant source may hand out
 * `core.config.write`.
 */
export const DAEMON_CONFIG_UPDATE_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CONFIG_GRANTS.write];

/**
 * `core.config.update` over the daemon's preferences repository (CAN-9905).
 * Shares the preference document's write latch and `core.config` commit event
 * publisher so Electron main's daemon preference client sees every committed
 * namespace update.
 */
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
