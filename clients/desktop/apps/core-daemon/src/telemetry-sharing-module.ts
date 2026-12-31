import { defineRuntimeModule, type RuntimeModule } from '@canopy/core-runtime';
import type {
  DaemonPreferences,
  DaemonStoredPreferences,
} from '@canopy/core-runtime/node/preferences/daemon-document';
import {
  createCloudAccountTelemetrySharingPort,
  createCoreConfigTelemetrySharingHandlers,
  createInactiveTelemetrySharingCloudAccountPort,
  type TelemetrySharingCloudAccountPort,
} from '@canopy/core-runtime/node/preferences/telemetry-sharing-enable';
import {
  CORE_CONFIG_TELEMETRY_SHARING_GRANTS,
  CORE_CONFIG_TELEMETRY_SHARING_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_TELEMETRY_SHARING_OPERATIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { WriteLatch } from './write-latch';

export {
  CORE_CONFIG_TELEMETRY_SHARING_OPERATIONS,
  createCloudAccountTelemetrySharingPort,
  createInactiveTelemetrySharingCloudAccountPort,
};

/**
 * Grant added only to the launching desktop's proven peer connection when the
 * daemon serves `core.config.telemetrySharing.enable` (CAN-9905 / CAN-6997).
 * Never granted to ordinary same-user peers, renderer windows, or remote clients.
 */
export const DAEMON_TELEMETRY_SHARING_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [CORE_CONFIG_TELEMETRY_SHARING_GRANTS.write];

export interface CreateDaemonTelemetrySharingModuleOptions {
  readonly preferences: DaemonPreferences;
  readonly latch: Pick<WriteLatch, 'admit'>;
  readonly cloudAccount: TelemetrySharingCloudAccountPort;
  readonly onCommitted?: (change: {
    readonly previous: DaemonStoredPreferences;
    readonly next: DaemonStoredPreferences;
  }) => void;
  readonly now?: () => Date;
}

/**
 * `core.config.telemetrySharing.enable` over the daemon's preferences document
 * and CAN-6997 cloud-account custody seam (CAN-9905).
 */
export function createDaemonTelemetrySharingModule(
  options: CreateDaemonTelemetrySharingModuleOptions,
): RuntimeModule {
  const handlers = createCoreConfigTelemetrySharingHandlers({
    preferences: options.preferences,
    cloudAccount: options.cloudAccount,
    admitWrite: () => options.latch.admit('client'),
    ...(options.onCommitted ? { onCommitted: options.onCommitted } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return defineRuntimeModule({
    name: 'core.config.telemetrySharing',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CONFIG_TELEMETRY_SHARING_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: handlers.instructions,
      streams: {},
    },
  });
}
