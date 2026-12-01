import { prisma } from '@/lib/prisma';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import { Prisma } from '../../../generated/client';

export interface CloudChatTurnAuthor {
  userId: string;
  name: string;
  image: string | null;
}

export type CloudChatTurnAuthors = Record<string, CloudChatTurnAuthor>;

async function lockAuthorizedContainer(
  tx: Prisma.TransactionClient,
  containerId: number,
  organizationId: number,
): Promise<boolean> {
  const authorizedContainer = await tx.$queryRaw<Array<{ id: number }>>(
    Prisma.sql`
      SELECT id
      FROM shared_containers
      WHERE id = ${containerId}
        AND organization_id = ${organizationId}
        AND container_type = 'CLOUD_CHAT'::"SharedContainerType"
      FOR UPDATE
    `,
  );
  return authorizedContainer.length === 1;
}

export async function recordCloudChatTurnAttribution(
  containerId: number,
  organizationId: number,
  clientRequestId: string,
  actorUserId: number,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    if (!(await lockAuthorizedContainer(tx, containerId, organizationId))) {
      return false;
    }
    const created = await tx.sharedContainerTurnAttribution.createMany({
      data: { containerId, clientRequestId, actorUserId },
      skipDuplicates: true,
    });
    return created.count === 1;
  });
}

export async function findCloudChatTurnAttributionActor(
  containerId: number,
  organizationId: number,
  clientRequestId: string,
): Promise<number | null> {
  const row = await prisma.sharedContainerTurnAttribution.findFirst({
    where: {
      containerId,
      clientRequestId,
      container: {
        organizationId,
        containerType: 'CLOUD_CHAT',
      },
    },
    select: { actorUserId: true },
  });
  return row?.actorUserId ?? null;
}

export async function getCloudChatTurnAuthors(
  chatExternalId: string,
  clientRequestIds?: readonly string[],
): Promise<CloudChatTurnAuthors> {
  const validClientRequestIds = clientRequestIds?.filter(isUuid);
  if (clientRequestIds !== undefined && validClientRequestIds?.length === 0) {
    return {};
  }
  const canonicalClientRequestIds = validClientRequestIds
    ? [...new Set(validClientRequestIds.map(canonicalizeUuid))]
    : undefined;
  const rows = await prisma.sharedContainerTurnAttribution.findMany({
    where: {
      container: {
        containerType: 'CLOUD_CHAT',
        cloudChat: { externalId: chatExternalId },
      },
      ...(clientRequestIds === undefined
        ? {}
        : { clientRequestId: { in: canonicalClientRequestIds } }),
    },
    include: {
      actorUser: { select: { externalId: true, name: true, image: true } },
    },
  });
  const authorsByCanonicalId = new Map(
    rows.map((row) => [
      canonicalizeUuid(row.clientRequestId),
      {
        userId: row.actorUser.externalId,
        name: row.actorUser.name,
        image: row.actorUser.image,
      },
    ]),
  );
  if (validClientRequestIds === undefined) {
    return Object.fromEntries(authorsByCanonicalId);
  }
  // Recipient intake rejects a canonical UUID already attributed to another
  // actor. This casing-preserving projection remains necessary for owner IDs,
  // which Core receives verbatim for retry deduplication.
  return Object.fromEntries(
    validClientRequestIds.flatMap((requestedId) => {
      const author = authorsByCanonicalId.get(canonicalizeUuid(requestedId));
      return author ? [[requestedId, author] as const] : [];
    }),
  );
}
