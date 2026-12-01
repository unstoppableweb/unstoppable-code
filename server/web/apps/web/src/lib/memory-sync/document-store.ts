import {
  isMemoryDocumentPath,
  memoryDocumentIdentity,
  type MemoryDocument,
} from '@canopy/protocol/memory-sync';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { openMemoryDocument, sha256Hex } from './crypto';
import {
  memorySyncFailure,
  type MemoryScopeAddress,
  type MemorySyncFailure,
} from './results';
import { isMemoryUuid } from './scope-store';

/*
 * Document reads (CAN-5183, contract sections 6.1 and 14.1). A document is
 * the version current at a revision: added at or before it and not yet
 * removed at it.
 */

export const MEMORY_DOCUMENT_VERSION_SELECT = {
  id: true,
  path: true,
  pathIdentity: true,
  contentEncrypted: true,
  keyVersion: true,
  contentDigest: true,
  contentBytes: true,
  revisionAdded: true,
} satisfies Prisma.MemoryDocumentVersionSelect;

export type MemoryDocumentVersionRow = Prisma.MemoryDocumentVersionGetPayload<{
  select: typeof MEMORY_DOCUMENT_VERSION_SELECT;
}>;

/** Versions that make up the scope's documents at `revision`. */
export function memoryDocumentsAtRevision(
  scopeId: number,
  revision: number,
): Prisma.MemoryDocumentVersionWhereInput {
  return {
    memoryScopeId: scopeId,
    revisionAdded: { lte: revision },
    OR: [{ revisionRemoved: null }, { revisionRemoved: { gt: revision } }],
  };
}

export function memoryDocument(
  scopeExternalId: string,
  version: MemoryDocumentVersionRow,
  env?: EncryptionEnv,
): MemoryDocument {
  const content = openMemoryDocument(
    {
      scopeId: scopeExternalId,
      pathIdentity: version.pathIdentity,
      revisionAdded: version.revisionAdded,
      contentEncrypted: version.contentEncrypted,
      keyVersion: version.keyVersion,
    },
    env,
  );
  return {
    path: version.path,
    content,
    contentHash: sha256Hex(content),
    changedInRevision: version.revisionAdded,
  };
}

export type ReadMemoryDocumentResult =
  | {
      readonly ok: true;
      /** Null when the document does not exist at that revision. */
      readonly document: MemoryDocument | null;
      readonly revision: number;
    }
  | MemorySyncFailure;

/**
 * Reads one document at the scope's head, or at an earlier revision while
 * its history is retained.
 */
export async function readMemoryDocument(input: {
  readonly scope: MemoryScopeAddress;
  readonly path: string;
  readonly revision?: number;
  readonly env?: EncryptionEnv;
}): Promise<ReadMemoryDocumentResult> {
  if (!isMemoryDocumentPath(input.path)) {
    return memorySyncFailure('memory_invalid_request');
  }
  if (!isMemoryUuid(input.scope.scopeId)) {
    return memorySyncFailure('memory_scope_not_found');
  }
  return prisma.$transaction(
    async (tx) => {
      const scope = await tx.memoryScope.findFirst({
        where: { externalId: input.scope.scopeId, userId: input.scope.userId },
        select: { id: true, externalId: true, revision: true },
      });
      if (scope === null) return memorySyncFailure('memory_scope_not_found');
      const revision = input.revision ?? scope.revision;
      if (revision > scope.revision || revision < 0) {
        return memorySyncFailure('memory_invalid_request');
      }
      if (revision > 0 && revision < scope.revision) {
        const kept = await tx.memoryRevision.findUnique({
          where: {
            memoryScopeId_revision: { memoryScopeId: scope.id, revision },
          },
          select: { id: true },
        });
        if (kept === null) {
          return memorySyncFailure('memory_history_unavailable');
        }
      }
      const version = await tx.memoryDocumentVersion.findFirst({
        where: {
          ...memoryDocumentsAtRevision(scope.id, revision),
          pathIdentity: memoryDocumentIdentity(input.path),
        },
        select: MEMORY_DOCUMENT_VERSION_SELECT,
      });
      return {
        ok: true,
        document:
          version === null
            ? null
            : memoryDocument(scope.externalId, version, input.env),
        revision,
      };
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
