// In-memory delivery of workflow assistant attachments (workflow assistant
// history plan, phase 01e4). A workflow scope's attachments are sealed
// records; a turn names them by blob id, and the provider reads each one
// through the turn-bound ReadWorkflowAttachment tool. Their bytes are opened
// in memory for the tool result only and never written to disk.

import { basename, resolve } from 'node:path';
import type {
  WorkflowAttachmentMetadata,
  WorkflowAttachmentStore,
} from './workflow-attachments';

/** One sealed attachment a turn delivers, named by its blob id. */
export interface WorkflowAttachmentRef {
  readonly blobId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export type WorkflowAttachmentReadResult =
  | {
      readonly ok: true;
      readonly metadata: WorkflowAttachmentMetadata;
      readonly bytes: Buffer;
    }
  | { readonly ok: false; readonly reason: 'not_attached' | 'unavailable' };

/**
 * The attachments the turns of one workflow assistant chat delivered. Only a
 * blob a turn of this chat attached, in this chat's scope, is readable.
 */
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
  // Blob id to the turn that attached it.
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

/**
 * The refs of a turn's attachment paths. Each must be a sealed record of
 * this scope's store, as the attachment import returned it; anything else
 * refuses the turn rather than sending a path the provider can't open.
 */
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

/** The prompt lines that name a turn's attachments for the provider. */
export function workflowAttachmentNotice(
  refs: readonly WorkflowAttachmentRef[],
  toolName: string,
): string {
  return [
    `Attached files. Read each one with ${toolName} and its blobId:`,
    ...refs.map(
      (ref) =>
        `- ${ref.filename} (${ref.mimeType}, ${ref.sizeBytes} bytes): blobId ${ref.blobId}`,
    ),
  ].join('\n');
}

/**
 * The in-memory attachments a send delivers are bound to the session's own
 * runtime under the sending turn, so its tool reads only those. Both
 * supported harnesses call this from `sendMessage`. A send that carries
 * attachments to a runtime with no workflow binding, or without a turn id,
 * is refused: the provider would be told about files it can never read.
 */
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
