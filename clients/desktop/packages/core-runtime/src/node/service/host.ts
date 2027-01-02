import type { ServiceArchiveLister } from './archive';
import type {
  ServiceDaemonRoot,
  ServiceMaintenance,
  ServiceOs,
  ServicePlatform,
  ServicePlatforms,
} from './backend';
import type { ServiceDaemonPayload, ServiceMemberNames } from './members';
import type { ServiceNextRun } from './next-run';
import type { ServicePausedRuns, ServicePausedRunsTarget } from './paused-runs';
import type { ServiceRuns } from './runs';
import type {
  ServiceVaultSelectionReader,
  ServiceVaultSelector,
  ServiceVaultStatus,
} from './vault';
import type { ServiceDaemonProbe, ServiceWaitBudget } from './wait';

export interface ServiceRootReader {
  readonly dataRoot: string;
  readonly runtimeMode: string;
  readonly secureDataRoot: string;
  readonly probe: (budget?: ServiceWaitBudget) => Promise<{
    readonly daemon: ServiceDaemonProbe;
    readonly vault: ServiceVaultStatus;
  }>;
  readonly readPausedScheduledRuns: (
    expected: ServicePausedRunsTarget,
  ) => Promise<ServicePausedRuns>;
  readonly readNextScheduledRun: (
    expected: ServicePausedRunsTarget,
  ) => Promise<ServiceNextRun>;
}

export interface ServiceRuntime extends ServiceRootReader {
  readonly prepare: (signal: AbortSignal) => Promise<void>;
  readonly readRuns: (
    expected: ServicePausedRunsTarget,
  ) => Promise<ServiceRuns>;
  readonly readRunStatuses: (
    executionIds: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
}

export interface ServiceHost {
  readonly os: ServiceOs;
  readonly cliName: string;
  readonly daemonName: string;
  readonly daemonPayload: ServiceDaemonPayload;
  readonly description: string;
  readonly buildVersion: string | undefined;
  readonly packaged: boolean;
  readonly source: string | undefined;
  readonly home: string;
  readonly user: string;
  readonly build: string;
  readonly brandId: string;
  readonly arch: string;
  readonly daemonArgs: (
    root: Pick<ServiceRootReader, 'dataRoot' | 'runtimeMode'>,
  ) => readonly string[];
  readonly isOlderBuild: (build: string, than: string) => boolean;
  readonly isProbeDeadline: (error: unknown) => boolean;
  readonly listArchive: ServiceArchiveLister;
  readonly readCliVersion: (
    executable: string,
    environment: Readonly<Record<string, string>>,
  ) => Promise<string | null>;
  readonly dataOverride: () => boolean;
  readonly platforms: ServicePlatforms;
  readonly runtime: () => ServiceRuntime;
  readonly readRoot: (root: ServiceDaemonRoot) => ServiceRootReader;
  readonly readVaultSelection: ServiceVaultSelectionReader;
  readonly selectVault: ServiceVaultSelector;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export function serviceMemberNames(host: ServiceHost): ServiceMemberNames {
  const { os, cliName, daemonName, daemonPayload: payload } = host;
  return { os, cliName, daemonName, payload };
}

export interface MaintainedPlatform extends ServicePlatform {
  readonly maintenance: ServiceMaintenance;
}

export function isMaintained(
  platform: ServicePlatform,
): platform is MaintainedPlatform {
  return platform.maintenance !== undefined;
}
