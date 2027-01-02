import type { WorkflowAttachmentMetadata } from './attachment-blobs';

export interface WorkflowAttachmentToolResult {
  text: string;
  isError?: boolean;
  imageDataUrl?: string;
}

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

export const WORKFLOW_ATTACHMENT_TEXT_LIMIT = 200_000;
export const WORKFLOW_ATTACHMENT_IMAGE_LIMIT_BYTES = 5 * 1024 * 1024;

const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

function isTextType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType.endsWith('+json') ||
    mimeType.endsWith('+xml')
  );
}

export function workflowAttachmentToolResult(
  result: WorkflowAttachmentReadResult,
): WorkflowAttachmentToolResult {
  if (!result.ok)
    return {
      text:
        result.reason === 'not_attached'
          ? 'No file with that blobId was attached in this chat.'
          : 'The attached file could not be opened.',
      isError: true,
    };
  const { metadata, bytes } = result;
  const header = `${metadata.originalFilename} (${metadata.mimeType}, ${metadata.sizeBytes} bytes)`;
  if (IMAGE_TYPES.has(metadata.mimeType)) {
    if (bytes.byteLength > WORKFLOW_ATTACHMENT_IMAGE_LIMIT_BYTES)
      return {
        text: `${header} is too large to show as an image.`,
        isError: true,
      };
    return {
      text: header,
      imageDataUrl: `data:${metadata.mimeType};base64,${bytes.toString('base64')}`,
    };
  }
  if (isTextType(metadata.mimeType)) {
    const text = bytes.toString('utf8');
    return {
      text:
        text.length > WORKFLOW_ATTACHMENT_TEXT_LIMIT
          ? `${header}, first ${WORKFLOW_ATTACHMENT_TEXT_LIMIT} characters:\n${text.slice(0, WORKFLOW_ATTACHMENT_TEXT_LIMIT)}`
          : `${header}:\n${text}`,
    };
  }
  return {
    text: `${header} can't be shown as text or an image.`,
  };
}
