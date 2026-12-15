import 'server-only';
import type {
  SharedArtifact,
  SharedArtifactGetResult,
  SharedArtifactListParams,
  SharedArtifactListResult,
} from '@canopy/protocol/canopy-core';
import { SHARED_ARTIFACT_LIST_DEFAULT_LIMIT } from '@canopy/protocol/shared-artifacts';
import type { Prisma } from '../../../generated/client';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { keyedHashHex } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { isActiveSignedInAccount } from './account-standing';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
} from '@/lib/pagination/keyset-cursor';
import { prisma } from '@/lib/prisma';
import {
  loadSharedArtifactViewer,
  sharedArtifactAccess,
  type SharedArtifactAccess,
  type SharedArtifactViewer,
} from '@/lib/shared-resources/shared-artifact-auth';
import {
  ARTIFACT_SELECT,
  GRANT_SELECT,
  REVISION_SELECT,
  artifactDto,
  grantDto,
  invalid,
  notFound,
  readArtifact,
  revisionDto,
  type ArtifactRow,
} from './service-core';

const logger = loggerFor('shared-artifacts');

/** P9: stop adding unique viewer rows past this many per artifact. */
export const SHARED_ARTIFACT_MAX_UNIQUE_VIEWERS = 100_000;
const VIEWER_KEY_CONTEXT = 'shared-artifact-viewer';

type Client = Pick<
  Prisma.TransactionClient,
  'sharedArtifact' | 'sharedArtifactRevision' | 'sharedArtifactRepublishGrant'
>;

/**
 * P3: a platform administrator's read of an artifact they could not read
 * otherwise is logged with ids only.
 */
function logPlatformRead(
  viewer: SharedArtifactViewer | null,
  row: ArtifactRow,
  access: SharedArtifactAccess,
  surface: string,
): void {
  if (viewer === null || !access.platformOnly) return;
  logger.info('Shared artifact read by a platform administrator', {
    artifactId: row.externalId,
    userId: viewer.externalId,
    surface,
  });
}

/** `core.sharedArtifact.get` for a signed-in caller. */
export async function getSharedArtifact(
  viewer: SharedArtifactViewer,
  artifactId: string,
  client: Client = prisma,
): Promise<SharedArtifactGetResult> {
  const row = await readArtifact(client, artifactId);
  const access = row === null ? null : sharedArtifactAccess(viewer, row);
  if (row === null || access === null || !access.view) throw notFound();
  logPlatformRead(viewer, row, access, 'get');
  const artifact = artifactDto(row, access);
  if (!access.manager) return { artifact };
  const [revisions, grants] = await Promise.all([
    client.sharedArtifactRevision.findMany({
      where: { artifactId: row.id },
      orderBy: { revisionNumber: 'desc' },
      select: REVISION_SELECT,
    }),
    client.sharedArtifactRepublishGrant.findMany({
      where: { artifactId: row.id, revokedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: GRANT_SELECT,
    }),
  ]);
  return {
    artifact,
    // Only managers reach this list.
    revisions: revisions.map((revision) => revisionDto(revision, true)),
    republishGrants: grants.map(grantDto),
  };
}

/** The artifact DTO alone, for an instruction's answer. */
export async function readSharedArtifactDto(
  viewer: SharedArtifactViewer,
  artifactId: string,
): Promise<SharedArtifact> {
  return (await getSharedArtifact(viewer, artifactId)).artifact;
}

const TOMBSTONE_FREE: Prisma.SharedArtifactWhereInput = {
  OR: [
    { governingOrganizationId: null },
    { governingOrganization: { deletedAt: null } },
  ],
};

function reachWhere(
  viewer: SharedArtifactViewer,
): Prisma.SharedArtifactWhereInput {
  return {
    OR: [
      { ownerType: 'USER', ownerUserId: viewer.userId },
      {
        ownerType: 'TEAM',
        ownerOrganizationTeamId: { in: [...viewer.teamIds] },
        governingOrganizationId: { in: [...viewer.organizationIds] },
      },
      {
        ownerType: 'ORGANIZATION',
        ownerOrganizationId: { in: [...viewer.organizationIds] },
      },
    ],
  };
}

/**
 * `core.sharedArtifact.list`. Each view's filter is narrower than `get`'s
 * predicates, and every row is checked again with them, so every listed item
 * is readable by the same caller.
 */
export async function listSharedArtifacts(
  viewer: SharedArtifactViewer,
  params: SharedArtifactListParams,
): Promise<SharedArtifactListResult> {
  const cursor =
    params.cursor === undefined ? null : decodeKeysetCursor(params.cursor);
  if (params.cursor !== undefined && cursor === null)
    throw invalid('The cursor is not valid.');
  const limit = params.limit ?? SHARED_ARTIFACT_LIST_DEFAULT_LIMIT;

  let scope: Prisma.SharedArtifactWhereInput;
  switch (params.view) {
    case 'mine':
      if (params.organizationId !== undefined)
        throw invalid('The mine view takes no organization.');
      // Created by the caller and still reachable or managed; taken-down included.
      scope = {
        createdByUserId: viewer.userId,
        OR: [
          reachWhere(viewer),
          {
            governingOrganizationId: {
              in: [...viewer.managedOrganizationIds],
            },
          },
        ],
      };
      break;
    case 'sharedWithMe': {
      const organizationFilter =
        params.organizationId === undefined
          ? null
          : await prisma.organization.findUnique({
              where: { externalId: params.organizationId },
              select: { id: true, deletedAt: true },
            });
      if (
        params.organizationId !== undefined &&
        (organizationFilter === null ||
          organizationFilter.deletedAt !== null ||
          !viewer.organizationIds.has(organizationFilter.id))
      )
        throw notFound();
      // P11: the caller's own artifacts are in `mine`.
      scope = {
        ownerType: { in: ['TEAM', 'ORGANIZATION'] },
        takenDownAt: null,
        OR: [
          { createdByUserId: null },
          { createdByUserId: { not: viewer.userId } },
        ],
        AND: [
          reachWhere(viewer),
          ...(organizationFilter === null
            ? []
            : [{ governingOrganizationId: organizationFilter.id }]),
        ],
      };
      break;
    }
    case 'organizationPublic': {
      if (params.organizationId === undefined)
        throw invalid('The organizationPublic view needs an organization.');
      const organization = await prisma.organization.findUnique({
        where: { externalId: params.organizationId },
        select: { id: true, deletedAt: true },
      });
      if (
        organization === null ||
        organization.deletedAt !== null ||
        !viewer.managedOrganizationIds.has(organization.id)
      )
        throw notFound();
      // Paused and taken-down links included.
      scope = { governingOrganizationId: organization.id, isPublic: true };
      break;
    }
  }

  const cursorDate = cursor === null ? null : new Date(cursor.ts);
  const rows = await prisma.sharedArtifact.findMany({
    where: {
      AND: [
        scope,
        TOMBSTONE_FREE,
        ...(cursor === null || cursorDate === null
          ? []
          : [
              {
                OR: [
                  { lastChangedAt: { lt: cursorDate } },
                  {
                    lastChangedAt: cursorDate,
                    externalId: { lt: cursor.id },
                  },
                ],
              },
            ]),
      ],
    },
    orderBy: [{ lastChangedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
    select: ARTIFACT_SELECT,
  });
  const page = rows.slice(0, limit);
  const artifacts = page.flatMap((row) => {
    const access = sharedArtifactAccess(viewer, row);
    return access.view && !access.platformOnly
      ? [artifactDto(row, access)]
      : [];
  });
  const last = page.at(-1);
  return {
    artifacts,
    nextCursor:
      rows.length > limit && last !== undefined
        ? encodeKeysetCursor({
            ts: last.lastChangedAt.toISOString(),
            id: last.externalId,
          })
        : null,
  };
}

// ---------------------------------------------------------------------------
// Read routes: the share page, the content route and the report route
// ---------------------------------------------------------------------------

/**
 * P13: the viewer a read route acts for. A signed-in caller whose account is
 * inactive or anonymous is treated as signed out (`null`), so signing in
 * never takes away a working public link.
 */
export async function resolveSharedArtifactReadViewer(
  user: CurrentAccountUser | null,
): Promise<SharedArtifactViewer | null> {
  if (user === null || user.isAnonymous || user.status !== 'ACTIVE')
    return null;
  return loadSharedArtifactViewer(user.id);
}

/**
 * Authorizes a read-route caller: the same predicates as `get`, plus, for a
 * signed-out caller (P5), a publisher whose account is still active. Null
 * for anything not readable.
 */
async function authorizeRead(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<{ row: ArtifactRow; access: SharedArtifactAccess } | null> {
  const row = await readArtifact(prisma, artifactId);
  if (row === null) return null;
  const access = sharedArtifactAccess(viewer, row);
  if (!access.view) return null;
  if (
    viewer === null &&
    !(await isActiveSignedInAccount(row.publishedByUserId))
  )
    return null;
  return { row, access };
}

/**
 * The share page's metadata (CAN-8017's server component): the same DTO
 * `get` builds, or null. A signed-out viewer gets every permission false.
 * Records no view. `viewer` comes from {@link resolveSharedArtifactReadViewer}.
 */
export async function readSharedArtifactForPage(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<SharedArtifact | null> {
  const read = await authorizeRead(viewer, artifactId);
  if (read === null) return null;
  logPlatformRead(viewer, read.row, read.access, 'page');
  return artifactDto(read.row, read.access);
}

/** What the content route needs once a read is authorized. */
export interface AuthorizedSharedArtifactContent {
  readonly artifactRowId: number;
  readonly artifactId: string;
  /** Access rests on the public link alone: the per-artifact limit applies. */
  readonly publicOnly: boolean;
  /** P9: whether this read counts as a view. */
  readonly countView: boolean;
  readonly uniqueViewCount: number;
  readonly revision: {
    readonly objectKey: string;
    readonly encryptedDataKey: string;
    readonly encryptionKeyVersion: string;
    readonly byteLength: number;
    readonly sha256: string;
    readonly mediaType: string;
  };
}

export async function authorizeSharedArtifactContent(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<AuthorizedSharedArtifactContent | null> {
  const read = await authorizeRead(viewer, artifactId);
  if (read === null) return null;
  const { row, access } = read;
  const revision = await prisma.sharedArtifactRevision.findUnique({
    where: {
      artifactId_revisionNumber: {
        artifactId: row.id,
        revisionNumber: row.latestRevisionNumber,
      },
    },
    select: {
      objectKey: true,
      encryptedDataKey: true,
      encryptionKeyVersion: true,
      byteLength: true,
      contentHash: true,
      mediaType: true,
    },
  });
  if (revision === null) return null;
  logPlatformRead(viewer, row, access, 'content');
  return {
    artifactRowId: row.id,
    artifactId: row.externalId,
    publicOnly: access.publicOnly,
    // Editors and reads authorized only by P3 are not views.
    countView: !access.manager && !access.platformOnly,
    uniqueViewCount: row.uniqueViewCount,
    revision: {
      objectKey: revision.objectKey,
      encryptedDataKey: revision.encryptedDataKey,
      encryptionKeyVersion: revision.encryptionKeyVersion,
      byteLength: revision.byteLength,
      sha256: revision.contentHash,
      mediaType: revision.mediaType,
    },
  };
}

/** What the poster route needs once a read is authorized (CAN-8231). */
export interface AuthorizedSharedArtifactPoster {
  readonly artifactId: string;
  /** Access rests on the public link alone: the per-artifact limit applies. */
  readonly publicOnly: boolean;
  readonly poster: AuthorizedSharedArtifactContent['revision'];
}

/**
 * The latest revision's poster for a read-route caller (CAN-8231), under
 * exactly the content's authorization (`authorizeRead`, P3 and P5 included),
 * or null when the caller can't read the artifact or the latest revision has
 * no poster. Reading it is never a view.
 */
export async function authorizeSharedArtifactPoster(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<AuthorizedSharedArtifactPoster | null> {
  const read = await authorizeRead(viewer, artifactId);
  if (read === null) return null;
  const { row, access } = read;
  const poster = await readLatestPoster(row);
  if (poster === null) return null;
  logPlatformRead(viewer, row, access, 'poster');
  return { artifactId: row.externalId, publicOnly: access.publicOnly, poster };
}

/** The latest revision's stored poster, or null when it has none. */
async function readLatestPoster(
  row: ArtifactRow,
): Promise<AuthorizedSharedArtifactContent['revision'] | null> {
  const revision = await prisma.sharedArtifactRevision.findUnique({
    where: {
      artifactId_revisionNumber: {
        artifactId: row.id,
        revisionNumber: row.latestRevisionNumber,
      },
    },
    select: {
      posterObjectKey: true,
      posterEncryptedDataKey: true,
      posterEncryptionKeyVersion: true,
      posterByteLength: true,
      posterHash: true,
      posterMediaType: true,
    },
  });
  if (
    revision === null ||
    revision.posterObjectKey === null ||
    revision.posterEncryptedDataKey === null ||
    revision.posterEncryptionKeyVersion === null ||
    revision.posterByteLength === null ||
    revision.posterHash === null ||
    revision.posterMediaType === null
  )
    return null;
  return {
    objectKey: revision.posterObjectKey,
    encryptedDataKey: revision.posterEncryptedDataKey,
    encryptionKeyVersion: revision.posterEncryptionKeyVersion,
    byteLength: revision.posterByteLength,
    sha256: revision.posterHash,
    mediaType: revision.posterMediaType,
  };
}

/** What a public artifact's link preview card is drawn from. */
export interface SharedArtifactCardSource {
  readonly artifact: SharedArtifact;
  /**
   * Reads the latest revision's stored poster (null when it has none). A
   * separate step, so the card route can spend its per-artifact budget, and
   * skip the query for a revision whose DTO names no PNG poster, first.
   */
  readonly readPoster: () => Promise<
    AuthorizedSharedArtifactContent['revision'] | null
  >;
}

/**
 * The link preview card's read: always signed out (whatever the request
 * carries, so a card never shows more than the public link does), with the
 * poster read under the same authorization. Null when a signed-out reader
 * can't read the artifact. Never a view.
 */
export async function readSharedArtifactCardSource(
  artifactId: string,
): Promise<SharedArtifactCardSource | null> {
  const read = await authorizeRead(null, artifactId);
  if (read === null) return null;
  return {
    artifact: artifactDto(read.row, read.access),
    readPoster: () => readLatestPoster(read.row),
  };
}

/**
 * The unique-view key: a keyed hash of the artifact and the signed-in user,
 * or of the artifact and the trusted client IP. Null when a signed-out
 * viewer has no resolvable IP (the total still counts). Only the hash is
 * stored.
 */
export function sharedArtifactViewerKey(
  artifactId: string,
  viewer: SharedArtifactViewer | null,
  clientIp: string | null,
): string | null {
  if (viewer !== null)
    return keyedHashHex(
      `user:${artifactId}:${viewer.externalId}`,
      VIEWER_KEY_CONTEXT,
    );
  if (clientIp === null) return null;
  return keyedHashHex(`ip:${artifactId}:${clientIp}`, VIEWER_KEY_CONTEXT);
}

/**
 * Records a counted view (P9): one bounded viewer insert, then one raw
 * counter update that touches neither `last_changed_at` nor `updated_at`.
 */
export async function recordSharedArtifactView(
  content: Pick<
    AuthorizedSharedArtifactContent,
    'artifactRowId' | 'uniqueViewCount'
  >,
  viewerKey: string | null,
): Promise<void> {
  let inserted = 0;
  if (
    viewerKey !== null &&
    content.uniqueViewCount < SHARED_ARTIFACT_MAX_UNIQUE_VIEWERS
  ) {
    inserted = await prisma.$executeRaw`
      INSERT INTO shared_artifact_viewers (artifact_id, viewer_key)
      VALUES (${content.artifactRowId}, ${viewerKey})
      ON CONFLICT (artifact_id, viewer_key) DO NOTHING
    `;
  }
  await prisma.$executeRaw`
    UPDATE shared_artifacts
    SET view_count = view_count + 1,
        unique_view_count = unique_view_count + ${inserted > 0 ? 1 : 0}
    WHERE id = ${content.artifactRowId}
  `;
}
