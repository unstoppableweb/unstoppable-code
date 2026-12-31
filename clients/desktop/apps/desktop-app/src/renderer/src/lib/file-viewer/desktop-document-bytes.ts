import { DOCUMENT_PREVIEW_MAX_BYTES } from '@canopy/protocol/document-preview';
import type { FileDocumentBytesResponse } from '@canopy/desktop-shared/types';
import type { FileDocumentBytesResult } from '@canopy/ui-app';

const SECRET_VIEW_REFUSAL = /\bSecretView(?:Unavailable|Hidden)Error:/;
const SECRET_VIEW_REFUSAL_COPY =
  "This file isn't shown because it may contain secrets an agent was given.";

function assertNotAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw new DOMException('Document preview was aborted.', 'AbortError');
}

export async function resolveDesktopDocumentBytes(
  read: () => Promise<FileDocumentBytesResponse>,
  signal: AbortSignal,
  maxBytes: number = DOCUMENT_PREVIEW_MAX_BYTES,
): Promise<FileDocumentBytesResult> {
  assertNotAborted(signal);
  try {
    const result = await read();
    assertNotAborted(signal);
    if (result.status === 'too-large')
      return { status: 'too-large', maxBytes: result.maxBytes };
    if (result.status === 'missing') return { status: 'failed' };
    if (result.bytes.byteLength > maxBytes) {
      return { status: 'too-large', maxBytes };
    }
    return { status: 'ready', bytes: new Uint8Array(result.bytes).buffer };
  } catch (error) {
    assertNotAborted(signal);
    return error instanceof Error && SECRET_VIEW_REFUSAL.test(error.message)
      ? { status: 'failed', message: SECRET_VIEW_REFUSAL_COPY }
      : { status: 'failed' };
  }
}
