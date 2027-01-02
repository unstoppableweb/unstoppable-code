import { isRecord } from '../type-guards';
import {
  WorkflowSealedStorageError,
  type WorkflowRecordAad,
} from './sealed-records';

export const WORKFLOW_CHAT_REGISTRY_FILE = 'workflow-chat-registry-v1.cwfenc';
export const WORKFLOW_CHAT_REGISTRY_AAD: WorkflowRecordAad = Object.freeze({
  purpose: 'workflow-chat-registry',
});

export const WORKFLOW_ATTACHMENTS_ROOT_NAME =
  'workflow-assistant-attachments-v1';
export const WORKFLOW_ATTACHMENT_MAX_BYTES = 32 * 1024 * 1024;
export const WORKFLOW_ATTACHMENT_EXTENSION = '.cwfblob';
export const WORKFLOW_ATTACHMENT_NAME =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.cwfblob$/;
export const WORKFLOW_ATTACHMENT_PREFIX_BYTES = 4;
export const WORKFLOW_ATTACHMENT_METADATA_MAX_BYTES = 64 * 1024;
const ENVELOPE_OVERHEAD_MAX_BYTES = 1024;

export const workflowAttachmentBlobMaxBytes = (contentBytes: number): number =>
  WORKFLOW_ATTACHMENT_PREFIX_BYTES +
  WORKFLOW_ATTACHMENT_METADATA_MAX_BYTES +
  contentBytes +
  ENVELOPE_OVERHEAD_MAX_BYTES;

export interface WorkflowAttachmentMetadata {
  readonly originalFilename: string;
  readonly mimeType: string;
  readonly createdAt: string;
  readonly sizeBytes: number;
}

export interface WorkflowAttachmentSealOpener {
  open(
    purpose: 'attachment',
    aad: WorkflowRecordAad,
    envelope: Uint8Array,
  ): Buffer | Promise<Buffer>;
}

export interface WorkflowAttachmentBlobKey {
  readonly scopeId: string;
  readonly owner: string;
  readonly name: string;
}

export function workflowAttachmentAad(
  scopeId: string,
  owner: string,
  blobId: string,
  part: 'metadata' | 'content',
): WorkflowRecordAad {
  return {
    version: 1,
    purpose: 'workflow-attachment',
    scopeId,
    owner,
    blobId,
    part,
  };
}

export function parseWorkflowAttachmentMetadata(
  text: string,
): WorkflowAttachmentMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.originalFilename !== 'string' ||
    typeof parsed.mimeType !== 'string' ||
    typeof parsed.createdAt !== 'string' ||
    typeof parsed.sizeBytes !== 'number' ||
    !Number.isSafeInteger(parsed.sizeBytes) ||
    parsed.sizeBytes < 0
  )
    return null;
  return {
    originalFilename: parsed.originalFilename,
    mimeType: parsed.mimeType,
    createdAt: parsed.createdAt,
    sizeBytes: parsed.sizeBytes,
  };
}

export function isUnreadableWorkflowRecord(error: unknown): boolean {
  return (
    error instanceof WorkflowSealedStorageError &&
    (error.code === 'authentication_failed' ||
      error.code === 'envelope_invalid')
  );
}

export async function openWorkflowAttachmentBlob(
  opener: WorkflowAttachmentSealOpener,
  { scopeId, owner, name }: WorkflowAttachmentBlobKey,
  file: Buffer,
): Promise<{ metadata: WorkflowAttachmentMetadata; bytes: Buffer } | null> {
  if (
    !WORKFLOW_ATTACHMENT_NAME.test(name) ||
    file.byteLength < WORKFLOW_ATTACHMENT_PREFIX_BYTES
  )
    return null;
  const blobId = name.slice(0, -WORKFLOW_ATTACHMENT_EXTENSION.length);
  const length = file.readUInt32BE();
  const contentOffset = WORKFLOW_ATTACHMENT_PREFIX_BYTES + length;
  if (
    length === 0 ||
    length > WORKFLOW_ATTACHMENT_METADATA_MAX_BYTES ||
    contentOffset >= file.byteLength
  )
    return null;
  try {
    const opened = await opener.open(
      'attachment',
      workflowAttachmentAad(scopeId, owner, blobId, 'metadata'),
      file.subarray(WORKFLOW_ATTACHMENT_PREFIX_BYTES, contentOffset),
    );
    const metadata = parseWorkflowAttachmentMetadata(opened.toString('utf8'));
    if (!metadata) return null;
    const bytes = await opener.open(
      'attachment',
      workflowAttachmentAad(scopeId, owner, blobId, 'content'),
      file.subarray(contentOffset),
    );
    return bytes.byteLength === metadata.sizeBytes ? { metadata, bytes } : null;
  } catch (error) {
    if (isUnreadableWorkflowRecord(error)) return null;
    throw error;
  }
}
