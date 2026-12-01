import {
  createMemorySecretScanBudget,
  scanMemoryContentForSecrets,
} from '@canopy/memory-consolidation/redaction';
import {
  parseMemoryChangeCursor,
  type MemoryCommitRequest,
  type MemoryCommitResponse,
  type MemoryDocumentChange,
  type MemoryHolder,
} from '@canopy/protocol/memory-sync';
import type { EncryptionEnv } from '@/lib/crypto/envelope-encryption';
import { loggerFor } from '@/lib/logger';
import type { MemoryCloudChargeInput } from './cloud-charge-store';
import { commitMemoryRevision, restoreMemoryRevision } from './commit-store';
import {
  MemorySyncHttpError,
  memorySyncError,
  memorySyncResult,
} from './errors';
import { publishMemoryScopeSignal } from './realtime';
import {
  withMissingScopeDetail,
  type MemoryScopeContext,
} from './scope-service';

/*
 * Commits and restores (CAN-5184, contract sections 12, 13 and 14.1). The
 * service adds the check the data layer leaves to it: every put passes the
 * secret scan (content the shared redaction would change is refused with a
 * 422, never rewritten; content the bounded scan cannot finish within the
 * request's budget is refused as invalid, never stored unscanned). The data
 * layer then answers a replayed commit ID with its stored result, or fences
 * the lease, compares the base revision, checks the consumed notes, the topic
 * limit and the stored-byte quota, and writes the revision.
 */

const logger = loggerFor('memory-sync-commit');

function assertNoSecrets(changes: readonly MemoryDocumentChange[]): void {
  const budget = createMemorySecretScanBudget();
  for (const change of changes) {
    if (change.op !== 'put') continue;
    const scan = scanMemoryContentForSecrets(change.content, budget);
    if (scan === 'secret') {
      throw memorySyncError('memory_secret_detected', {
        message: 'A document looks like it contains a secret.',
      });
    }
    if (scan === 'incomplete') {
      throw memorySyncError('memory_invalid_request', {
        message: 'A document could not be checked for secrets.',
      });
    }
  }
}

async function nudge(
  userId: number,
  scopeId: string,
  response: MemoryCommitResponse,
): Promise<void> {
  const cursor = parseMemoryChangeCursor(response.cursor);
  if (cursor === null) return;
  await publishMemoryScopeSignal({
    userId,
    scopeId,
    seq: cursor.seq,
    reason: 'changed',
  });
}

function logCommit(kind: string, result: string, code?: string): void {
  logger.info('memory_sync.commit', {
    kind,
    result,
    ...(code ? { code } : {}),
  });
}

async function logged<T>(kind: string, work: () => Promise<T>): Promise<T> {
  try {
    const value = await work();
    logCommit(kind, 'accepted');
    return value;
  } catch (error) {
    if (error instanceof MemorySyncHttpError) {
      logCommit(kind, 'refused', error.code);
    }
    throw error;
  }
}

export async function commitMemoryScope(input: {
  readonly userId: number;
  readonly scope: MemoryScopeContext;
  readonly request: MemoryCommitRequest;
  readonly holder: MemoryHolder;
  /** A Cloud run's input notes, consumed or not; see `commitMemoryRevision`. */
  readonly inputNoteIds?: readonly string[];
  /** Topics the commit prunes as unused; see `commitMemoryRevision`. */
  readonly prunedTopicPaths?: readonly string[];
  /** A Cloud run's model cost; see `commitMemoryRevision`. */
  readonly cloudCharge?: MemoryCloudChargeInput;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
}): Promise<MemoryCommitResponse> {
  return logged(input.request.kind, async () => {
    assertNoSecrets(input.request.changes);
    const now = input.now ?? new Date();
    const scopeId = input.scope.externalId;
    const committed = memorySyncResult(
      await withMissingScopeDetail(
        input.userId,
        scopeId,
        await commitMemoryRevision({
          scope: { userId: input.userId, scopeId },
          request: input.request,
          holder: input.holder,
          inputNoteIds: input.inputNoteIds,
          prunedTopicPaths: input.prunedTopicPaths,
          cloudCharge: input.cloudCharge,
          now,
          env: input.env,
        }),
      ),
      now,
    );
    const response = { revision: committed.revision, cursor: committed.cursor };
    if (!committed.replayed) await nudge(input.userId, scopeId, response);
    return response;
  });
}

export async function restoreMemoryScope(input: {
  readonly userId: number;
  readonly scope: MemoryScopeContext;
  readonly commitId: string;
  readonly targetRevision: number;
  readonly baseRevision: number;
  readonly holder: MemoryHolder;
  readonly now?: Date;
  readonly env?: EncryptionEnv;
}): Promise<MemoryCommitResponse> {
  return logged('restore', async () => {
    const scopeId = input.scope.externalId;
    const restored = memorySyncResult(
      await withMissingScopeDetail(
        input.userId,
        scopeId,
        await restoreMemoryRevision({
          scope: { userId: input.userId, scopeId },
          commitId: input.commitId,
          targetRevision: input.targetRevision,
          baseRevision: input.baseRevision,
          holder: input.holder,
          now: input.now,
          env: input.env,
        }),
      ),
    );
    const response = { revision: restored.revision, cursor: restored.cursor };
    if (!restored.replayed) await nudge(input.userId, scopeId, response);
    return response;
  });
}
