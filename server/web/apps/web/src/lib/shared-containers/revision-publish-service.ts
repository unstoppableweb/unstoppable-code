import {
  assertPackageHoldsNoMemberSecret,
  resolveCommittedPackageUpload,
  PipelinePackageServiceError,
} from '@/lib/pipelines/pipeline-package-service';
import {
  REVISION_DETAIL_INCLUDE,
  projectSharedContainerRevision,
} from './revision-detail';
import { randomUUID } from 'node:crypto';
import {
  ARTIFACT_CRYPTO_SCHEME,
  ciphertextLengthFor,
} from '@canopy/artifact-crypto';
import type {
  SharedContainerArtifactDetail,
  SharedContainerCommitRevisionRequest,
  SharedContainerCommitRevisionResponse,
  SharedContainerDownloadUrlsResponse,
  SharedContainerFetchRevisionResponse,
  SharedContainerManifest,
  SharedContainerErrorCode,
  SharedContainerStageRevisionRequest,
  SharedContainerStageRevisionResponse,
} from '@canopy/protocol/shared-containers';
import {
  isSharedContainerPackageAttachment,
  MAX_SHARED_CONTAINER_ARTIFACT_BYTES,
  MAX_SHARED_CONTAINER_ARTIFACTS_PER_REVISION,
  MAX_SHARED_CONTAINER_DOWNLOAD_ARTIFACTS,
  MAX_SHARED_CONTAINER_RETAINED_REVISIONS,
  MAX_SHARED_CONTAINER_REVISION_BYTES,
  MAX_SHARED_CONTAINER_TITLE_LENGTH,
  SHARED_CONTAINER_CONTENT_REPRESENTATIONS,
  SHARED_CONTAINER_CLEANUP_IN_PROGRESS_ERROR_CODE,
  SHARED_CONTAINER_STAGE_ALREADY_COMMITTED_ERROR_CODE,
  SHARED_CONTAINER_UPLOAD_TARGET_REFRESH_EXHAUSTED_ERROR_CODE,
  SHARED_CONTAINER_PACKAGE_UPLOAD_EXPIRED_ERROR_CODE,
  SHARED_CONTAINER_PARENT_PACKAGE_UNAVAILABLE_ERROR_CODE,
} from '@canopy/protocol/shared-containers';
import {
  canPublishSharedResource,
  type CurrentCanopyApiUser,
} from '@/lib/canopy-api-auth';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';
import {
  resolveContainerAccess,
  sharingPolicyProhibitsArtifactTransfer,
} from './container-auth';
import {
  lockAuthorizedSourceWorktree,
  mapConcurrentGrantError,
} from './grant-service';
import { authorizeOrg } from './container-service';
import {
  markObjectsForDeletion,
  reserveObjectKeysForPublication,
  retireRevisions,
  rescueObjectKeys,
} from './artifact-reference-service';
import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';
import { SharedContainerServiceError } from './shared-container-errors';
import { isSharedContainerPublicationDisabled } from './publication-config';
import { consumeSharedContainerDownloadRateLimit } from './download-rate-limit';
import {
  createSharedContainerArtifactKey,
  unwrapSharedContainerArtifactKey,
} from './artifact-key-service';
import {
  SHARED_CONTAINER_COMMIT_IDEMPOTENCY_TTL_MS,
  SHARED_CONTAINER_STAGING_SESSION_TTL_MS,
} from './shared-container-retention';
import {
  composeRevisionObjectKey,
  composeStagedObjectKey,
  parseSharedContainerObjectKey,
} from './storage/shared-container-object-key';
import {
  createSharedContainerDownloadTargets,
  createSharedContainerUploadTargets,
  mapSharedContainerStorageOperations,
  promoteSharedContainerObject,
  SharedContainerObjectVerificationError,
  verifySharedContainerObject,
  writeSharedContainerManifest,
} from './storage/shared-container-storage';
import { containerAnchorKey } from './container-anchor';

const INTERNAL_MANIFEST_PATH = '.__canopy/revision-manifest.json';
const MAX_PATH_LENGTH = 1024;
const MAX_SOURCE_DEVICE_ID_LENGTH = 128;
const MAX_ARTIFACT_SIZE_DECIMAL_DIGITS = String(
  MAX_SHARED_CONTAINER_ARTIFACT_BYTES,
).length;
const MAX_OPEN_STAGING_SESSIONS_PER_CONTAINER = 10;
const MAX_UPLOAD_TARGET_REFRESHES_PER_SESSION = 2;
const MAX_STAGE_SESSION_PRUNE_BATCH = 100;
const PUBLICATION_TRANSACTION_OPTIONS = {
  maxWait: 5_000,
  timeout: 120_000,
} as const;
const SHARING_POLICY_SELECT = {
  enforceMemberDataSharing: true,
  enforceSyncTranscripts: true,
  enforceSyncPlans: true,
  enforceSyncMetadata: true,
  enforceSyncSummaries: true,
} as const;

class SharedContainerPublicationOwnershipConflictError extends SharedContainerServiceError {
  constructor(message: string, code?: SharedContainerErrorCode) {
    super(409, message, code);
    this.name = 'SharedContainerPublicationOwnershipConflictError';
  }
}

async function assertOrganizationAllowsArtifactTransfer(
  client: Pick<typeof prisma, 'organizationConfig'>,
  organizationId: number,
): Promise<void> {
  const config = await client.organizationConfig.findUnique({
    where: { organizationId },
    select: SHARING_POLICY_SELECT,
  });
  if (sharingPolicyProhibitsArtifactTransfer(config)) {
    fail(404, 'Shared container not found');
  }
}

function fail(
  status: number,
  message: string,
  code?: SharedContainerErrorCode,
): never {
  throw new SharedContainerServiceError(status, message, code);
}

function assertRevisionContainer<
  T extends { containerType: string; worktreeId: number | null },
>(container: T): asserts container is T & { worktreeId: number } {
  if (
    container.containerType === 'CLOUD_CHAT' ||
    container.worktreeId === null
  ) {
    fail(404, 'Shared container not found');
  }
}

function canonicalizeStageRevisionRequest(
  request: SharedContainerStageRevisionRequest,
): SharedContainerStageRevisionRequest {
  return {
    ...request,
    ...(request.organizationId
      ? { organizationId: request.organizationId.toLowerCase() }
      : {}),
    idempotencyKey: request.idempotencyKey.toLowerCase(),
    ...(request.parentRevisionId
      ? { parentRevisionId: request.parentRevisionId.toLowerCase() }
      : {}),
    ...(request.committedPackageUploadId
      ? {
          committedPackageUploadId:
            request.committedPackageUploadId.toLowerCase(),
        }
      : {}),
    artifacts: request.artifacts.map((artifact) => ({
      ...artifact,
      artifactId: artifact.artifactId.toLowerCase(),
    })),
  };
}

export function createRevisionExternalId(
  artifacts: ReadonlyArray<{ artifactId: string }>,
  generate: () => string = randomUUID,
): string {
  const artifactIds = new Set(
    artifacts.map((artifact) => artifact.artifactId.toLowerCase()),
  );
  let revisionExternalId = generate();
  while (artifactIds.has(revisionExternalId)) {
    revisionExternalId = generate();
  }
  return revisionExternalId;
}

function parseByteSize(value: string): bigint {
  if (
    value.length > MAX_ARTIFACT_SIZE_DECIMAL_DIGITS ||
    !/^(?:0|[1-9]\d*)$/.test(value)
  ) {
    fail(422, 'Invalid artifact size');
  }
  return BigInt(value);
}

function validPath(path: string): boolean {
  const segments = path.split('/');
  return (
    path.length > 0 &&
    path.length <= MAX_PATH_LENGTH &&
    path === path.normalize('NFC') &&
    !path.startsWith('/') &&
    !path.endsWith('/') &&
    !path.includes('\\') &&
    !path.includes('//') &&
    !/[\u0000-\u001f\u007f<>:"|?*]/u.test(path) &&
    segments.every(
      (segment) =>
        segment !== '.' &&
        segment !== '..' &&
        !/[. ]$/u.test(segment) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment),
    ) &&
    !path.startsWith('.__canopy/')
  );
}

export function validateStageRevisionRequest(
  request: SharedContainerStageRevisionRequest,
): Array<
  SharedContainerStageRevisionRequest['artifacts'][number] & {
    size: bigint;
  }
> {
  if (
    !isSharedContainerPackageAttachment(request) ||
    (request.committedPackageUploadId !== undefined &&
      !isUuid(request.committedPackageUploadId)) ||
    (request.organizationId !== undefined && !isUuid(request.organizationId)) ||
    request.title.trim().length === 0 ||
    request.title.length > MAX_SHARED_CONTAINER_TITLE_LENGTH ||
    !isUuid(request.idempotencyKey) ||
    request.sourceDeviceId.length === 0 ||
    request.sourceDeviceId.length > MAX_SOURCE_DEVICE_ID_LENGTH ||
    !Number.isInteger(request.schemaVersion) ||
    request.schemaVersion < 0 ||
    (request.parentRevisionId !== undefined &&
      !isUuid(request.parentRevisionId)) ||
    !Array.isArray(request.artifacts)
  ) {
    fail(422, 'Invalid shared-container revision');
  }
  if (request.artifacts.length === 0) {
    fail(422, 'Shared-container revision must contain at least one artifact');
  }
  if (request.artifacts.length > MAX_SHARED_CONTAINER_ARTIFACTS_PER_REVISION) {
    fail(422, 'Shared-container revision has too many artifacts');
  }
  if (
    request.artifacts.some(
      (artifact) => artifact.carriedFromParentRevision === true,
    ) &&
    request.parentRevisionId === undefined
  ) {
    fail(422, 'Carried artifacts require a parent revision');
  }
  const artifactIds = new Set<string>();
  const paths = new Set<string>();
  const portablePaths = new Set<string>();
  let total = BigInt(0);
  const normalized = request.artifacts.map((artifact) => {
    const artifactId = artifact.artifactId.toLowerCase();
    if (
      !isUuid(artifact.artifactId) ||
      artifactIds.has(artifactId) ||
      !validPath(artifact.path) ||
      paths.has(artifact.path) ||
      portablePaths.has(artifact.path.toLocaleLowerCase('en-US')) ||
      !SHARED_CONTAINER_CONTENT_REPRESENTATIONS.includes(
        artifact.representation,
      ) ||
      typeof artifact.hash !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(artifact.hash)
    ) {
      fail(422, 'Invalid shared-container artifact');
    }
    artifactIds.add(artifactId);
    paths.add(artifact.path);
    portablePaths.add(artifact.path.toLocaleLowerCase('en-US'));
    const size = parseByteSize(artifact.objectSizeBytes);
    if (size > BigInt(MAX_SHARED_CONTAINER_ARTIFACT_BYTES)) {
      fail(413, 'Shared-container artifact exceeds the file-size quota');
    }
    total += size;
    return { ...artifact, artifactId, size };
  });
  if (total > BigInt(MAX_SHARED_CONTAINER_REVISION_BYTES)) {
    fail(413, 'Shared-container revision exceeds the size quota');
  }
  return normalized;
}

function artifactDetail(row: {
  artifactId: string;
  path: string;
  representation: 'BLOB' | 'OPERATION_MANIFEST';
  contentHash: string;
  objectSizeBytes: bigint;
}): SharedContainerArtifactDetail {
  return {
    artifactId: row.artifactId,
    path: row.path,
    representation: row.representation,
    hash: row.contentHash,
    objectSizeBytes: row.objectSizeBytes.toString(),
  };
}

function packageAttachmentIdentity(
  request: SharedContainerStageRevisionRequest,
): string | null {
  if (request.carryParentPackage) return `parent:${request.parentRevisionId}`;
  if (request.capabilityPackage)
    return `upload:${request.committedPackageUploadId}:${request.capabilityPackage.digest}`;
  return null;
}

function stageSessionMatchesRequest(
  session: {
    packageAttachmentIdentity?: string | null;
    containerId: number;
    organizationId: number | null;
    actorUserId: number | null;
    title: string;
    sourceDeviceId: string;
    schemaVersion: number;
    parentRevision: { externalId: string } | null;
    artifacts: Array<{
      artifactId: string;
      path: string;
      representation: 'BLOB' | 'OPERATION_MANIFEST';
      contentHash: string;
      objectSizeBytes: bigint;
      originRevisionId: string | null;
    }>;
  },
  request: SharedContainerStageRevisionRequest,
  artifacts: ReturnType<typeof validateStageRevisionRequest>,
  expected: {
    containerId: number;
    organizationId: number | null;
    actorUserId: number;
  },
): boolean {
  const requested = new Map(
    artifacts.map((artifact) => [artifact.artifactId, artifact] as const),
  );
  return (
    (session.packageAttachmentIdentity ?? null) ===
      packageAttachmentIdentity(request) &&
    session.containerId === expected.containerId &&
    session.organizationId === expected.organizationId &&
    session.actorUserId === expected.actorUserId &&
    session.title === request.title &&
    session.sourceDeviceId === request.sourceDeviceId &&
    session.schemaVersion === request.schemaVersion &&
    (session.parentRevision?.externalId ?? undefined) ===
      request.parentRevisionId &&
    session.artifacts.length === requested.size &&
    session.artifacts.every((stored) => {
      const declared = requested.get(stored.artifactId);
      return (
        declared !== undefined &&
        stored.artifactId === declared.artifactId &&
        stored.path === declared.path &&
        stored.representation === declared.representation &&
        stored.contentHash === declared.hash &&
        stored.objectSizeBytes === declared.size &&
        Boolean(stored.originRevisionId) ===
          (declared.carriedFromParentRevision === true)
      );
    })
  );
}

export async function stageSharedContainerRevision(
  user: CurrentCanopyApiUser,
  containerExternalId: string,
  request: SharedContainerStageRevisionRequest,
): Promise<SharedContainerStageRevisionResponse> {
  if (request.organizationId && !canPublishSharedResource(user)) {
    fail(403, 'You do not have permission to publish shared resources');
  }
  if (request.organizationId) {
    await authorizeOrg(user.id, request.organizationId);
  }
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    request.organizationId,
  );
  assertRevisionContainer(access.container);
  if (
    access.container.organizationId !== null &&
    !canPublishSharedResource(user)
  ) {
    fail(403, 'You do not have permission to publish shared resources');
  }
  if (!access.isOwner) fail(404, 'Shared container not found');
  if (isSharedContainerPublicationDisabled()) {
    fail(503, 'Shared-container publication is temporarily disabled');
  }

  const canonicalRequest = canonicalizeStageRevisionRequest(request);
  const anchorKey = containerAnchorKey(access.container);

  // Keep publisher-controlled declaration validation outside the interactive
  // transaction while preserving the policy-first ordering.
  if (access.container.organizationId !== null) {
    await assertOrganizationAllowsArtifactTransfer(
      prisma,
      access.container.organizationId,
    );
  }
  const artifacts = validateStageRevisionRequest(canonicalRequest);

  // Pruning may touch many child declarations, so keep it outside the
  // container's serialization lock. A commit that loaded an OPEN session just
  // before it expires rechecks the row under lock and tombstones promoted
  // objects if pruning won the race.
  const pruneNow = Date.now();
  const expiredSessionWhere = {
    containerId: access.container.id,
    OR: [
      {
        status: 'OPEN' as const,
        createdAt: {
          lt: new Date(pruneNow - SHARED_CONTAINER_STAGING_SESSION_TTL_MS),
        },
      },
      {
        status: 'COMMITTED' as const,
        committedAt: {
          lt: new Date(pruneNow - SHARED_CONTAINER_COMMIT_IDEMPOTENCY_TTL_MS),
        },
      },
    ],
  };
  const expiredSessions = await prisma.sharedContainerStagingSession.findMany({
    where: expiredSessionWhere,
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: MAX_STAGE_SESSION_PRUNE_BATCH,
  });
  if (expiredSessions.length > 0) {
    await prisma.sharedContainerStagingSession.deleteMany({
      where: {
        id: { in: expiredSessions.map(({ id }) => id) },
        ...expiredSessionWhere,
      },
    });
  }

  const stagingSessionId = canonicalRequest.idempotencyKey;
  const staged = await prisma
    .$transaction(async (tx) => {
      const lockedContainer = await tx.$queryRaw<Array<{ id: number }>>(
        Prisma.sql`
        UPDATE shared_containers
        SET title = ${canonicalRequest.title}, updated_at = NOW()
        WHERE id = ${access.container.id}
        RETURNING id
      `,
      );
      if (lockedContainer.length === 0) {
        fail(409, 'Concurrent shared-container update conflicted');
      }
      const existing = await tx.sharedContainerStagingSession.findUnique({
        where: { externalId: stagingSessionId },
        include: {
          parentRevision: { select: { externalId: true } },
          artifacts: { orderBy: { path: 'asc' } },
        },
      });
      if (existing) {
        if (
          !stageSessionMatchesRequest(existing, canonicalRequest, artifacts, {
            containerId: access.container.id,
            organizationId: access.container.organizationId,
            actorUserId: user.id,
          })
        ) {
          fail(409, 'Stage idempotency key is already in use');
        }
        if (existing.status !== 'OPEN') {
          fail(
            409,
            'Staging session is already committed',
            SHARED_CONTAINER_STAGE_ALREADY_COMMITTED_ERROR_CODE,
          );
        }
        const refreshed = await tx.sharedContainerStagingSession.updateMany({
          where: {
            id: existing.id,
            status: 'OPEN',
            uploadTargetRefreshCount: {
              lt: MAX_UPLOAD_TARGET_REFRESHES_PER_SESSION,
            },
          },
          data: { uploadTargetRefreshCount: { increment: 1 } },
        });
        if (refreshed.count !== 1) {
          fail(
            429,
            'Upload target refresh limit exceeded',
            SHARED_CONTAINER_UPLOAD_TARGET_REFRESH_EXHAUSTED_ERROR_CODE,
          );
        }
        const rescued = await rescueObjectKeys(
          tx,
          existing.artifacts.map((artifact) => artifact.objectKey),
        );
        if (rescued.leased.size > 0) {
          fail(
            409,
            'Staged artifact cleanup is still in progress',
            SHARED_CONTAINER_CLEANUP_IN_PROGRESS_ERROR_CODE,
          );
        }
        return { session: existing, created: false };
      }
      const openSessions = await tx.sharedContainerStagingSession.count({
        where: { containerId: access.container.id, status: 'OPEN' },
      });
      if (openSessions >= MAX_OPEN_STAGING_SESSIONS_PER_CONTAINER) {
        fail(429, 'Too many open shared-container staging sessions');
      }
      let packageId: number | undefined;
      let parentRevisionId: number | undefined;
      let parentRevisionExternalId: string | undefined;
      const parentArtifacts = new Map<
        string,
        {
          artifactId: string;
          path: string;
          representation: 'BLOB' | 'OPERATION_MANIFEST';
          contentHash: string;
          encryptedDataKey: string;
          encryptionKeyVersion: string;
          objectSizeBytes: bigint;
          objectKey: string;
          originRevisionId: string | null;
        }
      >();
      if (canonicalRequest.parentRevisionId) {
        const carriedArtifactIds = artifacts
          .filter((artifact) => artifact.carriedFromParentRevision === true)
          .map((artifact) => artifact.artifactId);
        const parent = await tx.sharedContainerRevision.findFirst({
          where: {
            externalId: canonicalRequest.parentRevisionId,
            containerId: access.container.id,
            retirement: null,
          },
          select: {
            id: true,
            externalId: true,
            packageLink: { select: { packageId: true } },
            artifacts: {
              where: { artifactId: { in: carriedArtifactIds } },
              select: {
                artifactId: true,
                path: true,
                representation: true,
                contentHash: true,
                encryptedDataKey: true,
                encryptionKeyVersion: true,
                objectSizeBytes: true,
                objectKey: true,
                originRevisionId: true,
              },
            },
          },
        });
        if (!parent) fail(404, 'Parent revision not found');
        if (canonicalRequest.carryParentPackage) {
          if (!parent.packageLink)
            fail(
              422,
              'Parent capability package is unavailable',
              SHARED_CONTAINER_PARENT_PACKAGE_UNAVAILABLE_ERROR_CODE,
            );
          packageId = parent.packageLink.packageId;
        }
        parentRevisionId = parent.id;
        parentRevisionExternalId = parent.externalId;
        for (const artifact of parent.artifacts) {
          parentArtifacts.set(artifact.artifactId, artifact);
        }
      }
      if (canonicalRequest.capabilityPackage) {
        try {
          const packageRow = await resolveCommittedPackageUpload(tx, {
            ownerUserId: user.id,
            committedPackageUploadId: canonicalRequest.committedPackageUploadId,
            expectedDigest: canonicalRequest.capabilityPackage.digest,
          });
          packageId = packageRow.id;
        } catch (error) {
          if (error instanceof PipelinePackageServiceError)
            fail(
              422,
              error.message,
              error.code === 'pipeline_package_upload_expired'
                ? SHARED_CONTAINER_PACKAGE_UPLOAD_EXPIRED_ERROR_CODE
                : undefined,
            );
          throw error;
        }
      }
      if (packageId !== undefined) {
        // Serialize attachment with package deletion. The durable FK then keeps
        // the package alive even if its upload expires or parent retires.
        const lockedPackage = await tx.$queryRaw<
          Array<{ id: number }>
        >(Prisma.sql`
          SELECT id FROM pipeline_packages WHERE id = ${packageId} FOR SHARE
        `);
        if (lockedPackage.length !== 1)
          fail(422, 'Capability package is unavailable');
        await assertPackageHoldsNoMemberSecret(
          tx,
          packageId,
          canonicalRequest.committedPackageUploadId,
        );
      }
      const revisionExternalId = createRevisionExternalId(artifacts);
      const artifactsWithKeys = artifacts.map((artifact) => {
        if (artifact.carriedFromParentRevision === true) {
          const parentArtifact = parentArtifacts.get(artifact.artifactId);
          if (
            !parentArtifact ||
            parentArtifact.path !== artifact.path ||
            parentArtifact.representation !== artifact.representation ||
            parentArtifact.contentHash !== artifact.hash ||
            parentArtifact.objectSizeBytes !== artifact.size ||
            !parentRevisionExternalId
          ) {
            fail(422, 'Carried artifact does not match parent revision');
          }
          return {
            artifact,
            encryptedDataKey: parentArtifact.encryptedDataKey,
            encryptionKeyVersion: parentArtifact.encryptionKeyVersion,
            objectKey: parentArtifact.objectKey,
            originRevisionId:
              parentArtifact.originRevisionId ?? parentRevisionExternalId,
          };
        }
        const wrappedKey = createSharedContainerArtifactKey({
          containerAnchorKey: anchorKey,
          containerId: containerExternalId.toLowerCase(),
          revisionId: revisionExternalId,
          artifactId: artifact.artifactId,
          representation: artifact.representation,
        });
        return {
          artifact,
          encryptedDataKey: wrappedKey.encryptedDataKey,
          encryptionKeyVersion: wrappedKey.encryptionKeyVersion,
          objectKey: composeStagedObjectKey(
            anchorKey,
            containerExternalId.toLowerCase(),
            stagingSessionId,
            artifact.artifactId,
          ),
          originRevisionId: null,
        };
      });
      const session = await tx.sharedContainerStagingSession.create({
        data: {
          externalId: stagingSessionId,
          revisionExternalId,
          containerId: access.container.id,
          organizationId: access.container.organizationId,
          actorUserId: user.id,
          title: canonicalRequest.title,
          sourceDeviceId: canonicalRequest.sourceDeviceId,
          schemaVersion: canonicalRequest.schemaVersion,
          packageId,
          packageAttachmentIdentity:
            packageAttachmentIdentity(canonicalRequest),
          ...(parentRevisionId ? { parentRevisionId } : {}),
          artifacts: {
            create: artifactsWithKeys.map(
              ({
                artifact,
                encryptedDataKey,
                encryptionKeyVersion,
                objectKey,
                originRevisionId,
              }) => ({
                artifactId: artifact.artifactId,
                path: artifact.path,
                representation: artifact.representation,
                contentHash: artifact.hash,
                encryptedDataKey,
                encryptionKeyVersion,
                originRevisionId,
                objectSizeBytes: artifact.size,
                objectKey,
              }),
            ),
          },
        },
        include: { artifacts: { orderBy: { path: 'asc' } } },
      });
      const rescued = await rescueObjectKeys(
        tx,
        session.artifacts.map((artifact) => artifact.objectKey),
      );
      if (rescued.leased.size > 0) {
        fail(
          409,
          'Staged artifact cleanup is still in progress',
          SHARED_CONTAINER_CLEANUP_IN_PROGRESS_ERROR_CODE,
        );
      }
      return { session, created: true };
    })
    .catch((error: unknown) => {
      throw mapConcurrentGrantError(error) ?? error;
    });
  const { session, created } = staged;
  let uploadTargets: SharedContainerStageRevisionResponse['uploadTargets'];
  try {
    const uploadableArtifacts = session.artifacts.filter(
      (artifact) => !artifact.originRevisionId,
    );
    const signedTargets =
      uploadableArtifacts.length === 0
        ? []
        : await createSharedContainerUploadTargets(
            uploadableArtifacts.map((artifact) => ({
              artifactId: artifact.artifactId,
              objectKey: artifact.objectKey,
              objectSizeBytes: ciphertextLengthFor(artifact.objectSizeBytes),
              contentHash: artifact.contentHash,
            })),
          );
    const releasedKeys = new Map(
      uploadableArtifacts.map((artifact) => [
        artifact.artifactId,
        unwrapSharedContainerArtifactKey({
          containerAnchorKey: anchorKey,
          containerId: containerExternalId.toLowerCase(),
          revisionId: session.revisionExternalId,
          artifactId: artifact.artifactId,
          representation: artifact.representation,
          encryptedDataKey: artifact.encryptedDataKey,
          encryptionKeyVersion: artifact.encryptionKeyVersion,
        }),
      ]),
    );
    uploadTargets = signedTargets.map((target) => {
      const released = releasedKeys.get(target.artifactId);
      if (!released) throw new Error('Missing staged artifact key');
      return {
        ...target,
        key: {
          scheme: ARTIFACT_CRYPTO_SCHEME,
          dataKey: released.dataKey.toString('base64'),
          aad: released.aad,
        },
      };
    });
  } catch (error) {
    try {
      if (!created) {
        await prisma.sharedContainerStagingSession.updateMany({
          where: {
            id: session.id,
            status: 'OPEN',
            uploadTargetRefreshCount: { gt: 0 },
          },
          data: { uploadTargetRefreshCount: { decrement: 1 } },
        });
      }
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Upload-target signing and staging-session compensation failed',
      );
    }
    throw error;
  }
  return {
    stagingSessionId,
    revisionId: session.revisionExternalId,
    uploadTargets,
  };
}

export async function commitSharedContainerRevision(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  request: SharedContainerCommitRevisionRequest,
  packageClientVersion = 0,
): Promise<SharedContainerCommitRevisionResponse> {
  if (!isUuid(request.stagingSessionId)) fail(404, 'Staging session not found');
  const stagingSessionId = request.stagingSessionId.toLowerCase();
  if (organizationExternalId && !canPublishSharedResource(user)) {
    fail(403, 'You do not have permission to publish shared resources');
  }
  if (organizationExternalId) {
    await authorizeOrg(user.id, organizationExternalId);
  }
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    organizationExternalId,
  );
  assertRevisionContainer(access.container);
  if (
    access.container.organizationId !== null &&
    !canPublishSharedResource(user)
  ) {
    fail(403, 'You do not have permission to publish shared resources');
  }
  const sourceWorktreeId = access.container.worktreeId;
  const anchorKey = containerAnchorKey(access.container);
  if (!access.isOwner) fail(404, 'Shared container not found');
  if (isSharedContainerPublicationDisabled()) {
    fail(503, 'Shared-container publication is temporarily disabled');
  }
  const session = await prisma.sharedContainerStagingSession.findFirst({
    where: {
      externalId: stagingSessionId,
      containerId: access.container.id,
      actorUserId: user.id,
    },
    include: {
      artifacts: { orderBy: { path: 'asc' } },
      parentRevision: { select: { externalId: true } },
    },
  });
  if (!session) fail(404, 'Staging session not found');
  if (
    session.status === 'OPEN' &&
    session.createdAt?.getTime() <=
      Date.now() - SHARED_CONTAINER_STAGING_SESSION_TTL_MS
  ) {
    await prisma.sharedContainerStagingSession.updateMany({
      where: { id: session.id, status: 'OPEN' },
      data: { packageId: null },
    });
    fail(404, 'Staging session expired');
  }
  if (session.status === 'COMMITTED') {
    if (
      !session.committedAt ||
      session.committedAt.getTime() <
        Date.now() - SHARED_CONTAINER_COMMIT_IDEMPOTENCY_TTL_MS
    ) {
      fail(404, 'Staging session not found');
    }
    const revision = await prisma.sharedContainerRevision.findFirst({
      where: {
        externalId: session.revisionExternalId,
        containerId: access.container.id,
      },
      include: {
        ...REVISION_DETAIL_INCLUDE,
      },
    });
    if (!revision) fail(409, 'Committed revision is unavailable');
    return {
      revision: projectSharedContainerRevision(
        revision,
        packageClientVersion,
        session.artifacts.map(artifactDetail),
      ),
    };
  }

  const manifestObjectKey = composeRevisionObjectKey(
    anchorKey,
    containerExternalId,
    session.revisionExternalId,
    session.revisionExternalId,
  );
  const publicationObjectKeys = session.artifacts
    .filter((artifact) => !artifact.originRevisionId)
    .map((artifact) =>
      composeRevisionObjectKey(
        anchorKey,
        containerExternalId,
        session.revisionExternalId,
        artifact.artifactId,
      ),
    );
  const referencedObjectKeys = [
    ...session.artifacts.map((artifact) =>
      artifact.originRevisionId
        ? artifact.objectKey
        : composeRevisionObjectKey(
            anchorKey,
            containerExternalId,
            session.revisionExternalId,
            artifact.artifactId,
          ),
    ),
    manifestObjectKey,
  ];

  const reservation = await prisma.$transaction(
    (tx) => reserveObjectKeysForPublication(tx, referencedObjectKeys),
    PUBLICATION_TRANSACTION_OPTIONS,
  );
  if (reservation.leased.size > 0) {
    fail(
      409,
      'Shared-container publication cleanup is still in progress',
      SHARED_CONTAINER_CLEANUP_IN_PROGRESS_ERROR_CODE,
    );
  }

  try {
    const promoted = await mapSharedContainerStorageOperations(
      session.artifacts,
      async (artifact) => {
        if (artifact.originRevisionId) {
          return { artifact, revisionObjectKey: artifact.objectKey };
        }
        try {
          const verified = await verifySharedContainerObject({
            objectKey: artifact.objectKey,
            objectSizeBytes: ciphertextLengthFor(artifact.objectSizeBytes),
            contentHash: artifact.contentHash,
          });
          const revisionObjectKey = composeRevisionObjectKey(
            anchorKey,
            containerExternalId,
            session.revisionExternalId,
            artifact.artifactId,
          );
          await promoteSharedContainerObject({
            stagedObjectKey: artifact.objectKey,
            revisionObjectKey,
            generation: verified.generation,
            objectSizeBytes: ciphertextLengthFor(artifact.objectSizeBytes),
            contentHash: artifact.contentHash,
          });
          return { artifact, revisionObjectKey };
        } catch (error) {
          if (error instanceof SharedContainerObjectVerificationError) {
            fail(422, 'Shared-container artifact verification failed');
          }
          throw new SharedContainerServiceError(
            503,
            'Shared-container artifact storage is temporarily unavailable',
            { cause: error },
          );
        }
      },
    );

    // Pinned to the protocol shape so the object a recipient downloads and the
    // declared manifest contract cannot drift.
    const manifest: SharedContainerManifest = {
      revisionId: session.revisionExternalId,
      ...(session.parentRevision
        ? { parentRevisionId: session.parentRevision.externalId }
        : {}),
      schemaVersion: session.schemaVersion,
      artifacts: session.artifacts.map(artifactDetail),
    };
    const manifestKey = createSharedContainerArtifactKey({
      containerAnchorKey: anchorKey,
      containerId: containerExternalId.toLowerCase(),
      revisionId: session.revisionExternalId,
      artifactId: session.revisionExternalId,
      representation: 'OPERATION_MANIFEST',
    });
    let manifestMetadata;
    try {
      manifestMetadata = await writeSharedContainerManifest({
        objectKey: manifestObjectKey,
        manifest,
        dataKey: manifestKey.dataKey,
        aad: manifestKey.aad,
        encryptedDataKey: manifestKey.encryptedDataKey,
        encryptionKeyVersion: manifestKey.encryptionKeyVersion,
      });
      // A create-only write may discover an object left by an ambiguous prior
      // attempt. Validate the wrapped key returned from object metadata before
      // making it canonical in the database.
      unwrapSharedContainerArtifactKey({
        containerAnchorKey: anchorKey,
        containerId: containerExternalId.toLowerCase(),
        revisionId: session.revisionExternalId,
        artifactId: session.revisionExternalId,
        representation: 'OPERATION_MANIFEST',
        encryptedDataKey: manifestMetadata.encryptedDataKey,
        encryptionKeyVersion: manifestMetadata.encryptionKeyVersion,
      });
    } catch (error) {
      if (error instanceof SharedContainerObjectVerificationError) {
        fail(422, 'Shared-container artifact verification failed');
      }
      throw new SharedContainerServiceError(
        503,
        'Shared-container artifact storage is temporarily unavailable',
        { cause: error },
      );
    }

    return await prisma.$transaction(async (tx) => {
      await lockAuthorizedSourceWorktree(
        tx,
        sourceWorktreeId,
        access.container.organizationId,
        user.id,
      );
      // A long-lived OPEN staging session cannot bypass a policy change made
      // after its upload targets were issued.
      if (access.container.organizationId !== null) {
        await assertOrganizationAllowsArtifactTransfer(
          tx,
          access.container.organizationId,
        );
      }
      const locked = await tx.$queryRaw<Array<{ revision: number }>>(Prisma.sql`
        SELECT revision FROM shared_containers
        WHERE id = ${access.container.id}
        FOR UPDATE
      `);
      const head = locked[0];
      if (!head) fail(409, 'Concurrent shared-container update conflicted');
      const currentSession = await tx.sharedContainerStagingSession.findFirst({
        where: { id: session.id },
        select: { status: true, packageId: true, createdAt: true },
      });
      if (currentSession?.status === 'COMMITTED') {
        throw new SharedContainerPublicationOwnershipConflictError(
          'Staging session is already committed',
        );
      }
      if (
        !currentSession ||
        currentSession.createdAt?.getTime() <=
          Date.now() - SHARED_CONTAINER_STAGING_SESSION_TTL_MS
      )
        fail(409, 'Staging session expired');
      if (session.packageId && currentSession.packageId !== session.packageId) {
        fail(409, 'Staging package expired');
      }

      // The package pin keeps only the package alive across parent
      // retirement. Carried artifact rows reuse the parent's object keys, so
      // they still require a live parent: a retired parent's objects may
      // already be tombstoned or deleted.
      const carriesParentArtifacts = session.artifacts.some((artifact) =>
        Boolean(artifact.originRevisionId),
      );
      if (
        session.parentRevisionId &&
        (!session.packageId || carriesParentArtifacts)
      ) {
        const liveParent = await tx.sharedContainerRevision.findFirst({
          where: {
            id: session.parentRevisionId,
            containerId: access.container.id,
            retirement: null,
          },
          select: { id: true },
        });
        if (!liveParent) {
          fail(409, 'Parent revision is no longer available');
        }
      }

      const freshRescue = await rescueObjectKeys(tx, referencedObjectKeys);
      if (freshRescue.leased.size > 0) {
        throw new SharedContainerPublicationOwnershipConflictError(
          'Shared-container publication cleanup is still in progress',
          SHARED_CONTAINER_CLEANUP_IN_PROGRESS_ERROR_CODE,
        );
      }

      const artifactRows = promoted.map(({ artifact, revisionObjectKey }) => {
        return {
          artifactId: artifact.artifactId,
          path: artifact.path,
          representation: artifact.representation,
          contentHash: artifact.contentHash,
          encryptedDataKey: artifact.encryptedDataKey,
          encryptionKeyVersion: artifact.encryptionKeyVersion,
          originRevisionId: artifact.originRevisionId,
          objectSizeBytes: artifact.objectSizeBytes,
          objectKey: revisionObjectKey,
        };
      });
      const nextRevision = head.revision + 1;
      const revision = await tx.sharedContainerRevision.create({
        data: {
          externalId: session.revisionExternalId,
          containerId: access.container.id,
          revision: nextRevision,
          schemaVersion: session.schemaVersion,
          ...(session.parentRevisionId
            ? { parentRevisionId: session.parentRevisionId }
            : {}),
          actorUserId: user.id,
          sourceDeviceId: session.sourceDeviceId,
          artifactObjectKey: manifestObjectKey,
          // Unlike artifact-row hash/size fields, these revision-level fields
          // intentionally describe the stored manifest ciphertext so clients
          // can verify the download before attempting authenticated decryption.
          artifactHash: manifestMetadata.hash,
          artifactSizeBytes: manifestMetadata.objectSizeBytes,
          ...(session.packageId
            ? { packageLink: { create: { packageId: session.packageId } } }
            : {}),
          artifacts: {
            create: [
              ...artifactRows,
              {
                artifactId: session.revisionExternalId,
                path: INTERNAL_MANIFEST_PATH,
                representation: 'OPERATION_MANIFEST',
                contentHash: manifestMetadata.plaintextHash,
                encryptedDataKey: manifestMetadata.encryptedDataKey,
                encryptionKeyVersion: manifestMetadata.encryptionKeyVersion,
                objectSizeBytes: manifestMetadata.plaintextSizeBytes,
                objectKey: manifestObjectKey,
              },
            ],
          },
        },
        include: REVISION_DETAIL_INCLUDE,
      });
      await tx.sharedContainer.update({
        where: { id: access.container.id },
        data: { revision: nextRevision },
      });
      await tx.sharedContainerStagingSession.update({
        where: { id: session.id },
        data: { status: 'COMMITTED', committedAt: new Date(), packageId: null },
      });
      // Commit replay needs the declarations, not the staged bytes. Queue those
      // source objects in the same transaction so a publish-once container does
      // not depend on a future stage or the bucket lifecycle to reap them. The
      // 24-hour grace preserves a bounded investigation/recovery window.
      const stagedObjectKeys = session.artifacts
        .filter((artifact) => !artifact.originRevisionId)
        .map((artifact) => artifact.objectKey);
      if (stagedObjectKeys.length > 0) {
        await markObjectsForDeletion(
          tx,
          stagedObjectKeys,
          'STAGED_ARTIFACT_REMOVED',
        );
      }
      await retireRevisions(
        tx,
        access.container.id,
        MAX_SHARED_CONTAINER_RETAINED_REVISIONS,
        session.parentRevisionId ? [session.parentRevisionId] : [],
      );
      return {
        revision: projectSharedContainerRevision(
          revision,
          packageClientVersion,
          session.artifacts.map(artifactDetail),
        ),
      };
    }, PUBLICATION_TRANSACTION_OPTIONS);
  } catch (error) {
    const ownsPublishedKeys =
      error instanceof SharedContainerPublicationOwnershipConflictError;
    try {
      // Publication objects are written before the database transaction. A
      // durable tombstone makes partial writes recoverable; GC waits 24 hours
      // and rechecks live references, so an ambiguously committed transaction
      // cannot lose a published object.
      if (!ownsPublishedKeys) {
        await markObjectsForDeletion(
          prisma,
          [...publicationObjectKeys, manifestObjectKey],
          'RETIRED_REVISION',
        );
      }
    } catch (cleanupError) {
      const cause = new AggregateError([error, cleanupError]);
      if (error instanceof SharedContainerServiceError) {
        throw new SharedContainerServiceError(error.status, error.message, {
          cause,
        });
      }
      throw new AggregateError(
        [error, cleanupError],
        error instanceof Error
          ? error.message
          : 'Shared-container publication and cleanup failed',
      );
    }
    throw mapConcurrentGrantError(error) ?? error;
  }
}

export async function fetchSharedContainerRevision(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  revisionExternalId: string,
  packageClientVersion = 0,
): Promise<SharedContainerFetchRevisionResponse> {
  if (!isUuid(revisionExternalId)) fail(404, 'Revision not found');
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    organizationExternalId,
  );
  assertRevisionContainer(access.container);
  const revision = await prisma.sharedContainerRevision.findFirst({
    where: {
      externalId: revisionExternalId,
      containerId: access.container.id,
      retirement: null,
    },
    include: {
      artifacts: {
        where: { path: { not: INTERNAL_MANIFEST_PATH } },
        orderBy: { path: 'asc' },
      },
      ...REVISION_DETAIL_INCLUDE,
    },
  });
  if (!revision) fail(404, 'Revision not found');
  return {
    revision: projectSharedContainerRevision(
      revision,
      packageClientVersion,
      revision.artifacts.map(artifactDetail),
    ),
  };
}

export async function createRevisionDownloadUrls(
  user: CurrentCanopyApiUser,
  organizationExternalId: string | undefined,
  containerExternalId: string,
  revisionExternalId: string,
  artifactIds: string[],
): Promise<SharedContainerDownloadUrlsResponse> {
  if (
    !Array.isArray(artifactIds) ||
    artifactIds.length === 0 ||
    artifactIds.length > MAX_SHARED_CONTAINER_DOWNLOAD_ARTIFACTS ||
    !artifactIds.every(isUuid)
  ) {
    fail(422, 'Invalid artifactIds');
  }
  const canonicalArtifactIds = artifactIds.map((artifactId) =>
    artifactId.toLowerCase(),
  );
  if (new Set(canonicalArtifactIds).size !== canonicalArtifactIds.length) {
    fail(422, 'Invalid artifactIds');
  }
  if (!isUuid(revisionExternalId)) fail(404, 'Revision not found');
  const access = await resolveContainerAccess(
    user,
    containerExternalId,
    organizationExternalId,
  );
  assertRevisionContainer(access.container);
  const revision = await prisma.sharedContainerRevision.findFirst({
    where: {
      externalId: revisionExternalId,
      containerId: access.container.id,
      retirement: null,
    },
    select: { id: true },
  });
  if (!revision) fail(404, 'Revision not found');
  const rows = await prisma.sharedContainerArtifact.findMany({
    where: {
      revisionId: revision.id,
      containerId: access.container.id,
      artifactId: { in: canonicalArtifactIds },
    },
    select: {
      artifactId: true,
      objectKey: true,
      representation: true,
      encryptedDataKey: true,
      encryptionKeyVersion: true,
      originRevisionId: true,
    },
  });
  const canonicalAnchorKey = containerAnchorKey(access.container);
  const canonicalContainerId = containerExternalId.toLowerCase();
  if (
    rows.length !== canonicalArtifactIds.length ||
    rows.some((row) => {
      const parsed = parseSharedContainerObjectKey(row.objectKey);
      return (
        !parsed ||
        parsed.root !== 'revisions' ||
        parsed.containerAnchorKey !== canonicalAnchorKey ||
        parsed.containerId !== canonicalContainerId ||
        parsed.artifactId !== row.artifactId ||
        parsed.scopeId !== (row.originRevisionId ?? revisionExternalId)
      );
    })
  ) {
    fail(404, 'Artifact not found');
  }
  const byId = new Map(rows.map((row) => [row.artifactId, row]));
  const ordered: typeof rows = [];
  for (const artifactId of canonicalArtifactIds) {
    const row = byId.get(artifactId);
    if (!row) fail(404, 'Artifact not found');
    ordered.push(row);
  }
  if (
    !consumeSharedContainerDownloadRateLimit(
      user.id,
      access.container.id,
      ordered.length,
    )
  ) {
    fail(429, 'Shared-container download URL rate limit exceeded');
  }
  const signedDownloads = await createSharedContainerDownloadTargets(
    ordered.map(({ artifactId, objectKey }) => ({ artifactId, objectKey })),
  );
  // This snapshot is the authorization linearization point. A revocation or
  // policy denial committed before it prevents the freshly signed targets
  // from leaving this process. A later change follows the documented bounded
  // lifetime of a URL that was already authorized and minted.
  // Re-run the shared authorization definition after signing so a revocation
  // or policy change committed during storage work prevents URL release. The
  // requested revision must also remain live across the signing window.
  try {
    const currentAccess = await resolveContainerAccess(
      user,
      containerExternalId,
      organizationExternalId,
    );
    const liveRevision = await prisma.sharedContainerRevision.findFirst({
      where: {
        id: revision.id,
        containerId: currentAccess.container.id,
        retirement: null,
      },
      select: { id: true },
    });
    if (!liveRevision) fail(404, 'Artifact not found');
  } catch (error) {
    // Only a refusal of the shared authorization definition is a 404. Any other
    // failure (a database outage, say) is not "not found": rethrow it so the
    // route answers 5xx with its cause instead of hiding it at warn level.
    if (
      error instanceof SharedContainerServiceError ||
      error instanceof SharedResourceAuthError
    ) {
      fail(404, 'Artifact not found');
    }
    throw error;
  }
  const releasedKeys = new Map(
    ordered.map((row) => {
      const parsed = parseSharedContainerObjectKey(row.objectKey);
      if (!parsed || parsed.root !== 'revisions') {
        fail(404, 'Artifact not found');
      }
      return [
        row.artifactId,
        unwrapSharedContainerArtifactKey({
          containerAnchorKey: canonicalAnchorKey,
          containerId: canonicalContainerId,
          revisionId: row.originRevisionId ?? revisionExternalId,
          artifactId: row.artifactId,
          representation: row.representation,
          encryptedDataKey: row.encryptedDataKey,
          encryptionKeyVersion: row.encryptionKeyVersion,
        }),
      ] as const;
    }),
  );
  const downloads = signedDownloads.map((download) => {
    const released = releasedKeys.get(download.artifactId);
    if (!released) throw new Error('Missing shared-container artifact key');
    return {
      ...download,
      key: {
        scheme: ARTIFACT_CRYPTO_SCHEME,
        dataKey: released.dataKey.toString('base64'),
        aad: released.aad,
      },
    };
  });
  return { downloads };
}
