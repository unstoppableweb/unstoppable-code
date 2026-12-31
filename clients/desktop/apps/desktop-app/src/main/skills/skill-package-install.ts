// Materialize skill trees for other package subjects that still use the
// desktop package cache. Shared skill packages go directly to the daemon
// through installSkillPackageInDaemon.
// The `<data>/pipeline-package-installs.json` ledger row is written through
// `core.pipeline.packageInstalls.upsert` on `core-daemon` (CAN-9910), and a
// failed install restores the previous row through
// `core.pipeline.packageInstalls.restore`.
// ---------------------------------------------------------------------------

import {
  PackagePublishRefusedError,
  openPackagePublishGate,
  type PackagePublishFolder,
} from './skill-package-publish-gates';
import {
  CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
  capabilityPackageBindingKey,
  isSafeCapabilityPackagePath,
  type PipelinePackageManifestV1,
  type PipelinePackageRef,
  type PipelinePackageResource,
} from '@canopy/protocol/pipelines';
import { installPipelinePackageAtomically } from '@canopy/desktop-shared/node';
import { getDataDir, getPipelinePackagesDir } from '../lib/paths';
import {
  restorePackageInstallInDaemon,
  upsertPackageInstallInDaemon,
} from '../lib/daemon-pipeline-package-route';
import { findCapabilityPackageInstallByOwner } from '../pipelines/pipeline-package-install-store';
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import type { PipelinePackageDownload } from '../pipelines/canopy-server-client';
import {
  materializeSkillPackageInDaemon,
  removeMaterializedSkillFolderInDaemon,
  rollbackSkillPackageInDaemon,
} from '../lib/daemon-skill-write-route';
import { assertSkillContextSnapshot } from './resource-lanes';

function assertSafeSkillFolderName(value: string, field: string): void {
  if (
    value.length === 0 ||
    value.length > 255 ||
    value.includes('/') ||
    value.includes('\\') ||
    value === '.' ||
    value === '..' ||
    !isSafeCapabilityPackagePath(value)
  ) {
    throw new Error(`Invalid ${field}`);
  }
}

function assertNewSkillFolderName(value: string, field: string): void {
  assertSafeSkillFolderName(value, field);
  if (value.startsWith('.')) throw new Error(`Invalid ${field}`);
}

/** One worst-case bounded cloud read (about 110 s) plus a margin. */
export const MATERIALIZATION_CHECK_BUDGET_MS = 120_000;
/** The serialized checks ran out of time; nothing was written. */
export class MaterializationCheckTimeoutError extends Error {}

export interface InstallSubjectCapabilityPackageRequest {
  owner: CapabilityPackageInstallOwner;
  originExternalId?: string;
  packageRef: PipelinePackageRef;
  download: PipelinePackageDownload;
  fetchBlob(sha256: string): Promise<Uint8Array>;
  localContentHash?: string;
  finalizeInstall?(
    result: InstallSubjectCapabilityPackageResult,
  ): Promise<string | undefined>;
  rollbackFinalization?(): Promise<void>;
  onSkillFolderReserved?(folder: ReservedSkillFolder): Promise<void>;
  serializeMaterialization?: <T>(run: () => Promise<T>) => Promise<T>;
  checkBeforeMaterialization?(expired: () => boolean): Promise<void>;
  /** The caller's cancel: sent with the materialize request and checked in the publish gate. */
  signal?: AbortSignal;
  /** The caller's deadline (epoch ms): the daemon stops copying at it and rolls back. */
  deadlineAtMs?: number;
  primarySkill?: {
    localName: string;
    rootName: string;
  };
  skillContext?: {
    snapshot: string;
  };
}

/** A local skill folder an install is about to write a packaged tree into. */
export interface ReservedSkillFolder {
  resourceId: string;
  localName: string;
  created: boolean;
  files: Array<{ path: string; sha256: string }>;
}

export interface InstallSubjectCapabilityPackageResult {
  supportingFileCount: number;
  installedSkills: Array<{
    name: string;
    localName: string;
    resourceId: string;
  }>;
  uninstalledResourceLabels: string[];
  keptLocalFiles: string[];
  /** Kept files the bounded result left out (CAN-9911 NEW-SEC-1). */
  keptLocalFilesTruncated: boolean;
}

/** How a publish gate refusal crosses the wire (kept distinct). */
async function publishRefusalReason(
  error: unknown,
): Promise<PackagePublishRefusedError['reason']> {
  const { CollectionInstallConflictError } =
    await import('../collections/collection-handlers');
  if (error instanceof CollectionInstallConflictError) return 'changed';
  const { shareFailureFromError } =
    await import('../sharing/share-operation-result');
  const { kind } = shareFailureFromError(error, 'prepare', {
    writeSent: false,
  });
  if (kind === 'conflict') return 'changed';
  if (kind === 'connection' || kind === 'unavailable') return 'unavailable';
  return 'failed';
}

export async function installSubjectCapabilityPackage(
  request: InstallSubjectCapabilityPackageRequest,
): Promise<InstallSubjectCapabilityPackageResult> {
  const primarySkill = request.primarySkill;
  const download = request.download;
  const snapshot = request.skillContext?.snapshot;
  let bound: PipelinePackageResource[] = [];
  let rollbackToken: string | null = null;
  const result: InstallSubjectCapabilityPackageResult = {
    supportingFileCount: 0,
    installedSkills: [],
    uninstalledResourceLabels: [],
    keptLocalFiles: [],
    keptLocalFilesTruncated: false,
  };
  let attemptedInstall:
    | {
        readonly previous: CapabilityPackageInstallRecordV1 | null;
        readonly wrote: CapabilityPackageInstallRecordV1;
      }
    | undefined;

  try {
    if (primarySkill) {
      assertNewSkillFolderName(primarySkill.localName, 'skillName');
      assertSafeSkillFolderName(primarySkill.rootName, 'primaryRootName');
    }
    if (download.digest !== request.packageRef.digest) {
      throw new Error(
        'The capability package changed. Refresh and review it before installing.',
      );
    }
    bound = subjectResources(download.manifest);
    await installPipelinePackageAtomically({
      packagesRoot: getPipelinePackagesDir(),
      digest: download.digest,
      manifest: download.manifest,
      fetchBlob: (sha256) => request.fetchBlob(sha256),
    });
  } catch (error) {
    return rollBack(error);
  }

  const serialize =
    request.serializeMaterialization ??
    (<T>(run: () => Promise<T>): Promise<T> => run());

  await serialize(async () => {
    try {
      // CAN-9911: the daemon calls this gate with every folder reserved
      // (empty) and before it copies any file: the share is rechecked after
      // its queue and hosted lookups, and every receipt is recorded first.
      let approved = false;
      // The gate's own refusal (a share conflict, a hosted outage): rethrown
      // as is when the daemon reports the refused publish, so the caller's
      // typed outcome survives the round trip.
      let gateError: unknown;
      const gate = openPackagePublishGate(async (folders) => {
        try {
          await approvePublish(folders);
        } catch (error) {
          gateError = error;
          throw new PackagePublishRefusedError(
            await publishRefusalReason(error),
            error,
          );
        }
      });
      const approvePublish = async (
        folders: readonly PackagePublishFolder[],
      ): Promise<void> => {
        if (
          request.serializeMaterialization &&
          request.checkBeforeMaterialization
        ) {
          await withinCheckBudget((expired) =>
            request.checkBeforeMaterialization
              ? request.checkBeforeMaterialization(expired)
              : Promise.resolve(),
          );
        } else if (request.checkBeforeMaterialization) {
          await request.checkBeforeMaterialization(() => false);
        }
        for (const folder of folders) {
          // The file lists are the verified manifest tree this install sent.
          const reservedResource = bound.find(
            (resource) => resource.id === folder.resourceId,
          );
          const reservedTree = reservedResource
            ? preferredTree(reservedResource)
            : undefined;
          const files = (reservedTree?.entries ?? []).map((entry) => ({
            path: entry.path,
            sha256: entry.sha256,
          }));
          await request.onSkillFolderReserved?.({
            resourceId: folder.resourceId,
            localName: folder.localName,
            created: folder.created,
            files,
          });
          if (snapshot !== undefined)
            await assertSkillContextSnapshot(snapshot);
        }
        request.signal?.throwIfAborted();
        approved = true;
      };
      let materialized: Awaited<
        ReturnType<typeof materializeSkillPackageInDaemon>
      >;
      try {
        materialized = await materializeSkillPackageInDaemon(
          {
            packageDigest: download.digest,
            pipelineContentHash: download.manifest.pipelineContentHash,
            resources: bound.map((resource) => {
              const tree =
                resource.kind === 'standalone_skill'
                  ? preferredTree(resource)
                  : undefined;
              return {
                id: resource.id,
                kind:
                  resource.kind === 'standalone_skill'
                    ? 'standalone_skill'
                    : 'other',
                displayName: resource.displayName,
                tree: tree
                  ? {
                      provider: tree.provider,
                      rootName: tree.rootName,
                      entries: tree.entries.map((entry) => ({
                        path: entry.path,
                        sha256: entry.sha256,
                        mode: entry.mode === 'execute' ? 'execute' : 'regular',
                      })),
                    }
                  : null,
              };
            }),
            primarySkill: primarySkill ?? null,
            reusableIds: null,
            requireNoPendingUninstall: Boolean(
              request.serializeMaterialization,
            ),
            verifyStoredContext: snapshot !== undefined,
            publishGateId: gate.gateId,
          },
          request.signal,
          request.deadlineAtMs,
        );
      } catch (error) {
        throw gateError ?? error;
      } finally {
        gate.close();
      }
      // A daemon that published without asking is refused (fail closed).
      if (!approved)
        throw new Error('The skill package was published without approval.');

      rollbackToken = materialized.rollbackToken;
      result.supportingFileCount = materialized.supportingFileCount;
      result.installedSkills.push(...materialized.installedSkills);
      result.uninstalledResourceLabels.push(
        ...materialized.uninstalledResourceLabels,
      );
      result.keptLocalFiles.push(...materialized.keptLocalFiles);
      result.keptLocalFilesTruncated = materialized.keptLocalFilesTruncated;

      if (snapshot !== undefined) await assertSkillContextSnapshot(snapshot);
      const localContentHash = request.finalizeInstall
        ? await request.finalizeInstall(result)
        : request.localContentHash;
      const previousInstall = await findCapabilityPackageInstallByOwner(
        getDataDir(),
        request.owner,
      );
      const installRecord: CapabilityPackageInstallRecordV1 = {
        owner: request.owner,
        ...(request.originExternalId
          ? { originExternalId: request.originExternalId }
          : {}),
        ...(localContentHash ? { localContentHash } : {}),
        pipelineContentHash: download.manifest.pipelineContentHash,
        packageDigest: download.digest,
        installedAt: new Date().toISOString(),
        ...(request.owner.kind === 'skill'
          ? {
              supportingFilesComplete:
                result.keptLocalFiles.length === 0 &&
                !result.keptLocalFilesTruncated,
            }
          : {}),
      };
      attemptedInstall = {
        previous: previousInstall,
        wrote: installRecord,
      };
      await upsertPackageInstallInDaemon(installRecord);
    } catch (error) {
      await rollBack(error);
    }
  });
  return result;

  async function rollBack(error: unknown): Promise<never> {
    const rollbackErrors: unknown[] = [];
    if (attemptedInstall !== undefined) {
      const { previous, wrote } = attemptedInstall;
      let ledgerConfirmed = false;
      try {
        const restored = await restorePackageInstallInDaemon(
          wrote.owner,
          wrote,
          previous,
        );
        if (restored) {
          ledgerConfirmed = true;
        } else {
          // Fine only if our write never landed and the ledger still holds previous.
          const unchanged = await restorePackageInstallInDaemon(
            wrote.owner,
            previous,
            previous,
          );
          if (unchanged) {
            ledgerConfirmed = true;
          } else {
            rollbackErrors.push(
              new Error(
                'The package install ledger changed before rollback could restore it.',
              ),
            );
          }
        }
      } catch (restoreError) {
        // The restore's outcome is unknown. A visible previous row proves
        // nothing: a renamed but unflushed upsert, or one still in flight,
        // can land after this read. Keep the skill files (fail closed).
        rollbackErrors.push(restoreError);
      }
      if (!ledgerConfirmed) {
        const message =
          error instanceof Error ? error.message : 'Install failed';
        const rollbackMessage = rollbackErrors
          .map((rollbackError) =>
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError),
          )
          .join('; ');
        throw new Error(
          `${message}; rollback was incomplete: ${rollbackMessage}`,
        );
      }
    }
    const token = rollbackToken;
    rollbackToken = null;
    const rollbackResults = await Promise.allSettled([
      ...(request.rollbackFinalization
        ? [Promise.resolve().then(() => request.rollbackFinalization?.())]
        : []),
      // A token the daemon no longer holds, or files it had to keep, is an
      // incomplete rollback, never a silent success.
      ...(token !== null
        ? [
            rollbackSkillPackageInDaemon(token).then((rolledBack) => {
              if (!rolledBack)
                throw new Error(
                  'Some installed skill files could not be removed',
                );
            }),
          ]
        : []),
    ]);
    for (const entry of rollbackResults) {
      if (entry.status === 'rejected') rollbackErrors.push(entry.reason);
    }
    if (rollbackErrors.length > 0) {
      const message = error instanceof Error ? error.message : 'Install failed';
      const rollbackMessage = rollbackErrors
        .map((rollbackError) =>
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError),
        )
        .join('; ');
      throw new Error(
        `${message}; rollback was incomplete: ${rollbackMessage}`,
      );
    }
    throw error;
  }
}

function subjectResources(
  manifest: PipelinePackageManifestV1,
): PipelinePackageResource[] {
  const byId = new Map(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const rootIds =
    manifest.bindings.find(
      (binding) =>
        capabilityPackageBindingKey(binding) ===
        CAPABILITY_PACKAGE_SUBJECT_BINDING_KEY,
    )?.resourceIds ?? [];
  const seen = new Set<string>();
  const pending = [...rootIds];
  const resolved: PipelinePackageResource[] = [];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const resource = byId.get(id);
    if (!resource) continue;
    resolved.push(resource);
    pending.push(...resource.dependencyResourceIds);
  }
  return resolved;
}

function preferredTree(
  resource: PipelinePackageResource,
): PipelinePackageResource['trees'][number] | undefined {
  return (
    resource.trees.find((tree) => tree.provider === 'claude') ??
    resource.trees[0]
  );
}

export function removeMaterializedSkillFolder(
  localName: string,
  files: readonly { path: string; sha256: string }[],
): Promise<'removed' | 'kept' | 'missing'> {
  assertSafeSkillFolderName(localName, 'skillName');
  return removeMaterializedSkillFolderInDaemon(localName, files);
}

async function withinCheckBudget<T>(
  work: (expired: () => boolean) => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(
        new MaterializationCheckTimeoutError(
          "Couldn't re-check the package in time. Try again.",
        ),
      );
    }, MATERIALIZATION_CHECK_BUDGET_MS);
  });
  try {
    return await Promise.race([work(() => timedOut), expired]);
  } finally {
    clearTimeout(timer);
  }
}
