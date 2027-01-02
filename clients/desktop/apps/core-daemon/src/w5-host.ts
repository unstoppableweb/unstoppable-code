import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { type W5ServiceHistoryRelocation } from '@canopy/core-runtime/node/w5/service-history';
import type { W5ReceiptStore } from '@canopy/core-runtime/node/w5/keyed-operation';
import path from 'node:path';
import {
  createCoreEventsModule,
  type PlatformOperatingSystem,
  type RuntimeModule,
  type RuntimeService,
} from '@canopy/core-runtime';
import {
  createW5CommitEventSource,
  type W5CommitEventHost,
  type W5CommitEventSource,
} from '@canopy/core-runtime/node/w5/commit-events';
import { createW5DaemonCommitLogHost } from '@canopy/core-runtime/node/w5/daemon-host-composition';
import type { W5CommitLogHostPort } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import {
  CORE_WORKSPACE_CHANGED_EVENT,
  CORE_WORKSPACE_EVENT_FAMILY,
} from '@canopy/protocol/canopy-core';
import {
  companionDirectory,
  daemonHostLocation,
  daemonOwnedChildAddon as daemonW5ConfinementAddon,
} from './companion-paths';
import { DAEMON_W5_HOST_SERVICE } from './w5-host-health';
import { DAEMON_W5_WORKER_FILE } from './w5-worker-file';

export type DaemonW5HostStop = 'stopped' | 'unconfirmed';

export interface DaemonW5HostOptions {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly admission: () => Promise<void>;
  readonly workerEntry?: string;
  readonly daemonEpoch?: string;
  readonly eventFamilies?: readonly string[];
  readonly confinementAddon?: string;
  readonly serviceHistoryRelocation?: W5ServiceHistoryRelocation;
  readonly startupTimeoutMs?: number;
  readonly getReceiptStore?: (store: W5ReceiptStore) => W5ReceiptStore;
}

export interface DaemonW5Host {
  readonly getReceiptStore?: (store: W5ReceiptStore) => W5ReceiptStore;
  readonly port: W5CommitLogHostPort;
  readonly events?: W5CommitEventSource;
  readonly modules?: readonly RuntimeModule[];
  readonly service: RuntimeService;
  open(): Promise<void>;
  stop(exitDeadline?: number): Promise<DaemonW5HostStop>;
}

export type CreateDaemonW5Host = (options: DaemonW5HostOptions) => DaemonW5Host;

export function daemonW5WorkerEntry(location = daemonHostLocation()): string {
  return path.join(companionDirectory(path, location), DAEMON_W5_WORKER_FILE);
}

export { daemonOwnedChildAddon as daemonW5ConfinementAddon } from './companion-paths';
export type { DaemonLocation as DaemonW5Location } from './companion-paths';

export function composeDaemonW5Events(
  host: W5CommitEventHost,
  daemonEpoch: string,
  eventFamilies: readonly string[] = [],
): Pick<Required<DaemonW5Host>, 'events' | 'modules'> {
  const events = createW5CommitEventSource({ host, epoch: daemonEpoch });
  return {
    events,
    modules: [
      createCoreEventsModule({
        journal: events.journal,
        families: [CORE_WORKSPACE_EVENT_FAMILY, ...eventFamilies],
        unserved: [CORE_WORKSPACE_CHANGED_EVENT],
      }),
    ],
  };
}

export const createDaemonW5Host: CreateDaemonW5Host = (options) => {
  const host = createW5DaemonCommitLogHost({
    canonicalDataRoot: options.canonicalDataRoot,
    os: options.os,
    workerEntry: options.workerEntry ?? daemonW5WorkerEntry(),
    confinementAddon: options.confinementAddon ?? daemonW5ConfinementAddon(),
    admission: options.admission,
    syncDirectory: flushDirectory,
    serviceHistoryRelocation: options.serviceHistoryRelocation,
    startupTimeoutMs: options.startupTimeoutMs,
  });
  const stop = async (exitDeadline?: number): Promise<DaemonW5HostStop> => {
    await host.shutdown(exitDeadline);
    return host.runningWorkerCount === 0 ? 'stopped' : 'unconfirmed';
  };
  return {
    port: host,
    ...(options.getReceiptStore && {
      getReceiptStore: options.getReceiptStore,
    }),
    ...(options.daemonEpoch !== undefined &&
      composeDaemonW5Events(host, options.daemonEpoch, options.eventFamilies)),
    open: async (): Promise<void> => {
      await host.recoveryReport();
    },
    service: {
      name: DAEMON_W5_HOST_SERVICE,
      plane: 'core',
      required: true,
      stop: {
        7: () => host.shutdown(),
      },
    },
    stop,
  };
};
