// CAN-9910 (Audit #430): the kill qualification child's stand-in for main's
// pipeline package route. The bundler sends every import of the route here;
// this module re-exports the real one and serves the four
// `core.pipeline.packageInstalls.*` senders in process, through the same
// locked ledger writer the daemon composes. Test-only.
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import { getPipelinePackageInstallStorePath } from '../../../lib/paths';
import {
  releasePackageInstalls,
  restoreCapabilityPackageInstall,
  insertCapabilityPackageInstallIfAbsent,
  removeCapabilityPackageInstall,
  repinCapabilityPackageInstallLocalContent,
  upsertCapabilityPackageInstall,
} from '../../../__tests__/helpers/package-install-writer';

export * from '../../../lib/daemon-pipeline-package-route';

export async function upsertPackageInstallInDaemon(
  record: CapabilityPackageInstallRecordV1,
): Promise<void> {
  await upsertCapabilityPackageInstall(
    getPipelinePackageInstallStorePath(),
    record,
  );
}

export async function removePackageInstallInDaemon(
  owner: CapabilityPackageInstallOwner,
  guard: {
    readonly ifRecord?: CapabilityPackageInstallRecordV1;
    ifPackageDigest?: string;
  } = {},
): Promise<void> {
  await removeCapabilityPackageInstall(
    getPipelinePackageInstallStorePath(),
    owner,
    guard,
  );
}

export async function insertPackageInstallIfAbsentInDaemon(
  record: CapabilityPackageInstallRecordV1,
): Promise<boolean> {
  return insertCapabilityPackageInstallIfAbsent(
    getPipelinePackageInstallStorePath(),
    record,
  );
}

export async function repinPackageInstallLocalContentInDaemon(
  owner: CapabilityPackageInstallOwner,
  expected: string,
  next: string,
): Promise<boolean> {
  return repinCapabilityPackageInstallLocalContent(
    getPipelinePackageInstallStorePath(),
    owner,
    expected,
    next,
  );
}

export async function restorePackageInstallInDaemon(
  owner: CapabilityPackageInstallOwner,
  expected: CapabilityPackageInstallRecordV1 | null,
  replacement: CapabilityPackageInstallRecordV1 | null,
): Promise<boolean> {
  return restoreCapabilityPackageInstall(
    getPipelinePackageInstallStorePath(),
    owner,
    expected,
    replacement,
  );
}

export async function releasePackageInstallsInDaemon(
  packageDigest: string,
  observed: readonly CapabilityPackageInstallRecordV1[],
): Promise<number> {
  return releasePackageInstalls(
    getPipelinePackageInstallStorePath(),
    packageDigest,
    observed,
  );
}
