import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { W5CommitLogHost } from './commit-log-host';
import { W5_LAUNCH_HEAL_OPERATIONS } from './commit-log/apply-evidence';
import { w5CommitLogLocation } from './commit-log/data-root';
import {
  ensureW5ServiceHistory,
  type W5ServiceHistoryRelocation,
} from './service-history';

const W5_DAEMON_STARTUP_TIMEOUT_MS = 20_000;

export function createW5DaemonCommitLogHost(options: {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly workerEntry: string;
  readonly confinementAddon?: string;
  readonly admission: () => Promise<void>;
  readonly syncDirectory: (path: string) => Promise<unknown>;
  readonly serviceHistoryRelocation?: W5ServiceHistoryRelocation;
  readonly startupTimeoutMs?: number | undefined;
}): W5CommitLogHost {
  const {
    canonicalDataRoot,
    os,
    admission,
    syncDirectory,
    serviceHistoryRelocation,
  } = options;
  return new W5CommitLogHost({
    ...w5CommitLogLocation(canonicalDataRoot),
    dataRoot: canonicalDataRoot,
    healCleanConflictOperations: W5_LAUNCH_HEAL_OPERATIONS,
    workerEntry: options.workerEntry,
    confinementAddon: options.confinementAddon,
    startupTimeoutMs: options.startupTimeoutMs ?? W5_DAEMON_STARTUP_TIMEOUT_MS,
    shutdownTimeoutMs: 2_500,
    workerExitWaitMs: 2_000,
    admission: async (): Promise<void> => {
      await admission();
      await ensureW5ServiceHistory(
        canonicalDataRoot,
        syncDirectory,
        os,
        serviceHistoryRelocation,
      );
      await admission();
    },
  });
}
