import 'server-only';
import type {
  SharedArtifact,
  SharedArtifactAudienceInput,
  SharedArtifactRepublishGrant,
  SharedArtifactRevision,
} from '@canopy/protocol/canopy-core';
import {
  SHARED_ARTIFACT_ALL_MEDIA_TYPES,
  SHARED_ARTIFACT_POSTER_MEDIA_TYPES,
  SHARED_ARTIFACT_ORGANIZATION_QUOTA_BYTES,
  SHARED_ARTIFACT_PERSONAL_QUOTA_BYTES,
  type SharedArtifactKind,
  type SharedArtifactMediaType,
  type SharedArtifactReportReason,
} from '@canopy/protocol/shared-artifacts';
import { Prisma } from '../../../generated/client';
import {
  isPublicSharingAllowed,
  loadSharedArtifactViewer,
  sharedArtifactPermissions,
  type SharedArtifactAccess,
  type SharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';

/**
 * Shared artifact service core (CAN-8016): row shapes, DTO building, typed
 * failures, row locks, quota and audience resolution. The operations live in
 * `writes.ts` and `reads.ts`. No DTO ever carries an object key, a wrapped
 * key, a key version, `bytesUsed`, a viewer key or a numeric id.
 */

export type SharedArtifactFailureCode =
  | 'tooLarge'
  | 'quotaExceeded'
  | 'publicSharingDisabled'
  | 'publicationDisabled'
  | 'grantRequired'
  | 'uploadNotReady'
  | 'unsupportedContent'
  | 'takenDown';

export type SharedArtifactFailure =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'invalid_argument'; readonly message: string }
  | { readonly kind: 'code'; readonly code: SharedArtifactFailureCode }
  /** P15: too many staged uploads. */
  | { readonly kind: 'resource_exhausted'; readonly message: string }
  /** A concurrent write moved the artifact's owner; retry the call. */
  | { readonly kind: 'conflict' };

export class SharedArtifactError extends Error {
  constructor(readonly failure: SharedArtifactFailure) {
    super(
      failure.kind === 'code'
        ? `Shared artifact refused: ${failure.code}.`
        : `Shared artifact refused: ${failure.kind}.`,
    );
    this.name = 'SharedArtifactError';
  }
}

export const notFound = (): SharedArtifactError =>
  new SharedArtifactError({ kind: 'not_found' });
export const invalid = (message: string): SharedArtifactError =>
  new SharedArtifactError({ kind: 'invalid_argument', message });
export const refused = (code: SharedArtifactFailureCode): SharedArtifactError =>
  new SharedArtifactError({ kind: 'code', code });

/** Who is acting and through which surface (for share events). */
export interface SharedArtifactActor {
  readonly viewer: SharedArtifactViewer;
  readonly surface: 'API' | 'WEB';
}

const KIND_TO_DB = {
  html: 'HTML',
  markdown: 'MARKDOWN',
  image: 'IMAGE',
  pdf: 'PDF',
  site: 'SITE',
} as const satisfies Record<SharedArtifactKind, string>;
const KIND_FROM_DB = {
  HTML: 'html',
  MARKDOWN: 'markdown',
  IMAGE: 'image',
  PDF: 'pdf',
  SITE: 'site',
} as const satisfies Record<(typeof KIND_TO_DB)[SharedArtifactKind], string>;

export function kindToDb(kind: SharedArtifactKind) {
  return KIND_TO_DB[kind];
}
export function kindFromDb(
  kind: keyof typeof KIND_FROM_DB,
): SharedArtifactKind {
  return KIND_FROM_DB[kind];
}

const REASON_TO_DB = {
  malware_or_phishing: 'MALWARE_OR_PHISHING',
  illegal_content: 'ILLEGAL_CONTENT',
  harassment: 'HARASSMENT',
  private_information: 'PRIVATE_INFORMATION',
  spam: 'SPAM',
  other: 'OTHER',
} as const satisfies Record<SharedArtifactReportReason, string>;
const REASON_FROM_DB = {
  MALWARE_OR_PHISHING: 'malware_or_phishing',
  ILLEGAL_CONTENT: 'illegal_content',
  HARASSMENT: 'harassment',
  PRIVATE_INFORMATION: 'private_information',
  SPAM: 'spam',
  OTHER: 'other',
} as const satisfies Record<
  (typeof REASON_TO_DB)[SharedArtifactReportReason],
  SharedArtifactReportReason
>;

export function reasonToDb(reason: SharedArtifactReportReason) {
  return REASON_TO_DB[reason];
}
export function reasonFromDb(
  reason: keyof typeof REASON_FROM_DB,
): SharedArtifactReportReason {
  return REASON_FROM_DB[reason];
}

/** A stored media type, checked against the contract's list. */
export function asMediaType(value: string): SharedArtifactMediaType {
  const found = SHARED_ARTIFACT_ALL_MEDIA_TYPES.find((type) => type === value);
  if (found === undefined)
    throw new Error('A stored shared artifact media type is not accepted.');
  return found;
}

/** A stored poster media type, which the upload route already accepted. */
function asPosterMediaType(value: string) {
  const found = SHARED_ARTIFACT_POSTER_MEDIA_TYPES.find(
    (type) => type === value,
  );
  if (found === undefined)
    throw new Error(
      'A stored shared artifact poster media type is not accepted.',
    );
  return found;
}

export const REVISION_SELECT = {
  id: true,
  externalId: true,
  revisionNumber: true,
  contentHash: true,
  byteLength: true,
  mediaType: true,
  posterHash: true,
  posterByteLength: true,
  posterMediaType: true,
  pageCount: true,
  automationLabel: true,
  createdAt: true,
  authorUser: { select: { externalId: true, name: true } },
  republishGrant: { select: { externalId: true } },
} satisfies Prisma.SharedArtifactRevisionSelect;

export const ARTIFACT_SELECT = {
  id: true,
  externalId: true,
  kind: true,
  title: true,
  ownerType: true,
  ownerUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
  governingOrganizationId: true,
  createdByUserId: true,
  latestRevisionNumber: true,
  isPublic: true,
  publishedAt: true,
  unpublishedAt: true,
  publishedByUserId: true,
  takenDownAt: true,
  takedownReason: true,
  takedownAuthority: true,
  viewCount: true,
  uniqueViewCount: true,
  bytesUsed: true,
  lastChangedAt: true,
  createdAt: true,
  createdByUser: { select: { externalId: true, name: true } },
  ownerUser: { select: { externalId: true, name: true } },
  ownerOrganizationTeam: {
    select: {
      externalId: true,
      name: true,
      organizationId: true,
      organization: { select: { externalId: true, name: true } },
    },
  },
  ownerOrganization: { select: { externalId: true, name: true } },
  governingOrganization: {
    select: {
      deletedAt: true,
      config: { select: { allowPublicArtifactSharing: true } },
    },
  },
  revisions: {
    orderBy: { revisionNumber: 'desc' },
    take: 1,
    select: REVISION_SELECT,
  },
  _count: { select: { revisions: true } },
} satisfies Prisma.SharedArtifactSelect;

export type ArtifactRow = Prisma.SharedArtifactGetPayload<{
  select: typeof ARTIFACT_SELECT;
}>;
export type RevisionRow = Prisma.SharedArtifactRevisionGetPayload<{
  select: typeof REVISION_SELECT;
}>;

export const GRANT_SELECT = {
  id: true,
  externalId: true,
  artifactId: true,
  grantedByUserId: true,
  automationLocalId: true,
  automationLabel: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
  grantedByUser: { select: { externalId: true, name: true } },
  artifact: { select: { externalId: true } },
} satisfies Prisma.SharedArtifactRepublishGrantSelect;

export type GrantRow = Prisma.SharedArtifactRepublishGrantGetPayload<{
  select: typeof GRANT_SELECT;
}>;

/**
 * A revision DTO. `manager` is the caller's `canEdit` (the manager rule): only
 * a manager sees the grant id behind an automation revision; everyone else
 * gets `grantId: null` with the label (CAN-8019).
 */
export function revisionDto(
  row: RevisionRow,
  manager: boolean,
): SharedArtifactRevision {
  return {
    id: row.externalId,
    revisionNumber: row.revisionNumber,
    sha256: row.contentHash,
    byteLength: row.byteLength,
    mediaType: asMediaType(row.mediaType),
    author: {
      userId: row.authorUser?.externalId ?? null,
      name: row.authorUser?.name ?? null,
    },
    createdAt: row.createdAt.toISOString(),
    // CAN-8231: the poster's description only; its bytes come from the
    // poster route, and its storage fields never leave the server.
    ...(row.posterHash === null ||
    row.posterByteLength === null ||
    row.posterMediaType === null
      ? {}
      : {
          poster: {
            mediaType: asPosterMediaType(row.posterMediaType),
            byteLength: row.posterByteLength,
            sha256: row.posterHash,
          },
        }),
    ...(row.pageCount === null ? {} : { pageCount: row.pageCount }),
    ...(row.automationLabel === null
      ? {}
      : {
          republish: {
            grantId: manager ? (row.republishGrant?.externalId ?? null) : null,
            automationLabel: row.automationLabel,
          },
        }),
  };
}

export function grantDto(row: GrantRow): SharedArtifactRepublishGrant {
  return {
    id: row.externalId,
    artifactId: row.artifact.externalId,
    grantedBy: {
      userId: row.grantedByUser.externalId,
      name: row.grantedByUser.name,
    },
    automation: { id: row.automationLocalId, label: row.automationLabel },
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

function ownerDto(row: ArtifactRow): SharedArtifact['owner'] {
  switch (row.ownerType) {
    case 'USER':
      if (row.ownerUser === null) break;
      return {
        type: 'user',
        userId: row.ownerUser.externalId,
        name: row.ownerUser.name,
      };
    case 'TEAM':
      if (row.ownerOrganizationTeam === null) break;
      return {
        type: 'team',
        teamId: row.ownerOrganizationTeam.externalId,
        name: row.ownerOrganizationTeam.name,
        organization: {
          id: row.ownerOrganizationTeam.organization.externalId,
          name: row.ownerOrganizationTeam.organization.name,
        },
      };
    case 'ORGANIZATION':
      if (row.ownerOrganization === null) break;
      return {
        type: 'organization',
        organizationId: row.ownerOrganization.externalId,
        name: row.ownerOrganization.name,
      };
  }
  throw new Error('A shared artifact owner row is missing.');
}

const SCOPE = {
  USER: 'private',
  TEAM: 'team',
  ORGANIZATION: 'organization',
} as const;

/** The artifact DTO for a caller with `access`. */
export function artifactDto(
  row: ArtifactRow,
  access: SharedArtifactAccess,
): SharedArtifact {
  const latest = row.revisions[0];
  if (latest === undefined)
    throw new Error('A shared artifact has no latest revision.');
  return {
    id: row.externalId,
    kind: kindFromDb(row.kind),
    mediaType: asMediaType(latest.mediaType),
    title: row.title,
    shareScope: SCOPE[row.ownerType],
    owner: ownerDto(row),
    createdBy: {
      userId: row.createdByUser?.externalId ?? null,
      name: row.createdByUser?.name ?? null,
    },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.lastChangedAt.toISOString(),
    public: {
      enabled: row.isPublic,
      publishedAt: row.publishedAt?.toISOString() ?? null,
      unpublishedAt: row.unpublishedAt?.toISOString() ?? null,
    },
    latestRevision: revisionDto(latest, access.manager),
    revisionCount: row._count.revisions,
    takedown:
      row.takenDownAt === null || row.takedownReason === null
        ? null
        : {
            takenDownAt: row.takenDownAt.toISOString(),
            reason: reasonFromDb(row.takedownReason),
          },
    ...(access.manager
      ? { viewCounts: { total: row.viewCount, unique: row.uniqueViewCount } }
      : {}),
    permissions: sharedArtifactPermissions(access),
    publicSharingAllowed: isPublicSharingAllowed(row),
  };
}

type Tx = Prisma.TransactionClient;

/** The owner whose quota an artifact counts against. */
export type QuotaOwner =
  | { readonly type: 'organization'; readonly id: number }
  | { readonly type: 'user'; readonly id: number };

export function quotaOwnerOf(row: {
  readonly governingOrganizationId: number | null;
  readonly ownerUserId: number | null;
}): QuotaOwner {
  if (row.governingOrganizationId !== null)
    return { type: 'organization', id: row.governingOrganizationId };
  if (row.ownerUserId !== null) return { type: 'user', id: row.ownerUserId };
  throw new Error('A shared artifact has no quota owner.');
}

/**
 * Takes the per-owner quota locks in the fixed order: organization rows by
 * ascending id, then user rows by ascending id. Among the user rows, the
 * acting account's own row is share-locked (unless it is also an owner), so
 * an account disable, which updates that row, either commits before the
 * write re-reads the caller or waits for the write to end. The artifact,
 * upload and grant rows are locked after this, in that order.
 */
export async function lockOwners(
  tx: Tx,
  owners: readonly QuotaOwner[],
  actorUserId: number,
): Promise<void> {
  const organizations = [
    ...new Set(
      owners.filter((o) => o.type === 'organization').map((o) => o.id),
    ),
  ].sort((a, b) => a - b);
  const ownerUsers = new Set(
    owners.filter((o) => o.type === 'user').map((o) => o.id),
  );
  const users = [...new Set([...ownerUsers, actorUserId])].sort(
    (a, b) => a - b,
  );
  if (organizations.length > 0)
    await tx.$queryRaw(Prisma.sql`
      SELECT id FROM organizations WHERE id IN (${Prisma.join(organizations)})
      ORDER BY id FOR UPDATE
    `);
  // One row per statement keeps the ascending order across the two modes.
  for (const id of users) {
    await tx.$queryRaw(
      ownerUsers.has(id)
        ? Prisma.sql`SELECT id FROM users WHERE id = ${id} FOR UPDATE`
        : Prisma.sql`SELECT id FROM users WHERE id = ${id} FOR SHARE`,
    );
  }
}

export async function lockArtifactRow(tx: Tx, id: number): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM shared_artifacts WHERE id = ${id} FOR UPDATE`,
  );
}

export async function lockUploadRow(tx: Tx, id: number): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM shared_artifact_uploads WHERE id = ${id} FOR UPDATE`,
  );
}

export async function lockGrantRow(tx: Tx, id: number): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT id FROM shared_artifact_republish_grants WHERE id = ${id} FOR UPDATE`,
  );
}

export function readArtifact(
  tx: Pick<Tx, 'sharedArtifact'>,
  externalId: string,
): Promise<ArtifactRow | null> {
  return tx.sharedArtifact.findUnique({
    where: { externalId },
    select: ARTIFACT_SELECT,
  });
}

function sameOwner(a: ArtifactRow, b: ArtifactRow): boolean {
  return (
    a.ownerType === b.ownerType &&
    a.ownerUserId === b.ownerUserId &&
    a.ownerOrganizationTeamId === b.ownerOrganizationTeamId &&
    a.ownerOrganizationId === b.ownerOrganizationId &&
    a.governingOrganizationId === b.governingOrganizationId
  );
}

/**
 * The write-path read of an existing artifact: read it unlocked to learn its
 * owner, take the owner locks (plus `extraOwners`), lock the artifact, then
 * re-read. Every write takes the owner locks, quota or not, so it serializes
 * with membership changes (see `lockedActor`). When a concurrent audience
 * move changed the owner, abort with a retryable conflict rather than
 * continue under the wrong owner's lock. A missing artifact is null.
 */
export async function lockArtifactForWrite(
  tx: Tx,
  externalId: string,
  options: {
    /** The acting account, share-locked with the owners (see `lockOwners`). */
    readonly actorUserId: number;
    readonly extraOwners?: (row: ArtifactRow) => readonly QuotaOwner[];
  },
): Promise<ArtifactRow | null> {
  const before = await readArtifact(tx, externalId);
  if (before === null) return null;
  await lockOwners(
    tx,
    [quotaOwnerOf(before), ...(options.extraOwners?.(before) ?? [])],
    options.actorUserId,
  );
  await lockArtifactRow(tx, before.id);
  const after = await readArtifact(tx, externalId);
  if (after === null) return null;
  if (!sameOwner(before, after))
    throw new SharedArtifactError({ kind: 'conflict' });
  return after;
}

/**
 * The caller re-read inside the write, after its owner locks. The caller's
 * memberships are first read before the transaction, and a departure can
 * commit while the write waits for a lock. Every organization or team
 * membership change locks its organization row first (CAN-5640), as an
 * organization artifact's owner lock does, and an account disable updates
 * the caller's user row, which `lockOwners` share-locks; so this read sees
 * any departure or disable that committed before the locks were granted. An
 * account that is no longer active is `not_found`, as a signed-out caller is.
 */
export async function lockedActor(
  tx: Tx,
  actor: SharedArtifactActor,
): Promise<SharedArtifactActor> {
  const viewer = await loadSharedArtifactViewer(actor.viewer.userId, tx);
  if (viewer === null) throw notFound();
  return { ...actor, viewer };
}

/** Bytes over the owner's retained revisions, read after its lock. */
export async function ownerUsage(tx: Tx, owner: QuotaOwner): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ used: bigint | null }[]>(
    owner.type === 'organization'
      ? Prisma.sql`
          SELECT SUM(bytes_used)::bigint AS used FROM shared_artifacts
          WHERE governing_organization_id = ${owner.id}`
      : Prisma.sql`
          SELECT SUM(bytes_used)::bigint AS used FROM shared_artifacts
          WHERE owner_type = 'USER' AND owner_user_id = ${owner.id}`,
  );
  return row?.used ?? BigInt(0);
}

export function quotaFor(owner: QuotaOwner): bigint {
  return BigInt(
    owner.type === 'organization'
      ? SHARED_ARTIFACT_ORGANIZATION_QUOTA_BYTES
      : SHARED_ARTIFACT_PERSONAL_QUOTA_BYTES,
  );
}

/** Refuses with `quotaExceeded` when the owner's usage is over quota. */
export async function enforceQuota(tx: Tx, owner: QuotaOwner): Promise<void> {
  if ((await ownerUsage(tx, owner)) > quotaFor(owner))
    throw refused('quotaExceeded');
}

/** The owner columns an audience resolves to, written together. */
export interface ResolvedAudience {
  readonly ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  readonly ownerUserId: number | null;
  readonly ownerOrganizationTeamId: number | null;
  readonly ownerOrganizationId: number | null;
  readonly governingOrganizationId: number | null;
  readonly allowPublicArtifactSharing: boolean;
}

/**
 * Resolves an audience input to owner columns. The caller must be a member
 * of the target team (and its organization) or organization, or an Owner or
 * Admin of the target's organization; otherwise `not_found`. A tombstoned
 * organization is `not_found`; a Personal organization is `invalid_argument`
 * (P12). `private` is the caller's own scope; P14 is the caller's check.
 */
export async function resolveAudience(
  tx: Tx,
  viewer: SharedArtifactViewer,
  audience: SharedArtifactAudienceInput,
): Promise<ResolvedAudience> {
  switch (audience.scope) {
    case 'private':
      return {
        ownerType: 'USER',
        ownerUserId: viewer.userId,
        ownerOrganizationTeamId: null,
        ownerOrganizationId: null,
        governingOrganizationId: null,
        allowPublicArtifactSharing: true,
      };
    case 'team': {
      const team = await tx.organizationTeam.findUnique({
        where: { externalId: audience.teamId },
        select: {
          id: true,
          organizationId: true,
          organization: {
            select: {
              deletedAt: true,
              personalOwnerUserId: true,
              config: { select: { allowPublicArtifactSharing: true } },
            },
          },
        },
      });
      if (team === null || team.organization.deletedAt !== null)
        throw notFound();
      const member =
        viewer.teamIds.has(team.id) &&
        viewer.organizationIds.has(team.organizationId);
      if (!member && !viewer.managedOrganizationIds.has(team.organizationId))
        throw notFound();
      if (team.organization.personalOwnerUserId !== null)
        throw invalid('A personal organization is not a team audience.');
      return {
        ownerType: 'TEAM',
        ownerUserId: null,
        ownerOrganizationTeamId: team.id,
        ownerOrganizationId: null,
        governingOrganizationId: team.organizationId,
        allowPublicArtifactSharing:
          team.organization.config?.allowPublicArtifactSharing === true,
      };
    }
    case 'organization': {
      const organization = await tx.organization.findUnique({
        where: { externalId: audience.organizationId },
        select: {
          id: true,
          deletedAt: true,
          personalOwnerUserId: true,
          config: { select: { allowPublicArtifactSharing: true } },
        },
      });
      if (
        organization === null ||
        organization.deletedAt !== null ||
        !viewer.organizationIds.has(organization.id)
      )
        throw notFound();
      if (organization.personalOwnerUserId !== null)
        throw invalid(
          'A personal organization is not an organization audience; use private.',
        );
      return {
        ownerType: 'ORGANIZATION',
        ownerUserId: null,
        ownerOrganizationTeamId: null,
        ownerOrganizationId: organization.id,
        governingOrganizationId: organization.id,
        allowPublicArtifactSharing:
          organization.config?.allowPublicArtifactSharing === true,
      };
    }
  }
}

/**
 * Whether two resolutions of one audience input name the same owner. A
 * resolution read again under the owner locks can only differ when the
 * caller lost the target (`not_found` first) or it moved meanwhile.
 */
export function sameResolvedOwner(
  a: ResolvedAudience,
  b: ResolvedAudience,
): boolean {
  return (
    a.ownerType === b.ownerType &&
    a.ownerUserId === b.ownerUserId &&
    a.ownerOrganizationTeamId === b.ownerOrganizationTeamId &&
    a.ownerOrganizationId === b.ownerOrganizationId &&
    a.governingOrganizationId === b.governingOrganizationId
  );
}

export function quotaOwnerOfAudience(audience: ResolvedAudience): QuotaOwner {
  return quotaOwnerOf(audience);
}

export type ShareEventAudienceValue = 'PUBLIC' | 'TEAM' | 'ORGANIZATION';

/** The team or organization audience an artifact's owner is, if any. */
export function scopedAudienceOf(row: {
  readonly ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
}): ShareEventAudienceValue | null {
  if (row.ownerType === 'TEAM') return 'TEAM';
  if (row.ownerType === 'ORGANIZATION') return 'ORGANIZATION';
  return null;
}

/**
 * Writes share events in the instruction's transaction, so a replay writes
 * none (P10). Ids and enums only.
 */
export async function recordShareEvents(
  tx: Tx,
  actor: SharedArtifactActor,
  artifactExternalId: string,
  events: readonly {
    readonly eventType: 'PUBLISHED' | 'REVOKED';
    readonly audience: ShareEventAudienceValue;
  }[],
): Promise<void> {
  if (events.length === 0) return;
  await tx.shareEvent.createMany({
    data: events.map((event) => ({
      entityType: 'SHARED_ARTIFACT',
      eventType: event.eventType,
      surface: actor.surface,
      audience: event.audience,
      entityExternalId: artifactExternalId,
      actorUserId: actor.viewer.userId,
    })),
  });
}

/** The audiences active on a live artifact: its team/organization audience, and PUBLIC when the link is on. */
export function activeAudiences(row: {
  readonly ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  readonly isPublic: boolean;
}): ShareEventAudienceValue[] {
  const scoped = scopedAudienceOf(row);
  return [
    ...(scoped === null ? [] : [scoped]),
    ...(row.isPublic ? (['PUBLIC'] as const) : []),
  ];
}
