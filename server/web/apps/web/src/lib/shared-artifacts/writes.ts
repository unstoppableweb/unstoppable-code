import 'server-only';
import { randomUUID } from 'node:crypto';
import type {
  SharedArtifactCommitParams,
  SharedArtifactGrantCreateParams,
  SharedArtifactGrantRevokeParams,
  SharedArtifactRepublishGrant,
  SharedArtifactReport,
  SharedArtifactReportBody,
  SharedArtifactRepublishParams,
  SharedArtifactSetPublicParams,
  SharedArtifactStageParams,
  SharedArtifactStagePosterParams,
  SharedArtifactStagePosterResult,
  SharedArtifactStageResult,
  SharedArtifactTakedownParams,
  SharedArtifactUnshareParams,
  SharedArtifactUpdateAudienceParams,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_BYTES,
  MAX_SHARED_ARTIFACT_RETAINED_REVISIONS,
  isSharedArtifactMediaTypeForKind,
  sharedArtifactUploadPath,
} from '@canopy/protocol/shared-artifacts';
import { Prisma } from '../../../generated/client';
import {
  isPublicSharingAllowed,
  isSharedArtifactManager,
  loadSharedArtifactViewers,
  publicLinksAllowed,
  sharedArtifactAccess,
  takedownAuthorityFor,
  type SharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';
import { isSharedArtifactPublicationDisabled } from './config';
import {
  GRANT_SELECT,
  activeAudiences,
  enforceQuota,
  grantDto,
  invalid,
  kindToDb,
  lockArtifactForWrite,
  lockArtifactRow,
  lockGrantRow,
  lockOwners,
  lockedActor,
  lockUploadRow,
  notFound,
  ownerUsage,
  quotaFor,
  quotaOwnerOf,
  readArtifact,
  type QuotaOwner,
  reasonToDb,
  recordShareEvents,
  refused,
  resolveAudience,
  sameResolvedOwner,
  scopedAudienceOf,
  SharedArtifactError,
  type ArtifactRow,
  type SharedArtifactActor,
} from './service-core';
import {
  isShareNotifiableOwner,
  shareNoticeOwnerOf,
  type SharedArtifactShareNotice,
} from './share-notify-service';

type Tx = Prisma.TransactionClient;

/**
 * Hooks a write calls once it has made its change. `onShared` receives the
 * share email notice (ids only); the caller sends it after the transaction
 * commits, never inside it.
 */
export interface SharedArtifactWriteHooks {
  readonly onShared?: (notice: SharedArtifactShareNotice) => void;
}

/** How long a staged upload accepts bytes. */
export const SHARED_ARTIFACT_UPLOAD_TTL_MS = 60 * 60 * 1000;
/** P15: unexpired uncommitted uploads one account may hold. */
export const SHARED_ARTIFACT_MAX_STAGED_UPLOADS = 20;
/** P16: past this many stored reports for one artifact, reports are dropped. */
export const SHARED_ARTIFACT_MAX_REPORTS_PER_ARTIFACT = 1000;

/** An artifact write's stored outcome; the DTO is rebuilt for the caller on every answer. */
export interface ArtifactRef {
  readonly artifactId: string;
}

const UPLOAD_SELECT = {
  id: true,
  externalId: true,
  createdByUserId: true,
  artifactId: true,
  republishGrantId: true,
  kind: true,
  mediaType: true,
  declaredHash: true,
  declaredByteLength: true,
  posterForUploadId: true,
  sitePageCount: true,
  objectKey: true,
  encryptedDataKey: true,
  encryptionKeyVersion: true,
  status: true,
  expiresAt: true,
} satisfies Prisma.SharedArtifactUploadSelect;

type UploadRow = Prisma.SharedArtifactUploadGetPayload<{
  select: typeof UPLOAD_SELECT;
}>;

function readUpload(tx: Tx, externalId: string): Promise<UploadRow | null> {
  return tx.sharedArtifactUpload.findUnique({
    where: { externalId },
    select: UPLOAD_SELECT,
  });
}

/** An upload with verified bytes, unexpired and uncommitted. */
function readyUpload(upload: UploadRow, now: Date) {
  if (
    upload.status !== 'UPLOADED' ||
    upload.expiresAt <= now ||
    upload.objectKey === null ||
    upload.encryptedDataKey === null ||
    upload.encryptionKeyVersion === null
  )
    throw refused('uploadNotReady');
  return {
    objectKey: upload.objectKey,
    encryptedDataKey: upload.encryptedDataKey,
    encryptionKeyVersion: upload.encryptionKeyVersion,
  };
}

/** The revision columns a bound poster fills (CAN-8231). */
interface BoundPoster {
  readonly posterObjectKey: string;
  readonly posterEncryptedDataKey: string;
  readonly posterEncryptionKeyVersion: string;
  readonly posterHash: string;
  readonly posterByteLength: number;
  readonly posterMediaType: string;
}

/**
 * Takes the poster staged beside `upload` for its revision (CAN-8231), under
 * the poster upload's lock: one whose bytes arrived and that fits in
 * `owner`'s quota beside `addedBytes` of new content is consumed with the
 * content; any other is deleted (its delete trigger queues an object it may
 * already have), so the revision publishes without a poster and a late PUT
 * finds nothing open. A poster never makes a publish go over quota
 * (CAN-8238): the content alone is refused, never the content with its
 * poster. The caller holds the owner lock, and `addedBytes` is what the
 * write adds to the owner's usage once its retirements are subtracted.
 */
async function takePoster(
  tx: Tx,
  upload: UploadRow,
  now: Date,
  quota: { readonly owner: QuotaOwner; readonly addedBytes: number },
): Promise<BoundPoster | null> {
  const staged = await tx.sharedArtifactUpload.findUnique({
    where: { posterForUploadId: upload.id },
    select: { id: true },
  });
  if (staged === null) return null;
  await lockUploadRow(tx, staged.id);
  const poster = await tx.sharedArtifactUpload.findUnique({
    where: { id: staged.id },
    select: UPLOAD_SELECT,
  });
  if (poster === null) return null;
  if (
    poster.status !== 'UPLOADED' ||
    poster.expiresAt <= now ||
    poster.objectKey === null ||
    poster.encryptedDataKey === null ||
    poster.encryptionKeyVersion === null
  ) {
    await tx.sharedArtifactUpload.deleteMany({ where: { id: poster.id } });
    return null;
  }
  const projected =
    (await ownerUsage(tx, quota.owner)) +
    BigInt(quota.addedBytes) +
    BigInt(poster.declaredByteLength);
  if (projected > quotaFor(quota.owner)) {
    await tx.sharedArtifactUpload.deleteMany({ where: { id: poster.id } });
    return null;
  }
  await tx.sharedArtifactUpload.update({
    where: { id: poster.id },
    data: { status: 'COMMITTED', committedAt: now },
  });
  return {
    posterObjectKey: poster.objectKey,
    posterEncryptedDataKey: poster.encryptedDataKey,
    posterEncryptionKeyVersion: poster.encryptionKeyVersion,
    posterHash: poster.declaredHash,
    posterByteLength: poster.declaredByteLength,
    posterMediaType: poster.mediaType,
  };
}

/** Bytes a revision counts toward quota: its content and its poster. */
function revisionBytes(row: {
  readonly byteLength: number;
  readonly posterByteLength: number | null;
}): number {
  return row.byteLength + (row.posterByteLength ?? 0);
}

function requireManager(
  viewer: SharedArtifactViewer,
  row: ArtifactRow | null,
): ArtifactRow {
  if (row === null || !isSharedArtifactManager(viewer, row)) throw notFound();
  return row;
}

// ---------------------------------------------------------------------------
// stage
// ---------------------------------------------------------------------------

export async function stageSharedArtifact(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactStageParams,
): Promise<SharedArtifactStageResult> {
  const { viewer } = actor;
  if (isSharedArtifactPublicationDisabled())
    throw refused('publicationDisabled');
  if (params.byteLength > MAX_SHARED_ARTIFACT_BYTES) throw refused('tooLarge');
  if (!isSharedArtifactMediaTypeForKind(params.kind, params.mediaType))
    throw refused('unsupportedContent');
  const now = new Date();
  // Per-process counters cannot bound storage; this row count does (P15).
  // It is read without a lock, so concurrent stages can briefly exceed it.
  // A poster's upload rides on its content upload's slot (CAN-8231).
  const staged = await tx.sharedArtifactUpload.count({
    where: {
      createdByUserId: viewer.userId,
      posterForUploadId: null,
      status: { in: ['OPEN', 'UPLOADED'] },
      expiresAt: { gt: now },
    },
  });
  if (staged >= SHARED_ARTIFACT_MAX_STAGED_UPLOADS)
    throw new SharedArtifactError({
      kind: 'resource_exhausted',
      message:
        'Too many uploads are waiting to be published. Publish them or wait for them to expire.',
    });

  let artifactId: number | null = null;
  let republishGrantId: number | null = null;
  if (params.target.type === 'revision') {
    const row = requireManager(
      viewer,
      await readArtifact(tx, params.target.artifactId),
    );
    if (row.takenDownAt !== null) throw refused('takenDown');
    if (kindToDb(params.kind) !== row.kind) throw refused('unsupportedContent');
    if (params.target.grantId !== undefined) {
      const grant = await tx.sharedArtifactRepublishGrant.findUnique({
        where: { externalId: params.target.grantId },
        select: {
          id: true,
          artifactId: true,
          grantedByUserId: true,
          revokedAt: true,
        },
      });
      if (
        grant === null ||
        grant.artifactId !== row.id ||
        grant.revokedAt !== null ||
        grant.grantedByUserId !== viewer.userId
      )
        throw refused('grantRequired');
      republishGrantId = grant.id;
    }
    // An early refusal; commit and republish enforce quota under the lock.
    // It counts the content alone: a poster that doesn't fit is left off at
    // publish instead (CAN-8238).
    const owner = quotaOwnerOf(row);
    const retired =
      row._count.revisions >= MAX_SHARED_ARTIFACT_RETAINED_REVISIONS
        ? await oldestRetainedBytes(tx, row.id)
        : 0;
    const projected =
      (await ownerUsage(tx, owner)) +
      BigInt(params.byteLength) -
      BigInt(retired);
    if (projected > quotaFor(owner)) throw refused('quotaExceeded');
    artifactId = row.id;
  }

  const expiresAt = new Date(now.getTime() + SHARED_ARTIFACT_UPLOAD_TTL_MS);
  const upload = await tx.sharedArtifactUpload.create({
    data: {
      createdByUserId: viewer.userId,
      artifactId,
      republishGrantId,
      kind: kindToDb(params.kind),
      mediaType: params.mediaType,
      declaredHash: params.sha256,
      declaredByteLength: params.byteLength,
      expiresAt,
    },
    select: {
      externalId: true,
      expiresAt: true,
      declaredByteLength: true,
    },
  });
  return { upload: uploadDto(upload) };
}

function uploadDto(upload: {
  readonly externalId: string;
  readonly expiresAt: Date;
  readonly declaredByteLength: number;
}) {
  return {
    id: upload.externalId,
    uploadPath: sharedArtifactUploadPath(upload.externalId),
    expiresAt: upload.expiresAt.toISOString(),
    maxBytes: upload.declaredByteLength,
  };
}

// ---------------------------------------------------------------------------
// stagePoster
// ---------------------------------------------------------------------------

/**
 * Stages a poster for the caller's content upload after the fact (CAN-8238),
 * so a client can capture it while the content uploads. Under the content
 * upload's lock, so it and a commit of that upload are ordered: once the
 * content is committed, a poster is refused with `uploadNotReady`. The
 * poster row takes the content upload's target, grant and expiry; `stage`
 * never takes a poster (CAN-8247), so this is the only way one is staged.
 */
export async function stageSharedArtifactPoster(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactStagePosterParams,
): Promise<SharedArtifactStagePosterResult> {
  if (isSharedArtifactPublicationDisabled())
    throw refused('publicationDisabled');
  const before = await readUpload(tx, params.uploadId);
  // Another account's upload, or a poster's, reads as missing.
  if (
    before === null ||
    before.createdByUserId !== actor.viewer.userId ||
    before.posterForUploadId !== null
  )
    throw notFound();
  await lockUploadRow(tx, before.id);
  const upload = await readUpload(tx, params.uploadId);
  if (upload === null) throw notFound();
  if (upload.status === 'COMMITTED' || upload.expiresAt <= new Date())
    throw refused('uploadNotReady');
  // One poster per content upload; a replay with its key never gets here.
  const existing = await tx.sharedArtifactUpload.findUnique({
    where: { posterForUploadId: upload.id },
    select: { id: true },
  });
  if (existing !== null) throw refused('uploadNotReady');
  const posterUpload = await tx.sharedArtifactUpload.create({
    data: {
      createdByUserId: upload.createdByUserId,
      artifactId: upload.artifactId,
      republishGrantId: upload.republishGrantId,
      kind: upload.kind,
      mediaType: params.poster.mediaType,
      declaredHash: params.poster.sha256,
      declaredByteLength: params.poster.byteLength,
      posterForUploadId: upload.id,
      expiresAt: upload.expiresAt,
    },
    select: { externalId: true, expiresAt: true, declaredByteLength: true },
  });
  return { posterUpload: uploadDto(posterUpload) };
}

async function oldestRetainedBytes(
  tx: Tx,
  artifactId: number,
): Promise<number> {
  const oldest = await tx.sharedArtifactRevision.findFirst({
    where: { artifactId },
    orderBy: { revisionNumber: 'asc' },
    select: { byteLength: true, posterByteLength: true },
  });
  return oldest === null ? 0 : revisionBytes(oldest);
}

// ---------------------------------------------------------------------------
// commit, republish
// ---------------------------------------------------------------------------

/**
 * Adds the next revision, retires revisions past the newest 20 (their
 * objects are queued by the delete trigger), recomputes `bytesUsed`, enforces
 * the owner's quota, and consumes the upload. The caller holds the owner,
 * artifact and upload locks.
 */
async function appendRevision(
  tx: Tx,
  actor: SharedArtifactActor,
  row: ArtifactRow,
  upload: UploadRow,
  stored: ReturnType<typeof readyUpload>,
  extra: {
    readonly title?: string;
    readonly grant?: { readonly id: number; readonly automationLabel: string };
  },
): Promise<void> {
  const now = new Date();
  const revisionNumber = row.latestRevisionNumber + 1;
  const retiredFrom = revisionNumber - MAX_SHARED_ARTIFACT_RETAINED_REVISIONS;
  const retiring = await tx.sharedArtifactRevision.aggregate({
    where: { artifactId: row.id, revisionNumber: { lte: retiredFrom } },
    _sum: { byteLength: true, posterByteLength: true },
  });
  const poster = await takePoster(tx, upload, now, {
    owner: quotaOwnerOf(row),
    addedBytes:
      upload.declaredByteLength -
      (retiring._sum.byteLength ?? 0) -
      (retiring._sum.posterByteLength ?? 0),
  });
  await tx.sharedArtifactRevision.create({
    data: {
      artifactId: row.id,
      revisionNumber,
      contentHash: upload.declaredHash,
      byteLength: upload.declaredByteLength,
      mediaType: upload.mediaType,
      objectKey: stored.objectKey,
      encryptedDataKey: stored.encryptedDataKey,
      encryptionKeyVersion: stored.encryptionKeyVersion,
      ...poster,
      pageCount: upload.sitePageCount,
      authorUserId: actor.viewer.userId,
      republishGrantId: extra.grant?.id ?? null,
      automationLabel: extra.grant?.automationLabel ?? null,
    },
  });
  await tx.sharedArtifactRevision.deleteMany({
    where: {
      artifactId: row.id,
      revisionNumber: { lte: retiredFrom },
    },
  });
  const retained = await tx.sharedArtifactRevision.aggregate({
    where: { artifactId: row.id },
    _sum: { byteLength: true, posterByteLength: true },
  });
  await tx.sharedArtifact.update({
    where: { id: row.id },
    data: {
      latestRevisionNumber: revisionNumber,
      bytesUsed: BigInt(
        (retained._sum.byteLength ?? 0) + (retained._sum.posterByteLength ?? 0),
      ),
      lastChangedAt: now,
      ...(extra.title === undefined ? {} : { title: extra.title }),
    },
  });
  await enforceQuota(tx, quotaOwnerOf(row));
  await tx.sharedArtifactUpload.update({
    where: { id: upload.id },
    data: { status: 'COMMITTED', committedAt: now },
  });
  if (extra.grant !== undefined)
    await tx.sharedArtifactRepublishGrant.update({
      where: { id: extra.grant.id },
      data: { lastUsedAt: now },
    });
}

export async function commitSharedArtifact(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactCommitParams,
  hooks?: SharedArtifactWriteHooks,
): Promise<ArtifactRef> {
  const { viewer } = actor;
  const before = await readUpload(tx, params.uploadId);
  // A poster's upload is published only with its content (CAN-8231).
  if (
    before === null ||
    before.createdByUserId !== viewer.userId ||
    before.posterForUploadId !== null
  )
    throw notFound();
  if (before.republishGrantId !== null)
    throw invalid('This upload is published through republish.');
  if ((params.mode.type === 'create') !== (before.artifactId === null))
    throw invalid("The commit mode does not match the upload's staged target.");
  if (isSharedArtifactPublicationDisabled())
    throw refused('publicationDisabled');
  if (before.declaredByteLength > MAX_SHARED_ARTIFACT_BYTES)
    throw refused('tooLarge');

  if (params.mode.type === 'create') {
    const unlocked = await resolveAudience(tx, viewer, params.mode.audience);
    await lockOwners(tx, [quotaOwnerOf(unlocked)], viewer.userId);
    const locked = await lockedActor(tx, actor);
    const audience = await resolveAudience(
      tx,
      locked.viewer,
      params.mode.audience,
    );
    if (!sameResolvedOwner(unlocked, audience))
      throw new SharedArtifactError({ kind: 'conflict' });
    // D14 (CAN-8225): a draft's public link is created with its owner, under
    // the owner lock, and refused before anything is written, as setPublic
    // would refuse it.
    const isPublic = params.mode.public === true;
    if (isPublic && !publicLinksAllowed(audience.allowPublicArtifactSharing))
      throw refused('publicSharingDisabled');
    await lockUploadRow(tx, before.id);
    const upload = await readUpload(tx, params.uploadId);
    if (upload === null || upload.createdByUserId !== viewer.userId)
      throw notFound();
    const stored = readyUpload(upload, new Date());
    const now = new Date();
    const poster = await takePoster(tx, upload, now, {
      owner: quotaOwnerOf(audience),
      addedBytes: upload.declaredByteLength,
    });
    const created = await tx.sharedArtifact.create({
      data: {
        kind: upload.kind,
        title: params.mode.title,
        createdByUserId: viewer.userId,
        ownerType: audience.ownerType,
        ownerUserId: audience.ownerUserId,
        ownerOrganizationTeamId: audience.ownerOrganizationTeamId,
        ownerOrganizationId: audience.ownerOrganizationId,
        governingOrganizationId: audience.governingOrganizationId,
        latestRevisionNumber: 1,
        bytesUsed: BigInt(
          upload.declaredByteLength + (poster?.posterByteLength ?? 0),
        ),
        ...(isPublic
          ? {
              isPublic: true,
              publishedAt: now,
              publishedByUserId: viewer.userId,
            }
          : {}),
        lastChangedAt: now,
        revisions: {
          create: {
            revisionNumber: 1,
            contentHash: upload.declaredHash,
            byteLength: upload.declaredByteLength,
            mediaType: upload.mediaType,
            objectKey: stored.objectKey,
            encryptedDataKey: stored.encryptedDataKey,
            encryptionKeyVersion: stored.encryptionKeyVersion,
            ...poster,
            pageCount: upload.sitePageCount,
            authorUserId: viewer.userId,
          },
        },
      },
      select: { externalId: true },
    });
    await enforceQuota(tx, quotaOwnerOf(audience));
    await tx.sharedArtifactUpload.update({
      where: { id: upload.id },
      data: { status: 'COMMITTED', committedAt: now },
    });
    const scoped = scopedAudienceOf(audience);
    await recordShareEvents(tx, locked, created.externalId, [
      ...(scoped === null
        ? []
        : [{ eventType: 'PUBLISHED' as const, audience: scoped }]),
      ...(isPublic
        ? [{ eventType: 'PUBLISHED' as const, audience: 'PUBLIC' as const }]
        : []),
    ]);
    // A create for a team or organization emails its members (an org-owned
    // public link included, D14). The revise branch below cannot change the
    // owner, so it never notifies.
    if (isShareNotifiableOwner(audience))
      hooks?.onShared?.({
        artifactId: created.externalId,
        actorUserId: viewer.userId,
        newOwner: shareNoticeOwnerOf(audience),
        previousOwner: null,
      });
    return { artifactId: created.externalId };
  }

  if (before.artifactId === null)
    throw invalid("The commit mode does not match the upload's staged target.");
  const artifactRef = await tx.sharedArtifact.findUnique({
    where: { id: before.artifactId },
    select: { externalId: true },
  });
  if (artifactRef === null) throw notFound();
  // Authorization is rechecked here, under the locks; stage's is not enough.
  const lockedRow = await lockArtifactForWrite(tx, artifactRef.externalId, {
    actorUserId: viewer.userId,
  });
  const locked = await lockedActor(tx, actor);
  const row = requireManager(locked.viewer, lockedRow);
  await lockUploadRow(tx, before.id);
  const upload = await readUpload(tx, params.uploadId);
  if (upload === null || upload.createdByUserId !== viewer.userId)
    throw notFound();
  if (row.takenDownAt !== null) throw refused('takenDown');
  if (upload.kind !== row.kind) throw refused('unsupportedContent');
  const stored = readyUpload(upload, new Date());
  await appendRevision(tx, locked, row, upload, stored, {
    ...(params.mode.title === undefined ? {} : { title: params.mode.title }),
  });
  return { artifactId: row.externalId };
}

export async function republishSharedArtifact(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactRepublishParams,
): Promise<ArtifactRef> {
  if (isSharedArtifactPublicationDisabled())
    throw refused('publicationDisabled');
  const row = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: actor.viewer.userId,
  });
  // Every grant failure, an unknown artifact or a departed account included,
  // is grantRequired: a departed granter must learn the grant no longer works
  // (D8).
  if (row === null) throw refused('grantRequired');
  const locked = await lockedActor(tx, actor).catch((error: unknown) => {
    throw error instanceof SharedArtifactError
      ? refused('grantRequired')
      : error;
  });
  const { viewer } = locked;
  const upload = await readUpload(tx, params.uploadId);
  if (upload !== null) await lockUploadRow(tx, upload.id);
  const grant = await tx.sharedArtifactRepublishGrant.findUnique({
    where: { externalId: params.grantId },
    select: {
      id: true,
      artifactId: true,
      grantedByUserId: true,
      automationLocalId: true,
      automationLabel: true,
      revokedAt: true,
    },
  });
  if (grant !== null) await lockGrantRow(tx, grant.id);
  const current =
    grant === null
      ? null
      : await tx.sharedArtifactRepublishGrant.findUnique({
          where: { id: grant.id },
          select: { revokedAt: true },
        });
  if (
    grant === null ||
    current === null ||
    current.revokedAt !== null ||
    grant.artifactId !== row.id ||
    grant.grantedByUserId !== viewer.userId ||
    grant.automationLocalId !== params.automationId ||
    !isSharedArtifactManager(viewer, row)
  )
    throw refused('grantRequired');
  if (row.takenDownAt !== null) throw refused('takenDown');
  const fresh =
    upload === null ? null : await readUpload(tx, upload.externalId);
  if (
    fresh === null ||
    fresh.createdByUserId !== viewer.userId ||
    fresh.artifactId !== row.id ||
    fresh.republishGrantId !== grant.id ||
    fresh.posterForUploadId !== null
  )
    throw invalid(
      'The upload was not staged with this grant for this artifact.',
    );
  if (fresh.declaredByteLength > MAX_SHARED_ARTIFACT_BYTES)
    throw refused('tooLarge');
  if (fresh.kind !== row.kind) throw refused('unsupportedContent');
  const stored = readyUpload(fresh, new Date());
  await appendRevision(tx, locked, row, fresh, stored, {
    grant: { id: grant.id, automationLabel: grant.automationLabel },
  });
  return { artifactId: row.externalId };
}

// ---------------------------------------------------------------------------
// updateAudience, setPublic, unshare
// ---------------------------------------------------------------------------

export async function updateSharedArtifactAudience(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactUpdateAudienceParams,
  hooks?: SharedArtifactWriteHooks,
): Promise<ArtifactRef> {
  requireManager(actor.viewer, await readArtifact(tx, params.artifactId));
  const unlocked = await resolveAudience(tx, actor.viewer, params.audience);
  const lockedRow = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: actor.viewer.userId,
    extraOwners: () => [quotaOwnerOf(unlocked)],
  });
  const locked = await lockedActor(tx, actor);
  const { viewer } = locked;
  const row = requireManager(viewer, lockedRow);
  // P14: private makes the caller the owner, so only the creator may.
  if (
    params.audience.scope === 'private' &&
    row.createdByUserId !== viewer.userId
  )
    throw invalid('Only the creator can make an artifact private.');
  const target = await resolveAudience(tx, viewer, params.audience);
  if (!sameResolvedOwner(unlocked, target))
    throw new SharedArtifactError({ kind: 'conflict' });
  if (row.takenDownAt !== null) throw refused('takenDown');
  const unchanged =
    row.ownerType === target.ownerType &&
    row.ownerUserId === target.ownerUserId &&
    row.ownerOrganizationTeamId === target.ownerOrganizationTeamId &&
    row.ownerOrganizationId === target.ownerOrganizationId;
  if (unchanged) return { artifactId: row.externalId };
  // D15 (CAN-8225): a move to an owner that disallows public links clears
  // the link, so a move never exposes more than the new owner allows. The
  // global switch alone pauses links and never clears one.
  const clearsPublic = row.isPublic && !target.allowPublicArtifactSharing;
  const now = new Date();
  await tx.sharedArtifact.update({
    where: { id: row.id },
    data: {
      ownerType: target.ownerType,
      ownerUserId: target.ownerUserId,
      ownerOrganizationTeamId: target.ownerOrganizationTeamId,
      ownerOrganizationId: target.ownerOrganizationId,
      governingOrganizationId: target.governingOrganizationId,
      ...(clearsPublic ? { isPublic: false, unpublishedAt: now } : {}),
      lastChangedAt: now,
    },
  });
  await enforceQuota(tx, quotaOwnerOf(target));
  const moved = await readArtifact(tx, params.artifactId);
  if (moved !== null) await revokeGrantsLosingEdit(tx, viewer, moved);
  const oldScoped = scopedAudienceOf(row);
  const newScoped = scopedAudienceOf(target);
  await recordShareEvents(tx, locked, row.externalId, [
    ...(oldScoped === null
      ? []
      : [{ eventType: 'REVOKED' as const, audience: oldScoped }]),
    ...(clearsPublic
      ? [{ eventType: 'REVOKED' as const, audience: 'PUBLIC' as const }]
      : []),
    ...(newScoped === null
      ? []
      : [{ eventType: 'PUBLISHED' as const, audience: newScoped }]),
  ]);
  // A move to a team or organization emails the people who did not reach
  // the previous owner (the locked row).
  if (isShareNotifiableOwner(target))
    hooks?.onShared?.({
      artifactId: row.externalId,
      actorUserId: viewer.userId,
      newOwner: shareNoticeOwnerOf(target),
      previousOwner: shareNoticeOwnerOf(row),
    });
  return { artifactId: row.externalId };
}

/** Revokes active grants whose granter cannot edit `row` any more. */
async function revokeGrantsLosingEdit(
  tx: Tx,
  revoker: SharedArtifactViewer,
  row: ArtifactRow,
): Promise<void> {
  const grants = await tx.sharedArtifactRepublishGrant.findMany({
    where: { artifactId: row.id, revokedAt: null },
    select: { id: true, grantedByUserId: true },
  });
  const granters = await loadSharedArtifactViewers(
    grants.map((grant) => grant.grantedByUserId),
    tx,
  );
  const losing = grants
    .filter((grant) => {
      const granter = granters.get(grant.grantedByUserId);
      return granter === undefined || !isSharedArtifactManager(granter, row);
    })
    .map((grant) => grant.id);
  if (losing.length > 0)
    await tx.sharedArtifactRepublishGrant.updateMany({
      where: { id: { in: losing }, revokedAt: null },
      data: { revokedAt: new Date(), revokedByUserId: revoker.userId },
    });
}

export async function setSharedArtifactPublic(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactSetPublicParams,
): Promise<ArtifactRef> {
  const lockedRow = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: actor.viewer.userId,
  });
  const locked = await lockedActor(tx, actor);
  const { viewer } = locked;
  const row = requireManager(viewer, lockedRow);
  if (row.isPublic === params.public) return { artifactId: row.externalId };
  const now = new Date();
  if (params.public) {
    if (row.takenDownAt !== null) throw refused('takenDown');
    if (!isPublicSharingAllowed(row)) throw refused('publicSharingDisabled');
    await tx.sharedArtifact.update({
      where: { id: row.id },
      data: {
        isPublic: true,
        publishedAt: now,
        publishedByUserId: viewer.userId,
        lastChangedAt: now,
      },
    });
  } else {
    // Always allowed for a manager, a taken-down artifact included.
    await tx.sharedArtifact.update({
      where: { id: row.id },
      data: { isPublic: false, unpublishedAt: now, lastChangedAt: now },
    });
  }
  await recordShareEvents(tx, locked, row.externalId, [
    { eventType: params.public ? 'PUBLISHED' : 'REVOKED', audience: 'PUBLIC' },
  ]);
  return { artifactId: row.externalId };
}

export async function unshareSharedArtifact(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactUnshareParams,
): Promise<{ unshared: boolean }> {
  requireManager(actor.viewer, await readArtifact(tx, params.artifactId));
  const row = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: actor.viewer.userId,
  });
  // A concurrent unshare already deleted the artifact this caller could see.
  if (row === null) return { unshared: false };
  requireManager((await lockedActor(tx, actor)).viewer, row);
  // Revisions and uploads cascade; their delete triggers queue every object.
  const deleted = await tx.sharedArtifact.deleteMany({ where: { id: row.id } });
  return { unshared: deleted.count > 0 };
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

/**
 * Stores a report from a caller who can view the artifact (`viewer` null is
 * signed out). Past the per-artifact bound the answer is the same and
 * nothing is stored (P16). No IP address or user agent is ever stored.
 */
export async function reportSharedArtifact(
  tx: Tx,
  viewer: SharedArtifactViewer | null,
  body: SharedArtifactReportBody,
): Promise<SharedArtifactReport> {
  const before = await readArtifact(tx, body.artifactId);
  if (before === null || !sharedArtifactAccess(viewer, before).view)
    throw notFound();
  // Counted under the artifact lock, so concurrent reports cannot pass the
  // P16 bound together. Report takes no owner lock, so this cannot invert
  // the owner-then-artifact order the other writes take.
  await lockArtifactRow(tx, before.id);
  const row = await readArtifact(tx, body.artifactId);
  if (row === null || !sharedArtifactAccess(viewer, row).view) throw notFound();
  const now = new Date();
  const stored = await tx.sharedArtifactReport.count({
    where: { artifactId: row.id },
  });
  if (stored >= SHARED_ARTIFACT_MAX_REPORTS_PER_ARTIFACT)
    return {
      id: randomUUID(),
      artifactId: row.externalId,
      reason: body.reason,
      createdAt: now.toISOString(),
    };
  const report = await tx.sharedArtifactReport.create({
    data: {
      artifactId: row.id,
      reporterUserId: viewer?.userId ?? null,
      reason: reasonToDb(body.reason),
      detail: body.detail ?? null,
    },
    select: { externalId: true, createdAt: true },
  });
  return {
    id: report.externalId,
    artifactId: row.externalId,
    reason: body.reason,
    createdAt: report.createdAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// takedown (P1, P2)
// ---------------------------------------------------------------------------

export async function takedownSharedArtifact(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactTakedownParams,
): Promise<ArtifactRef> {
  const before = await readArtifact(tx, params.artifactId);
  // Neither a platform administrator nor an Owner/Admin of the governing
  // organization: not_found, even for a caller who can view the artifact.
  if (before === null || takedownAuthorityFor(actor.viewer, before) === null)
    throw notFound();
  const row = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: actor.viewer.userId,
  });
  const locked = await lockedActor(tx, actor);
  const { viewer } = locked;
  const authority = row === null ? null : takedownAuthorityFor(viewer, row);
  if (row === null || authority === null) throw notFound();
  const now = new Date();
  const action = params.action;
  if (action.type === 'take_down') {
    if (row.takenDownAt === null) {
      await tx.sharedArtifact.update({
        where: { id: row.id },
        data: {
          takenDownAt: now,
          takedownReason: reasonToDb(action.reason),
          takedownNote: action.note ?? null,
          takenDownByUserId: viewer.userId,
          takedownAuthority: authority,
          lastChangedAt: now,
        },
      });
      await recordShareEvents(
        tx,
        locked,
        row.externalId,
        activeAudiences(row).map((audience) => ({
          eventType: 'REVOKED' as const,
          audience,
        })),
      );
    } else if (
      authority === 'PLATFORM' &&
      row.takedownAuthority === 'ORGANIZATION'
    ) {
      // Raised to a platform takedown; no audience changes, so no event.
      await tx.sharedArtifact.update({
        where: { id: row.id },
        data: {
          takedownReason: reasonToDb(action.reason),
          takedownNote: action.note ?? null,
          takenDownByUserId: viewer.userId,
          takedownAuthority: 'PLATFORM',
          lastChangedAt: now,
        },
      });
    }
    return { artifactId: row.externalId };
  }
  if (row.takenDownAt === null) return { artifactId: row.externalId };
  if (authority === 'ORGANIZATION' && row.takedownAuthority === 'PLATFORM')
    throw refused('takenDown');
  // Restore leaves `isPublic` as it was, so a public link resumes.
  await tx.sharedArtifact.update({
    where: { id: row.id },
    data: {
      takenDownAt: null,
      takedownReason: null,
      takedownNote: null,
      takenDownByUserId: null,
      takedownAuthority: null,
      lastChangedAt: now,
    },
  });
  await recordShareEvents(
    tx,
    locked,
    row.externalId,
    activeAudiences(row).map((audience) => ({
      eventType: 'PUBLISHED' as const,
      audience,
    })),
  );
  return { artifactId: row.externalId };
}

// ---------------------------------------------------------------------------
// grants (D5, D8)
// ---------------------------------------------------------------------------

export async function createSharedArtifactGrant(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactGrantCreateParams,
): Promise<SharedArtifactRepublishGrant> {
  const lockedRow = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: actor.viewer.userId,
  });
  const { viewer } = await lockedActor(tx, actor);
  const row = requireManager(viewer, lockedRow);
  if (row.takenDownAt !== null) throw refused('takenDown');
  // D5: one active grant per (artifact, automation, granter), under the
  // artifact lock. Another manager's grant for the same automation id is
  // never returned or touched.
  const existing = await tx.sharedArtifactRepublishGrant.findFirst({
    where: {
      artifactId: row.id,
      automationLocalId: params.automation.id,
      grantedByUserId: viewer.userId,
      revokedAt: null,
    },
    select: GRANT_SELECT,
  });
  if (existing !== null) return grantDto(existing);
  const created = await tx.sharedArtifactRepublishGrant.create({
    data: {
      artifactId: row.id,
      grantedByUserId: viewer.userId,
      automationLocalId: params.automation.id,
      automationLabel: params.automation.label,
    },
    select: GRANT_SELECT,
  });
  return grantDto(created);
}

export async function revokeSharedArtifactGrant(
  tx: Tx,
  actor: SharedArtifactActor,
  params: SharedArtifactGrantRevokeParams,
): Promise<SharedArtifactRepublishGrant> {
  // Allowed on a taken-down artifact.
  const lockedRow = await lockArtifactForWrite(tx, params.artifactId, {
    actorUserId: actor.viewer.userId,
  });
  const { viewer } = await lockedActor(tx, actor);
  const row = requireManager(viewer, lockedRow);
  const grant = await tx.sharedArtifactRepublishGrant.findUnique({
    where: { externalId: params.grantId },
    select: GRANT_SELECT,
  });
  if (grant === null || grant.artifactId !== row.id) throw notFound();
  if (grant.revokedAt !== null) return grantDto(grant);
  const revoked = await tx.sharedArtifactRepublishGrant.update({
    where: { id: grant.id },
    data: { revokedAt: new Date(), revokedByUserId: viewer.userId },
    select: GRANT_SELECT,
  });
  return grantDto(revoked);
}
