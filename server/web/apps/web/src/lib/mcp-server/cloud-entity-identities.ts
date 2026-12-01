import { createHash } from 'node:crypto';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { prisma } from '@/lib/prisma';
import { isSandboxRelativePath } from './tools/cloud/common';
import type { ServerAuthorizedToolContext } from './types';

type CloudEntityKind =
  | 'FILE'
  | 'REPOSITORY'
  | 'WORK_ENTRY'
  | 'PLUGIN'
  | 'SKILL'
  | 'COLLECTION'
  | 'MCP_SERVER';

const MAX_PARENT_NAMESPACE_CODE_POINTS = 64;
const MAX_LOCAL_ID_CODE_POINTS = 2048;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function withinCodePointLimit(value: string, limit: number): boolean {
  if (value.length > limit * 2) return false;
  return Array.from(value).length <= limit;
}

function validParentNamespace(parentNamespace: string): boolean {
  return (
    parentNamespace.length > 0 &&
    withinCodePointLimit(parentNamespace, MAX_PARENT_NAMESPACE_CODE_POINTS)
  );
}

function validLocalId(entityKind: CloudEntityKind, localId: string): boolean {
  if (
    localId.length === 0 ||
    !withinCodePointLimit(localId, MAX_LOCAL_ID_CODE_POINTS)
  ) {
    return false;
  }
  if (entityKind === 'WORK_ENTRY') return isCanonicalUuid(localId);
  return entityKind !== 'FILE' || isSandboxRelativePath(localId);
}

function qualifiedLocalIdHash(
  parentNamespace: string,
  localId: string,
): string {
  const parentLength = Buffer.byteLength(parentNamespace, 'utf8');
  const localLength = Buffer.byteLength(localId, 'utf8');
  return sha256(`${parentLength}:${parentNamespace}${localLength}:${localId}`);
}

export async function mintCloudEntityIds(
  context: ServerAuthorizedToolContext,
  input: {
    entityKind: CloudEntityKind;
    parentNamespace: string;
    localIds: readonly string[];
  },
): Promise<ReadonlyMap<string, string>> {
  const result = new Map<string, string>();
  if (!validParentNamespace(input.parentNamespace)) return result;

  const localIdHashes = new Map<string, string>();
  for (const localId of input.localIds) {
    if (!validLocalId(input.entityKind, localId)) continue;
    localIdHashes.set(
      qualifiedLocalIdHash(input.parentNamespace, localId),
      localId,
    );
  }
  if (localIdHashes.size === 0) return result;

  const db = context.db ?? prisma;
  const qualifiedLocalIdHashes = Array.from(localIdHashes.keys());
  await db.agentCloudEntityIdentity.createMany({
    data: Array.from(localIdHashes, ([qualifiedLocalIdHash, localId]) => ({
      userId: context.user.id,
      entityKind: input.entityKind,
      parentNamespace: input.parentNamespace,
      localId,
      qualifiedLocalIdHash,
    })),
    skipDuplicates: true,
  });

  const rows = await db.agentCloudEntityIdentity.findMany({
    where: {
      userId: context.user.id,
      entityKind: input.entityKind,
      qualifiedLocalIdHash: { in: qualifiedLocalIdHashes },
    },
    select: {
      externalId: true,
      parentNamespace: true,
      localId: true,
      qualifiedLocalIdHash: true,
    },
  });
  for (const row of rows) {
    const expectedLocalId = localIdHashes.get(row.qualifiedLocalIdHash);
    if (
      expectedLocalId === undefined ||
      row.parentNamespace !== input.parentNamespace ||
      row.localId !== expectedLocalId
    ) {
      continue;
    }
    result.set(expectedLocalId, row.externalId);
  }
  return result;
}

export async function resolveCloudEntity(
  context: ServerAuthorizedToolContext,
  input: {
    entityKind: CloudEntityKind;
    parentNamespace: string;
    externalId: string;
  },
): Promise<{ localId: string } | null> {
  if (
    !isCanonicalUuid(input.externalId) ||
    !validParentNamespace(input.parentNamespace)
  ) {
    return null;
  }

  const db = context.db ?? prisma;
  const row = await db.agentCloudEntityIdentity.findFirst({
    where: {
      userId: context.user.id,
      entityKind: input.entityKind,
      parentNamespace: input.parentNamespace,
      externalId: input.externalId,
    },
    select: { localId: true },
  });
  if (row === null || !validLocalId(input.entityKind, row.localId)) return null;
  return { localId: row.localId };
}
