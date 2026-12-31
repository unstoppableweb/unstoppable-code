import { basename, resolve } from 'node:path';
import type {
  WorkflowAttachmentReadResult,
  WorkflowAttachmentRef,
} from '@canopy/core-runtime/node/workflow/attachment-results';
import type { WorkflowAttachmentStore } from './workflow-attachments';

export {
  workflowAttachmentNotice,
  type WorkflowAttachmentReadResult,
  type WorkflowAttachmentRef,
} from '@canopy/core-runtime/node/workflow/attachment-results';

export interface WorkflowTurnAttachments {
  readonly scopeId: string;
  bindTurn(turnId: string, refs: readonly WorkflowAttachmentRef[]): void;
  read(blobId: string): Promise<WorkflowAttachmentReadResult>;
}

const BLOB_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BLOB_EXTENSION = '.cwfblob';

export class WorkflowAttachmentNotInScopeError extends Error {
  override readonly name = 'WorkflowAttachmentNotInScopeError';
  constructor() {
    super('An attachment is not a sealed attachment of this workflow chat.');
  }
}

export function createWorkflowTurnAttachments(
  scopeId: string,
  store: WorkflowAttachmentStore,
): WorkflowTurnAttachments {
  const originTurns = new Map<string, string>();
  return {
    scopeId,
    bindTurn(turnId, refs) {
      for (const ref of refs) {
        if (!BLOB_ID.test(ref.blobId))
          throw new WorkflowAttachmentNotInScopeError();
        if (!originTurns.has(ref.blobId)) originTurns.set(ref.blobId, turnId);
      }
    },
    async read(blobId) {
      if (!BLOB_ID.test(blobId) || !originTurns.has(blobId))
        return { ok: false, reason: 'not_attached' };
      const sealed = await store.read(scopeId, `${blobId}${BLOB_EXTENSION}`);
      return sealed
        ? { ok: true, metadata: sealed.metadata, bytes: sealed.bytes }
        : { ok: false, reason: 'unavailable' };
    },
  };
}

export async function resolveWorkflowAttachmentRefs(
  scopeId: string,
  paths: readonly string[],
  store: WorkflowAttachmentStore,
): Promise<WorkflowAttachmentRef[]> {
  const refs: WorkflowAttachmentRef[] = [];
  for (const path of paths) {
    const name = basename(path);
    let expected: string;
    try {
      expected = store.blobPath(scopeId, name);
    } catch {
      throw new WorkflowAttachmentNotInScopeError();
    }
    if (resolve(expected) !== resolve(path))
      throw new WorkflowAttachmentNotInScopeError();
    const metadata = await store.readMetadata(scopeId, name);
    if (!metadata) throw new WorkflowAttachmentNotInScopeError();
    refs.push({
      blobId: name.slice(0, -BLOB_EXTENSION.length),
      filename: metadata.originalFilename,
      mimeType: metadata.mimeType,
      sizeBytes: metadata.sizeBytes,
    });
  }
  return refs;
}

export function bindInMemoryAttachments(
  binding: WorkflowTurnAttachments | undefined,
  turnId: string | undefined,
  refs: readonly WorkflowAttachmentRef[] | undefined,
): void {
  if (!refs || refs.length === 0) return;
  if (!binding || !turnId)
    throw new Error(
      'In-memory attachments need a workflow assistant session and a turn.',
    );
  binding.bindTurn(turnId, refs);
}
