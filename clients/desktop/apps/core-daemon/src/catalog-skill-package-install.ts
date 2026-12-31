import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  findLocalInstallReceipt,
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
} from '@canopy/core-runtime/node/resource-install-receipts-read';
import { wireInstalledAt } from '@canopy/core-runtime/node/pipeline/package-installs/read';
import type { PipelinePackageInstallWriter } from '@canopy/core-runtime/node/pipeline/store/daemon';
import { ResourceContextRefusal } from '@canopy/core-runtime/node/workspace/resource-context-guard';
import {
  SkillPackageInstallResultSchema,
  type SkillPackageInstallParams,
  type SkillPackageInstallResult,
  type SkillReceiptBinding,
  type CapabilityPackageInstallRecord,
} from '@canopy/protocol/canopy-core';
import {
  isResourceOwner,
  type ResourceOwner,
} from '@canopy/protocol/resource-owner';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  CapturedCollectionContextFence,
  DaemonSkillCollectionPort,
} from './catalog-collection-package-install';
import type {
  CollectionReceiptChannel,
  CollectionReservation,
} from './collection-receipt-channel';
import { resourceContextPolicy } from './resource-context-ports';

interface Snapshot {
  owner: ResourceOwner;
  hash: string;
  shareScope: SkillReceiptBinding['shareScope'];
  ownerContext: SkillReceiptBinding['ownerContext'];
  sharedByName?: string;
  ownerName?: string;
  teamName?: string;
}

function deny(): never {
  throw new ResourceContextRefusal('access-removed', true);
}

export function parseSkillSnapshot(
  raw: unknown,
  params: SkillPackageInstallParams,
): Snapshot {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !('rawSkill' in raw) ||
    typeof raw.rawSkill !== 'string' ||
    !('package' in raw) ||
    !raw.package ||
    typeof raw.package !== 'object' ||
    !('digest' in raw.package) ||
    raw.package.digest !== params.packageRef.digest ||
    !('version' in raw.package) ||
    raw.package.version !== 1
  )
    return deny();
  const hash = createHash('sha256').update(raw.rawSkill).digest('hex');
  if (!('contentHash' in raw) || raw.contentHash !== hash) return deny();
  if (params.publicShare) {
    if (
      !('externalId' in raw) ||
      raw.externalId !== params.remoteId ||
      ('scopedShare' in raw && raw.scopedShare === true) ||
      'sourceRemoteId' in raw
    )
      return deny();
    return {
      hash,
      owner: { type: 'user', id: 'local', name: null },
      shareScope: 'private',
      ownerContext: { kind: 'personal' },
    };
  }
  if (
    !('id' in raw) ||
    raw.id !== params.remoteId ||
    !('owner' in raw) ||
    !isResourceOwner(raw.owner) ||
    !('shareScope' in raw)
  )
    return deny();
  const { owner, shareScope } = raw;
  const classified = resourceContextPolicy.classifyResourceOwner(owner, {
    strict: true,
  });
  if (
    classified === 'unknown' ||
    (shareScope !== 'private' &&
      shareScope !== 'team' &&
      shareScope !== 'organization') ||
    (typeof classified === 'object') !== (shareScope !== 'private')
  )
    return deny();
  const actor = 'createdBy' in raw ? raw.createdBy : null;
  return {
    owner,
    shareScope,
    hash,
    ownerContext:
      typeof classified === 'object'
        ? { kind: 'organization', organizationId: classified.organizationId }
        : { kind: 'personal' },
    sharedByName:
      actor &&
      typeof actor === 'object' &&
      'name' in actor &&
      typeof actor.name === 'string'
        ? actor.name
        : undefined,
    ownerName:
      owner.type === 'team'
        ? (owner.organization.name ?? undefined)
        : owner.type === 'organization'
          ? (owner.name ?? undefined)
          : undefined,
    teamName: owner.type === 'team' ? (owner.name ?? undefined) : undefined,
  };
}

interface Install {
  context: CanopyHandlerContext;
  params: SkillPackageInstallParams;
  fence: CapturedCollectionContextFence;
  detail: Snapshot;
  snapshot(): Promise<Snapshot>;
  check(): Promise<void>;
  dataRoot: string;
  receipts: CollectionReceiptChannel;
  skillPort: DaemonSkillCollectionPort;
  writer: PipelinePackageInstallWriter;
  resources: Parameters<
    DaemonSkillCollectionPort['materializePackage']
  >[0]['resources'];
  verifiedBlobs: ReadonlyMap<string, Buffer>;
  previous(): Promise<CapabilityPackageInstallRecord | null>;
  restore(
    wrote: CapabilityPackageInstallRecord,
    previous: CapabilityPackageInstallRecord | null,
  ): Promise<void>;
}

// The raw import has already selected and written the primary. A package
// may add supporting files only to that copy and dependencies of this origin.
export async function installVerifiedSkillPackage(
  input: Install,
): Promise<SkillPackageInstallResult> {
  const { params, detail, context, fence, skillPort, resources } = input;
  const { skillName, remoteId, primaryRootName, packageRef } = params;
  const primaryId = 'custom:app/' + skillName;
  const file = join(input.dataRoot, RESOURCE_INSTALL_RECEIPTS_FILE_NAME);
  const accountId = fence.syncedAccountId;
  const scoped = !params.publicShare;
  const prior = await findLocalInstallReceipt(file, 'skills', primaryId);
  if (
    scoped &&
    (!accountId ||
      !prior ||
      prior.accountId !== accountId ||
      prior.receipt.remoteId !== remoteId ||
      prior.receipt.localResourceRoles?.[primaryId] === 'dependency' ||
      prior.receipt.uninstalledLocalResourceIds?.includes(primaryId))
  )
    return deny();
  if (!scoped && prior) return deny();
  const reusableIds =
    prior?.receipt.localResourceIds?.filter(
      (id) => !prior.receipt.uninstalledLocalResourceIds?.includes(id),
    ) ?? null;
  const controller = new AbortController();
  const off = fence.onInvalidate?.(() => controller.abort());
  const signal = AbortSignal.any([controller.signal, context.signal]);
  let reservation: CollectionReservation | undefined;
  let rollbackToken: string | null = null;
  let attempted:
    | {
        previous: CapabilityPackageInstallRecord | null;
        wrote: CapabilityPackageInstallRecord;
      }
    | undefined;
  let approved = false;
  let rollback = false;
  let incomplete = false;
  const checkLive = (): void => {
    signal.throwIfAborted();
    reservation?.signal.throwIfAborted();
  };
  const check = async (): Promise<void> => {
    checkLive();
    await input.check();
    checkLive();
  };
  try {
    await check();
    const installed = await skillPort.materializePackage({
      packageDigest: packageRef.digest,
      pipelineContentHash: detail.hash,
      resources,
      verifiedBlobs: input.verifiedBlobs,
      expectedPrimaryHash: detail.hash,
      primarySkill: { localName: skillName, rootName: primaryRootName },
      reusableIds,
      requireNoPendingUninstall: true,
      verifyStoredContext: false,
      signal,
      checkLive,
      onRollbackIncomplete: () => {
        incomplete = true;
      },
      beforePublish: async (folders) => {
        await check();
        const latest = await input.snapshot();
        if (
          latest.hash !== detail.hash ||
          latest.shareScope !== detail.shareScope ||
          !isSameWorkspaceContext(detail.ownerContext, latest.ownerContext) ||
          latest.owner.type !== detail.owner.type ||
          ('id' in detail.owner &&
            (!('id' in latest.owner) || detail.owner.id !== latest.owner.id))
        )
          return deny();
        const aliases: SkillReceiptBinding['folders'] = [
          { localId: primaryId, role: 'primary', hash: detail.hash },
        ];
        for (const folder of folders) {
          const localId = 'custom:app/' + folder.localName;
          const hash = resources
            .find((r) => r.id === folder.resourceId)
            ?.tree?.entries.find((e) => e.path === 'SKILL.md')?.sha256;
          if (!hash || localId === primaryId) return deny();
          const existing = aliases.find((a) => a.localId === localId);
          if (existing && existing.hash !== hash) return deny();
          if (!existing) aliases.push({ localId, hash, role: 'dependency' });
        }
        for (const { localId } of aliases) {
          const stored = await findLocalInstallReceipt(file, 'skills', localId);
          if (
            stored &&
            (!scoped ||
              stored.accountId !== accountId ||
              stored.receipt.remoteId !== remoteId ||
              stored.receipt.uninstalledLocalResourceIds?.includes(localId) ||
              !isSameWorkspaceContext(
                stored.receipt.ownerContext,
                latest.ownerContext,
              ))
          )
            return deny();
          // A newly reserved folder has no prior local owner. Its authority
          // comes from the remote owner that snapshot() just checked.
          if (
            !stored &&
            folders.some(
              (f) => f.created && 'custom:app/' + f.localName === localId,
            )
          )
            continue;
          if (scoped && !stored) return deny();
          await fence.assertStoredSkill(
            localId,
            (id) =>
              Promise.resolve(
                id === remoteId && scoped ? latest.owner : deny(),
              ),
            signal,
          );
        }
        await check();
        if (scoped && accountId) {
          reservation = await input.receipts.reserve(context, randomUUID(), {
            hash: latest.hash,
            ownerContext: latest.ownerContext,
            shareScope: latest.shareScope,
            sharedByName: latest.sharedByName,
            ownerName: latest.ownerName,
            teamName: latest.teamName,
            accountId,
            remoteId,
            context: fence.context,
            folders: aliases,
          });
        }
        await check();
        approved = true;
      },
    });
    rollbackToken = installed.rollbackToken;
    if (!approved) return deny();
    const result = SkillPackageInstallResultSchema.parse({
      supportingFilesComplete:
        !installed.keptLocalFilesTruncated && !installed.keptLocalFiles.length,
      supportingFileCount: installed.supportingFileCount,
      installedDependencies: installed.installedSkills.map(
        ({ name, localName }) => ({ name, localName }),
      ),
      uninstalledResourceLabels: installed.uninstalledResourceLabels,
      keptLocalFiles: installed.keptLocalFiles,
    });
    const previous = await input.previous();
    await check();
    const wrote: CapabilityPackageInstallRecord = {
      owner: { kind: 'skill', localId: skillName },
      originExternalId: remoteId,
      pipelineContentHash: detail.hash,
      packageDigest: packageRef.digest,
      installedAt: wireInstalledAt(new Date().toISOString()),
      supportingFilesComplete: result.supportingFilesComplete,
    };
    attempted = { previous, wrote };
    await input.writer.upsert(wrote);
    await check();
    if (rollbackToken) await skillPort.commitPackage?.(rollbackToken);
    return result;
  } catch (error) {
    try {
      if (attempted) await input.restore(attempted.wrote, attempted.previous);
      if (
        incomplete ||
        (rollbackToken &&
          !(await skillPort.rollbackPackage(rollbackToken)).rolledBack)
      )
        throw new Error('Incomplete file rollback');
      rollback = true;
    } catch {
      // If the ledger outcome is unknown, keep both files and provenance.
      throw new CanopyOperationError({
        kind: 'internal',
        code: 'core.catalog.skill.packageInstall.rollbackIncomplete',
        message: 'The skill install could not be fully rolled back.',
        retry: { kind: 'never' },
      });
    }
    throw error;
  } finally {
    off?.();
    await reservation?.settle(rollback);
  }
}
