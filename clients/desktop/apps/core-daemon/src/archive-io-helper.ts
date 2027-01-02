import type { PlatformSupervisionServices } from '@canopy/core-runtime';
import {
  createArchiveIoRunner,
  type ArchiveIoHelperProcess,
  type ArchiveIoRunner,
  type ArchiveIoRunnerHost,
} from '@canopy/core-runtime/node/archive/io/archive-io-runner';
import type {
  ExecutionHostBudget,
  ExecutionHostPort,
} from '@canopy/core-platform/execution-host';
import {
  DAEMON_ARCHIVE_IO_DATA_ROOT_ENV,
  DAEMON_ARCHIVE_IO_HOST_ENTRY,
} from '@canopy/core-platform/execution-host/daemon-payload';

const DAEMON_ARCHIVE_IO_HOST_BUDGET: ExecutionHostBudget = {
  heapMb: 4096,
  rssMb: 8192,
};

export interface DaemonArchiveIoRunnerOptions {
  readonly hosts: Pick<ExecutionHostPort, 'launch'>;
  readonly dataRoot: string;
  readonly killProcessTree: PlatformSupervisionServices['killProcessTree'];
  readonly recordDiagnostic?: ArchiveIoRunnerHost['recordDiagnostic'];
}

export function createDaemonArchiveIoRunner(
  options: DaemonArchiveIoRunnerOptions,
): ArchiveIoRunner {
  return createArchiveIoRunner({
    start: () => startHelper(options),
    killProcessGroup: async (pid) => {
      await options.killProcessTree({ pid, mode: 'force' });
    },
    ...(options.recordDiagnostic && {
      recordDiagnostic: options.recordDiagnostic,
    }),
  });
}

function startHelper(
  options: DaemonArchiveIoRunnerOptions,
): ArchiveIoHelperProcess {
  const host = options.hosts.launch({
    entry: DAEMON_ARCHIVE_IO_HOST_ENTRY,
    serviceName: 'archive-io',
    env: { [DAEMON_ARCHIVE_IO_DATA_ROOT_ENV]: options.dataRoot },
    budget: DAEMON_ARCHIVE_IO_HOST_BUDGET,
  });
  return {
    postMessage: (message) => {
      try {
        host.postMessage(message);
      } catch {
        host.kill();
      }
    },
    kill: () => host.kill(),
    on: (event, listener) => host.on(event, listener),
    once: (event, listener) => host.once(event, listener),
  };
}
