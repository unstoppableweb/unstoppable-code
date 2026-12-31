import 'server-only';
import type {
  AnySharedArtifact,
  AnySharedArtifactGetResult,
  AnySharedArtifactListResult,
  SharedArtifact,
  SharedArtifactListParams,
} from '@canopy/protocol/canopy-core';
import { SHARED_ARTIFACT_LIST_DEFAULT_LIMIT } from '@canopy/protocol/shared-artifacts';
import type { Prisma } from '../../../generated/client';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { keyedHashHex } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import { isActiveSignedInAccount } from './account-standing';
import {
  acceptSharedArtifactGrant,
  claimPendingSharedArtifactInvitesBestEffort,
} from './people';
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
  anyArtifactDto,
  artifactDto,
  grantDto,
  invalid,
  isLiveRow,
  liveArtifactDto,
  notFound,
  readArtifact,
  revisionDto,
  type ArtifactRow,
} from './service-core';

const logger = loggerFor('shared-artifacts');

export const SHARED_ARTIFACT_MAX_UNIQUE_VIEWERS = 100_000;
const VIEWER_KEY_CONTEXT = 'shared-artifact-viewer';

type Client = Pick<
  Prisma.TransactionClient,
  'sharedArtifact' | 'sharedArtifactRevision' | 'sharedArtifactRepublishGrant'
>;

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

export interface SharedArtifactReadOptions {
  readonly includeLive?: boolean;
  readonly desktop?: boolean;
  readonly keepInvitePending?: boolean;
}

export async function getSharedArtifact(
  viewer: SharedArtifactViewer,
  artifactId: string,
  options: SharedArtifactReadOptions = {},
  client: Client = prisma,
): Promise<AnySharedArtifactGetResult> {
  const row = await readArtifact(client, artifactId);
  const access = row === null ? null : sharedArtifactAccess(viewer, row);
  if (row === null || access === null || !access.view) throw notFound();
  if (isLiveRow(row) && options.includeLive !== true) throw notFound();
  if (options.keepInvitePending !== true)
    await acceptSharedArtifactGrant(viewer, row, access);
  logPlatformRead(viewer, row, access, 'get');
  if (isLiveRow(row))
    return {
      artifact: liveArtifactDto(row, access, {
        userId: viewer.userId,
        desktop: options.desktop === true,
      }),
    };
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
    revisions: revisions.map((revision) => revisionDto(revision, true)),
    republishGrants: grants.map(grantDto),
  };
}

export async function readSharedArtifactDto(
  viewer: SharedArtifactViewer,
  artifactId: string,
  options: SharedArtifactReadOptions = {},
): Promise<AnySharedArtifact> {
  return (await getSharedArtifact(viewer, artifactId, options)).artifact;
}

const NOT_LIVE: Prisma.SharedArtifactWhereInput = { kind: { not: 'LIVE' } };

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

export async function listSharedArtifacts(
  viewer: SharedArtifactViewer,
  params: SharedArtifactListParams,
  options: Pick<SharedArtifactReadOptions, 'desktop'> = {},
): Promise<AnySharedArtifactListResult> {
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
      if (cursor === null)
        await claimPendingSharedArtifactInvitesBestEffort(viewer.userId);
      scope = {
        takenDownAt: null,
        AND: [
          {
            OR: [
              { createdByUserId: null },
              { createdByUserId: { not: viewer.userId } },
            ],
          },
          {
            OR: [
              {
                ownerType: { in: ['TEAM', 'ORGANIZATION'] },
                ...reachWhere(viewer),
              },
              { peopleGrants: { some: { recipientUserId: viewer.userId } } },
            ],
          },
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
        ...(params.includeLive === true ? [] : [NOT_LIVE]),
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
      ? [
          anyArtifactDto(row, access, {
            userId: viewer.userId,
            desktop: options.desktop === true,
          }),
        ]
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

export async function resolveSharedArtifactReadViewer(
  user: CurrentAccountUser | null,
): Promise<SharedArtifactViewer | null> {
  if (user === null || user.isAnonymous || user.status !== 'ACTIVE')
    return null;
  return loadSharedArtifactViewer(user.id);
}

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

export async function readSharedArtifactForPage(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<SharedArtifact | null> {
  const artifact = await readAnySharedArtifactForPage(viewer, artifactId);
  return artifact === null || artifact.kind === 'live' ? null : artifact;
}

export async function readAnySharedArtifactForPage(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<AnySharedArtifact | null> {
  const read = await authorizeRead(viewer, artifactId);
  if (read === null) return null;
  logPlatformRead(viewer, read.row, read.access, 'page');
  if (viewer !== null)
    await acceptSharedArtifactGrant(viewer, read.row, read.access);
  return anyArtifactDto(read.row, read.access, {
    userId: viewer?.userId ?? null,
    desktop: false,
  });
}

export interface AuthorizedSharedArtifactContent {
  readonly artifactRowId: number;
  readonly artifactId: string;
  readonly publicOnly: boolean;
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

export const LIVE_ARTIFACT_HAS_NO_CONTENT = 'live';

export async function authorizeSharedArtifactContent(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<
  AuthorizedSharedArtifactContent | typeof LIVE_ARTIFACT_HAS_NO_CONTENT | null
> {
  const read = await authorizeRead(viewer, artifactId);
  if (read === null) return null;
  const { row, access } = read;
  if (isLiveRow(row)) return LIVE_ARTIFACT_HAS_NO_CONTENT;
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

export interface AuthorizedSharedArtifactPoster {
  readonly artifactId: string;
  readonly publicOnly: boolean;
  readonly poster: AuthorizedSharedArtifactContent['revision'];
}

export async function authorizeSharedArtifactPoster(
  viewer: SharedArtifactViewer | null,
  artifactId: string,
): Promise<
  AuthorizedSharedArtifactPoster | typeof LIVE_ARTIFACT_HAS_NO_CONTENT | null
> {
  const read = await authorizeRead(viewer, artifactId);
  if (read === null) return null;
  const { row, access } = read;
  if (isLiveRow(row)) return LIVE_ARTIFACT_HAS_NO_CONTENT;
  const poster = await readLatestPoster(row);
  if (poster === null) return null;
  logPlatformRead(viewer, row, access, 'poster');
  return { artifactId: row.externalId, publicOnly: access.publicOnly, poster };
}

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

export interface SharedArtifactCardSource {
  readonly artifact: AnySharedArtifact;
  readonly readPoster: () => Promise<
    AuthorizedSharedArtifactContent['revision'] | null
  >;
}

export async function readSharedArtifactCardSource(
  artifactId: string,
): Promise<SharedArtifactCardSource | null> {
  const read = await authorizeRead(null, artifactId);
  if (read === null) return null;
  return {
    artifact: anyArtifactDto(read.row, read.access, {
      userId: null,
      desktop: false,
    }),
    readPoster: () =>
      isLiveRow(read.row) ? Promise.resolve(null) : readLatestPoster(read.row),
  };
}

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
