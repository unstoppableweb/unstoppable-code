import { createHash } from 'node:crypto';
import { isCanonicalUuid } from '@/lib/oauth-server/contract';
import { prisma } from '@/lib/prisma';
import type {
  MintRemoteEntityIds,
  RemoteEntityKind,
  ResolveRemoteEntity,
} from './types';

export type RemoteTaskEntityKind = 'WORKTREE' | 'WORK_ENTRY';

export type RemoteTaskEntityIdentity = {
  kind: 'worktree' | 'work_entry';
  entityKind: RemoteTaskEntityKind;
  localWorkspaceId: string;
  localTaskId: string;
};

const MAX_PARENT_NAMESPACE_CODE_POINTS = 2048;
const MAX_LOCAL_ID_CODE_POINTS = 2048;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function withinCodePointLimit(value: string, limit: number): boolean {
  return value.length <= limit * 2 && Array.from(value).length <= limit;
}

function validParentNamespace(parentNamespace: string): boolean {
  return (
    typeof parentNamespace === 'string' &&
    withinCodePointLimit(parentNamespace, MAX_PARENT_NAMESPACE_CODE_POINTS)
  );
}

/** Task identities share the workspace namespace, independent of task kind. */
export function workspaceTaskNamespace(localWorkspaceId: string): string {
  return JSON.stringify(['workspace', localWorkspaceId]);
}

export function remoteTaskEntityKind(
  kind: RemoteTaskEntityIdentity['kind'],
): RemoteTaskEntityKind {
  return kind === 'worktree' ? 'WORKTREE' : 'WORK_ENTRY';
}

function workspaceIdFromNamespace(parentNamespace: string): string | null {
  if (!validParentNamespace(parentNamespace)) return null;
  let value: unknown;
  try {
    value = JSON.parse(parentNamespace);
  } catch {
    return null;
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    value[0] !== 'workspace' ||
    typeof value[1] !== 'string' ||
    value[1].length === 0 ||
    JSON.stringify(value) !== parentNamespace
  ) {
    return null;
  }
  return value[1];
}

function validLocalId(localId: string): boolean {
  return (
    typeof localId === 'string' &&
    localId.length > 0 &&
    withinCodePointLimit(localId, MAX_LOCAL_ID_CODE_POINTS)
  );
}

const REMOTE_ENTITY_KINDS: ReadonlySet<unknown> = new Set<RemoteEntityKind>([
  'PROJECT',
  'TASK',
  'TURN',
  'MESSAGE',
  'QUESTION',
  'WORKTREE',
  'WORK_ENTRY',
  'FILE',
  'PLAN',
  'PIPELINE',
  'PIPELINE_RUN',
  'RECEIPT',
  'PLUGIN',
  'SKILL',
  'COLLECTION',
  'MCP_SERVER',
]);

function validRemoteEntityKind(value: unknown): value is RemoteEntityKind {
  return REMOTE_ENTITY_KINDS.has(value);
}

function qualifiedLocalIdHash(
  parentNamespace: string,
  localId: string,
): string {
  const parentLength = Buffer.byteLength(parentNamespace, 'utf8');
  const localLength = Buffer.byteLength(localId, 'utf8');
  return sha256(`${parentLength}:${parentNamespace}${localLength}:${localId}`);
}

function validIdentityScope(
  userId: number,
  identityId: number,
  remoteId: string,
): boolean {
  return (
    Number.isSafeInteger(userId) &&
    userId > 0 &&
    Number.isSafeInteger(identityId) &&
    identityId > 0 &&
    isCanonicalUuid(remoteId)
  );
}

/**
 * Creates stable opaque IDs for local entities underneath one remote. Local
 * IDs and parent namespaces are private identity material: they are never
 * logged or included in errors.
 */
export const mintRemoteEntityIds: MintRemoteEntityIds = async (
  context,
  remote,
  input,
) => {
  const result = new Map<string, string>();
  if (
    !validIdentityScope(context.user.id, remote.identityId, remote.remoteId) ||
    !validRemoteEntityKind(input.entityKind) ||
    !validParentNamespace(input.parentNamespace) ||
    !Array.isArray(input.localIds)
  ) {
    return result;
  }

  // A genuine SHA-256 collision in one request is extraordinarily unlikely,
  // but fail closed rather than choosing one of the colliding local IDs.
  const localIdByHash = new Map<string, string | null>();
  for (const localId of input.localIds) {
    if (!validLocalId(localId)) continue;
    const hash = qualifiedLocalIdHash(input.parentNamespace, localId);
    const existingLocalId = localIdByHash.get(hash);
    if (existingLocalId === undefined) {
      localIdByHash.set(hash, localId);
    } else if (existingLocalId !== localId) {
      localIdByHash.set(hash, null);
    }
  }

  const uniqueLocalIds = Array.from(localIdByHash)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([hash, localId]) => ({ hash, localId }));
  if (uniqueLocalIds.length === 0) return result;

  const db = context.db ?? prisma;
  try {
    const identity = await db.agentRemoteIdentity.findFirst({
      where: {
        id: remote.identityId,
        userId: context.user.id,
        externalId: remote.remoteId,
      },
      select: { id: true },
    });
    if (identity === null) return result;

    await db.agentRemoteEntityIdentity.createMany({
      data: uniqueLocalIds.map(({ hash, localId }) => ({
        agentRemoteIdentityId: identity.id,
        entityKind: input.entityKind,
        parentNamespace: input.parentNamespace,
        localId,
        qualifiedLocalIdHash: hash,
      })),
      skipDuplicates: true,
    });

    const rows = await db.agentRemoteEntityIdentity.findMany({
      where: {
        agentRemoteIdentityId: identity.id,
        entityKind: input.entityKind,
        qualifiedLocalIdHash: { in: uniqueLocalIds.map(({ hash }) => hash) },
        agentRemoteIdentity: {
          is: { userId: context.user.id, externalId: remote.remoteId },
        },
      },
      select: {
        externalId: true,
        parentNamespace: true,
        localId: true,
        qualifiedLocalIdHash: true,
      },
    });

    for (const row of rows) {
      const expectedLocalId = localIdByHash.get(row.qualifiedLocalIdHash);
      if (
        !isCanonicalUuid(row.externalId) ||
        typeof expectedLocalId !== 'string' ||
        row.parentNamespace !== input.parentNamespace ||
        row.localId !== expectedLocalId ||
        row.qualifiedLocalIdHash !==
          qualifiedLocalIdHash(row.parentNamespace, row.localId)
      ) {
        continue;
      }
      result.set(expectedLocalId, row.externalId);
    }
    return result;
  } catch {
    throw new Error('Remote entity identity operation failed');
  }
};

/** Resolves an opaque entity ID only within its owning user and remote. */
export const resolveRemoteEntity: ResolveRemoteEntity = async (
  context,
  remote,
  input,
) => {
  if (
    !validIdentityScope(context.user.id, remote.identityId, remote.remoteId) ||
    !validRemoteEntityKind(input.entityKind) ||
    !isCanonicalUuid(input.externalId)
  ) {
    return null;
  }

  const db = context.db ?? prisma;
  try {
    const row = await db.agentRemoteEntityIdentity.findFirst({
      where: {
        agentRemoteIdentityId: remote.identityId,
        entityKind: input.entityKind,
        externalId: input.externalId,
        agentRemoteIdentity: {
          is: {
            userId: context.user.id,
            externalId: remote.remoteId,
          },
        },
      },
      select: {
        parentNamespace: true,
        localId: true,
        qualifiedLocalIdHash: true,
      },
    });
    if (
      row === null ||
      !validParentNamespace(row.parentNamespace) ||
      !validLocalId(row.localId) ||
      row.qualifiedLocalIdHash !==
        qualifiedLocalIdHash(row.parentNamespace, row.localId)
    ) {
      return null;
    }
    return { parentNamespace: row.parentNamespace, localId: row.localId };
  } catch {
    throw new Error('Remote entity identity operation failed');
  }
};

/** Resolve a task ID only from its task-level identity kind and workspace tuple. */
export async function resolveRemoteTaskEntityIdentity(
  context: Parameters<ResolveRemoteEntity>[0],
  remote: Parameters<ResolveRemoteEntity>[1],
  externalId: string,
): Promise<RemoteTaskEntityIdentity | null> {
  const [worktree, workEntry] = await Promise.all([
    resolveRemoteEntity(context, remote, {
      entityKind: 'WORKTREE',
      externalId,
    }),
    resolveRemoteEntity(context, remote, {
      entityKind: 'WORK_ENTRY',
      externalId,
    }),
  ]);
  if ((worktree === null) === (workEntry === null)) return null;
  const entityKind: RemoteTaskEntityKind =
    worktree !== null ? 'WORKTREE' : 'WORK_ENTRY';
  const resolved = worktree ?? workEntry;
  if (resolved === null) return null;
  const localWorkspaceId = workspaceIdFromNamespace(resolved.parentNamespace);
  if (localWorkspaceId === null || resolved.localId.length === 0) return null;
  return {
    kind: entityKind === 'WORKTREE' ? 'worktree' : 'work_entry',
    entityKind,
    localWorkspaceId,
    localTaskId: resolved.localId,
  };
}
