import { createHash } from 'node:crypto';
import {
  CAPABILITY_BUNDLE_MEMORY_TREE_ROOT,
  formatCapabilityBundleDigest,
  serializeCanonicalCapabilityBundle,
  type CapabilityBundleFileTree,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import { getCoreFacade, type CoreFacade } from '@/lib/agentic-core/core-facade';
import type { SessionCapabilityBundle } from '@/lib/agentic-core/types';
import { loggerFor } from '@/lib/logger';
import {
  CapabilityBundleStorageError,
  hasCapabilityBundleMemory,
} from './sealed-capability-bundle';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('capability-blob-sync');
const CORE_MISSING_HASH_LIMIT = 4096;
const CAPABILITY_BLOB_DB_READ_BATCH_SIZE = 256;
export const CAPABILITY_BLOB_SYNC_CONCURRENCY = 4;
/** User-facing capability attachment must not wait through every blob timeout. */
export const CAPABILITY_BLOB_SYNC_DEADLINE_MS = 30_000;

const DEADLINE_EXPIRED = Symbol('capability blob sync deadline expired');

type BlobSyncFacade = Pick<
  CoreFacade,
  'findMissingCapabilityBlobs' | 'uploadCapabilityBlob'
>;

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < values.length; offset += size) {
    result.push(values.slice(offset, offset + size));
  }
  return result;
}

/** The digest Core checks a bundle's canonical form against. */
export function digestCapabilityBundle(bundle: CapabilityBundleV1): string {
  return formatCapabilityBundleDigest(
    createHash('sha256')
      .update(serializeCanonicalCapabilityBundle(bundle), 'utf8')
      .digest('base64url'),
  );
}

async function settleBeforeDeadline<T>(
  operation: () => Promise<T>,
  deadline: number,
): Promise<T | typeof DEADLINE_EXPIRED> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return DEADLINE_EXPIRED;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<typeof DEADLINE_EXPIRED>((resolve) => {
        timeout = setTimeout(() => resolve(DEADLINE_EXPIRED), remaining);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function stripAffectedTrees(
  capabilityBundle: SessionCapabilityBundle,
  affectedHashes: ReadonlySet<string>,
  reason: string,
): SessionCapabilityBundle {
  // Never change canonical delivery bytes under a memory replay identity.
  if (hasCapabilityBundleMemory(capabilityBundle.payload))
    throw new CapabilityBundleStorageError();
  const fileTrees = capabilityBundle.payload.fileTrees ?? [];
  const retained: CapabilityBundleFileTree[] = [];
  const warnings = [...capabilityBundle.payload.warnings];
  const strippedRoots: string[] = [];
  for (const tree of fileTrees) {
    if (tree.entries.some((entry) => affectedHashes.has(entry.sha256))) {
      strippedRoots.push(tree.root);
      warnings.push(`file tree "${tree.root}" ${reason}; skipped`);
    } else {
      retained.push(tree);
    }
  }
  if (strippedRoots.length === 0) return capabilityBundle;
  const { provenance } = capabilityBundle.payload;
  const payload: CapabilityBundleV1 = {
    ...capabilityBundle.payload,
    ...(retained.length === 0
      ? { fileTrees: undefined }
      : { fileTrees: retained }),
    // Memory and its file tree go together, or the bundle is invalid.
    ...(strippedRoots.includes(CAPABILITY_BUNDLE_MEMORY_TREE_ROOT)
      ? { memory: undefined }
      : {}),
    // Warnings without records would read as a bundle from before records,
    // which the pre-turn reconcile rebuilds every turn while this keeps
    // failing (REG-3042). Recovery is the delivery retry's, so the stripped
    // trees get no records of their own.
    provenance: { ...provenance, unavailable: provenance.unavailable ?? [] },
    warnings,
  };
  logger.warn('capability file trees stripped after blob sync failure', {
    roots: strippedRoots,
    reason,
  });
  return { digest: digestCapabilityBundle(payload), payload };
}

function allTreeHashes(bundle: CapabilityBundleV1): string[] {
  return [
    ...new Set(
      (bundle.fileTrees ?? []).flatMap((tree) =>
        tree.entries.map((entry) => entry.sha256),
      ),
    ),
  ];
}

/**
 * Ensures Core owns every blob referenced by a bundle before attachment.
 * Missing/upload failures degrade only the trees that depend on failed hashes;
 * the returned payload is re-digested so Core's bundle-integrity check remains
 * valid. Inline skills/MCP/instructions are never affected.
 */
export async function syncCapabilityBundleBlobs(
  accountId: string,
  capabilityBundle: SessionCapabilityBundle,
  facade: BlobSyncFacade = getCoreFacade(),
): Promise<SessionCapabilityBundle> {
  const hashes = allTreeHashes(capabilityBundle.payload);
  if (hashes.length === 0) return capabilityBundle;
  const deadline = Date.now() + CAPABILITY_BLOB_SYNC_DEADLINE_MS;

  const missing = new Set<string>();
  try {
    for (const batch of chunks(hashes, CORE_MISSING_HASH_LIMIT)) {
      const requested = new Set(batch);
      const response = await settleBeforeDeadline(
        () => facade.findMissingCapabilityBlobs(accountId, batch),
        deadline,
      );
      if (response === DEADLINE_EXPIRED) {
        throw new Error('capability blob sync deadline expired');
      }
      for (const sha256 of response) {
        if (!requested.has(sha256)) {
          throw new Error(
            'agentic-core returned a missing capability blob hash that was not requested',
          );
        }
        missing.add(sha256);
      }
    }
  } catch (error) {
    logger.warn('capability blob missing-hash diff failed', {
      accountId,
      error: hasCapabilityBundleMemory(capabilityBundle.payload)
        ? 'Private bundle blob synchronization failed'
        : error instanceof Error
          ? error.message
          : String(error),
    });
    return stripAffectedTrees(
      capabilityBundle,
      new Set(hashes),
      'blob sync failed',
    );
  }
  if (missing.size === 0) return capabilityBundle;
  const memoryHashes = new Set(
    capabilityBundle.payload.memory?.files.map((file) => file.sha256),
  );
  if ([...missing].some((hash) => memoryHashes.has(hash)))
    throw new CapabilityBundleStorageError();

  const failed = new Set<string>();
  const completed = new Set<string>();
  // Pull one bounded body batch at a time. Workers request the next batch
  // while their siblings finish uploads, avoiding both all-body buffering and
  // the old four-upload barrier (one slow upload no longer idles three slots).
  const batches = chunks([...missing], CAPABILITY_BLOB_DB_READ_BATCH_SIZE);
  const pending: Array<{
    sha256: string;
    content: Uint8Array<ArrayBuffer>;
  }> = [];
  let batchIndex = 0;
  let loading: Promise<void> | undefined;
  let readFailed = false;
  async function loadBatch(): Promise<void> {
    const batch = batches[batchIndex++];
    if (batch === undefined) return;
    try {
      const rows = await settleBeforeDeadline(
        () =>
          prisma.capabilityBlob.findMany({
            where: { sha256: { in: batch } },
            select: { sha256: true, content: true, size: true },
          }),
        deadline,
      );
      if (rows === DEADLINE_EXPIRED)
        throw new Error('capability blob sync deadline expired');
      const rowsByHash = new Map(rows.map((row) => [row.sha256, row]));
      for (const sha256 of batch) {
        const row = rowsByHash.get(sha256);
        if (row === undefined) {
          failed.add(sha256);
          continue;
        }
        const content = new Uint8Array(Buffer.from(row.content));
        if (
          content.byteLength !== row.size ||
          createHash('sha256').update(content).digest('hex') !== sha256
        ) {
          failed.add(sha256);
          continue;
        }
        pending.push({ sha256, content });
      }
    } catch (error) {
      readFailed = true;
      logger.warn('capability blob store read failed', {
        accountId,
        error: hasCapabilityBundleMemory(capabilityBundle.payload)
          ? 'Private bundle blob synchronization failed'
          : error instanceof Error
            ? error.message
            : String(error),
      });
    }
  }
  async function nextUpload() {
    while (!readFailed) {
      if (Date.now() >= deadline) {
        for (const sha256 of missing) {
          if (!completed.has(sha256)) failed.add(sha256);
        }
        return undefined;
      }
      const upload = pending.shift();
      if (upload !== undefined) return upload;
      if (loading === undefined && batchIndex >= batches.length)
        return undefined;
      loading ??= loadBatch().finally(() => {
        loading = undefined;
      });
      await loading;
    }
    return undefined;
  }
  await Promise.all(
    Array.from({ length: CAPABILITY_BLOB_SYNC_CONCURRENCY }, async () => {
      for (
        let upload = await nextUpload();
        upload !== undefined;
        upload = await nextUpload()
      ) {
        try {
          const result = await settleBeforeDeadline(
            () =>
              facade.uploadCapabilityBlob(
                accountId,
                upload.sha256,
                upload.content,
              ),
            deadline,
          );
          if (result === DEADLINE_EXPIRED) failed.add(upload.sha256);
          else completed.add(upload.sha256);
        } catch {
          failed.add(upload.sha256);
        }
      }
    }),
  );
  if (readFailed)
    return stripAffectedTrees(capabilityBundle, missing, 'blob sync failed');
  if (failed.size === 0) return capabilityBundle;
  return stripAffectedTrees(
    capabilityBundle,
    failed,
    'has unavailable capability blobs',
  );
}
