import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createCoreActivityOutputPollingModule,
  type DaemonActivityOutputPoller,
  type DaemonActivityOutputPollerOptions,
} from '@canopy/core-runtime/node/activity/output-poller';

export interface DaemonActivityOutputPollingOptions {
  readonly os?: PlatformOperatingSystem | null;
  readonly poller?: DaemonActivityOutputPoller;
  readonly pollerOptions?: Partial<DaemonActivityOutputPollerOptions>;
}

/**
 * Composes `core.activity.outputPolling.{start,stop,events}` for core-daemon
 * (CAN-9912). Confines every poll open under this host's own temp folders.
 */
export function createDaemonActivityOutputPollingModule(
  options: DaemonActivityOutputPollingOptions = {},
): RuntimeModule {
  if (options.poller) {
    return createCoreActivityOutputPollingModule({ poller: options.poller });
  }
  const os =
    options.pollerOptions?.os !== undefined
      ? options.pollerOptions.os
      : options.os !== undefined
        ? options.os
        : hostOperatingSystem();
  return createCoreActivityOutputPollingModule({
    pollerOptions: {
      ...options.pollerOptions,
      os,
    },
  });
}
