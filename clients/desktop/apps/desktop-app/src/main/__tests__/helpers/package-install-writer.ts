import { flushDirectory } from '@canopy/core-platform/directory-flush';
// Test-only adapter for seeding isolated ledgers and driving crash qualification.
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

/**
 * Records fallback provenance without replacing a package install that won
 * the same owner race; the check runs under the ledger lock.
 */
export async function insertCapabilityPackageInstallIfAbsent(
  storePath: string,
  record: CapabilityPackageInstallRecordV1,
): Promise<boolean> {
  return writerFor(storePath).insertIfAbsent(record);
}

/**
 * Moves an install's local content pin from `expected` to `next` while it
 * still pins `expected`; true when the pin moved.
 */
export async function repinCapabilityPackageInstallLocalContent(
  storePath: string,
  owner: CapabilityPackageInstallOwner,
  expected: string,
  next: string,
): Promise<boolean> {
  return writerFor(storePath).repinLocalContent(owner, expected, next);
}

export async function removePipelinePackageInstall(
  storePath: string,
  localPipelineId: string,
): Promise<void> {
  return removeCapabilityPackageInstall(storePath, {
    kind: 'pipeline',
    localPipelineId,
  });
}

/** Compare-and-swap of one owner's row, in process (see the writer). */
export async function restoreCapabilityPackageInstall(
  storePath: string,
  owner: CapabilityPackageInstallOwner,
  expected: CapabilityPackageInstallRecordV1 | null,
  replacement: CapabilityPackageInstallRecordV1 | null,
): Promise<boolean> {
  return writerFor(storePath).restore(owner, expected, replacement);
}

/** One-write package release, in process (see the writer). */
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
