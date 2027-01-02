declare const __MEMORY_SYNC_MERGE_WORKER__: string;
import { Worker } from 'node:worker_threads';
import {
  mergeMemoryDocument,
  planMemoryDocumentMerge,
  type MemoryDocumentMerge,
} from '@canopy/memory-consolidation/document-merge';
import { MemoryConflictReasonSchema } from '@canopy/protocol/memory-sync';

export const MEMORY_MERGE_INLINE_WORK = 1_000_000;

export const MEMORY_MERGE_WORKER_TIMEOUT_MS = 5_000;

const TOO_COSTLY: MemoryDocumentMerge = {
  kind: 'conflict',
  reason: 'too_costly',
};

function mergeFromWorker(message: unknown): MemoryDocumentMerge {
  if (typeof message !== 'object' || message === null) return TOO_COSTLY;
  if (!('merge' in message)) return TOO_COSTLY;
  const { merge } = message;
  if (typeof merge !== 'object' || merge === null || !('kind' in merge)) {
    return TOO_COSTLY;
  }
  const { kind } = merge;
  if (kind === 'theirs' || kind === 'ours' || kind === 'same') return { kind };
  if (
    kind === 'merged' &&
    'content' in merge &&
    typeof merge.content === 'string'
  ) {
    return { kind, content: merge.content };
  }
  if (kind === 'conflict' && 'reason' in merge) {
    const reason = MemoryConflictReasonSchema.safeParse(merge.reason);
    if (reason.success) return { kind, reason: reason.data };
  }
  return TOO_COSTLY;
}

function mergeInWorker(
  base: string | null,
  ours: string,
  theirs: string,
): Promise<MemoryDocumentMerge> {
  return new Promise((resolve) => {
    let worker: Worker | undefined;
    let settled = false;
    const finish = (merge: MemoryDocumentMerge): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (worker === undefined) {
        resolve(merge);
        return;
      }
      void worker.terminate().then(
        () => resolve(merge),
        () => resolve(merge),
      );
    };
    const timer = setTimeout(
      () => finish(TOO_COSTLY),
      MEMORY_MERGE_WORKER_TIMEOUT_MS,
    );
    try {
      worker = new Worker(__MEMORY_SYNC_MERGE_WORKER__, {
        eval: true,
        workerData: { base, ours, theirs },
        resourceLimits: { maxOldGenerationSizeMb: 256 },
      });
      worker.once('error', () => finish(TOO_COSTLY));
      worker.once('exit', () => finish(TOO_COSTLY));
      worker.once('message', (message: unknown) =>
        finish(mergeFromWorker(message)),
      );
    } catch {
      finish(TOO_COSTLY);
    }
  });
}

export function mergeMemoryDocumentOffMain(
  base: string | null,
  ours: string | null,
  theirs: string | null,
): Promise<MemoryDocumentMerge> {
  const plan = planMemoryDocumentMerge(base, ours, theirs);
  if (plan.kind === 'decided') return Promise.resolve(plan.merge);
  if (ours === null || theirs === null) {
    return Promise.resolve({ kind: 'conflict', reason: 'overlap' });
  }
  if (plan.work <= MEMORY_MERGE_INLINE_WORK) {
    return Promise.resolve(mergeMemoryDocument(base, ours, theirs));
  }
  return mergeInWorker(base, ours, theirs);
}
