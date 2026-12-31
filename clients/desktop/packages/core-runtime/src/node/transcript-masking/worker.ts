import { createHash } from 'node:crypto';
import { parentPort } from 'node:worker_threads';

export interface MaskedText {
  body?: string;
  contentHash?: string;
}

export function runTranscriptMaskingWorkerThread(
  mask: (request: unknown) => MaskedText,
): void {
  const port = parentPort;
  if (!port) throw new Error('Expected a worker thread');
  port.on('message', (request: unknown) => {
    const masked = mask(request);
    if (masked.body !== undefined) {
      masked.contentHash = createHash('sha256')
        .update(masked.body, 'utf8')
        .digest('hex');
    }
    port.postMessage(masked);
  });
}
