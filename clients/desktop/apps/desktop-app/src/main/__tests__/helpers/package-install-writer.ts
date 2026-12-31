import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  ensurePrivateLockDirectory,
  withOwnerLockFile,
} from '@canopy/core-platform/owner-lock-file';
import {
  createPipelinePackageInstallWriter,
  writePipelinePackageInstallLedgerText,
  type PipelinePackageInstallWriter,
} from '@canopy/core-runtime/node/pipeline/store/daemon';
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecordV1,
  PipelinePackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import { pipelineInstallAsCapabilityRecord } from '../../pipelines/pipeline-package-install-store';

export const fixtureLedger = { write: writePipelinePackageInstallLedgerText };

function writerFor(storePath: string): PipelinePackageInstallWriter {
  return createPipelinePackageInstallWriter({
    storePath,
    lock: { ensurePrivateLockDirectory, withOwnerLockFile },
    flushDirectory,
    writeText: (target, text) => fixtureLedger.write(target, text),
  });
}
export async function upsertPipelinePackageInstall(
  storePath: string,
  record: PipelinePackageInstallRecordV1,
): Promise<void> {
  return upsertCapabilityPackageInstall(
    storePath,
    pipelineInstallAsCapabilityRecord(record),
  );
}

export async function upsertCapabilityPackageInstall(
  storePath: string,
  record: CapabilityPackageInstallRecordV1,
): Promise<void> {
  await writerFor(storePath).upsert(record);
}

export async function insertCapabilityPackageInstallIfAbsent(
  storePath: string,
  record: CapabilityPackageInstallRecordV1,
): Promise<boolean> {
  return writerFor(storePath).insertIfAbsent(record);
}

export async function repinCapabilityPackageInstallLocalContent(
  storePath: string,
  owner: CapabilityPackageInstallOwner,
  expected: string,
  next: string,
): Promise<boolean> {
  return writerFor(storePath).repinLocalContent(owner, expected, next);
}

export async function restoreCapabilityPackageInstall(
  storePath: string,
  owner: CapabilityPackageInstallOwner,
  expected: CapabilityPackageInstallRecordV1 | null,
  replacement: CapabilityPackageInstallRecordV1 | null,
): Promise<boolean> {
  return writerFor(storePath).restore(owner, expected, replacement);
}

export async function releasePackageInstalls(
  storePath: string,
  packageDigest: string,
  observed: readonly CapabilityPackageInstallRecordV1[],
): Promise<number> {
  return writerFor(storePath).releasePackage(packageDigest, observed);
}

export async function removeCapabilityPackageInstall(
  storePath: string,
  owner: CapabilityPackageInstallOwner,
  guard: {
    readonly ifRecord?: CapabilityPackageInstallRecordV1;
    ifPackageDigest?: string;
  } = {},
): Promise<void> {
  await writerFor(storePath).remove(owner, guard);
}
