import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

export const DEFAULT_REQUEST_BODY_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_REQUEST_BODY_TOTAL_TIMEOUT_MS = 5 * 60_000;
const SINK_CLOSE_TIMEOUT_MS = 3_000;

export type RequestBodyLimitOptions = {
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
};

export class RequestBodyTooLargeError extends Error {}
export class RequestBodyTimeoutError extends Error {}

export function contentLengthExceeds(
  contentLength: string | null,
  maxBytes: number,
): boolean {
  return (
    contentLength !== null &&
    /^\d+$/.test(contentLength) &&
    Number(contentLength) > maxBytes
  );
}

export function readChunkWithDeadline(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  requestSignal: AbortSignal,
  totalDeadline: number,
  idleTimeoutMs = DEFAULT_REQUEST_BODY_IDLE_TIMEOUT_MS,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (requestSignal.aborted || Date.now() >= totalDeadline) {
    return Promise.reject(new RequestBodyTimeoutError());
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (apply: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimeout);
      requestSignal.removeEventListener('abort', giveUp);
      apply();
    };
    function giveUp() {
      settle(() => reject(new RequestBodyTimeoutError()));
    }
    const idleTimeout = setTimeout(
      giveUp,
      Math.max(0, Math.min(idleTimeoutMs, totalDeadline - Date.now())),
    );
    requestSignal.addEventListener('abort', giveUp, { once: true });
    reader.read().then(
      (result) => settle(() => resolve(result)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

export async function readRequestBodyWithLimit(
  request: Request,
  maxBytes: number,
  options: RequestBodyLimitOptions = {},
): Promise<ArrayBuffer> {
  if (!request.body) return new ArrayBuffer(0);

  const reader = request.body.getReader();
  const totalDeadline =
    Date.now() +
    (options.totalTimeoutMs ?? DEFAULT_REQUEST_BODY_TOTAL_TIMEOUT_MS);
  const chunks: Uint8Array[] = [];
  let byteLength = 0;

  try {
    for (;;) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await readChunkWithDeadline(
          reader,
          request.signal,
          totalDeadline,
          options.idleTimeoutMs,
        );
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw error;
      }
      if (result.done || !result.value) break;
      byteLength += result.value.byteLength;
      if (byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RequestBodyTooLargeError();
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

export async function parseMultipartFormData(
  request: Request,
  maxBytes: number,
  options?: RequestBodyLimitOptions,
): Promise<FormData> {
  const body = await readRequestBodyWithLimit(request, maxBytes, options);
  const contentType = request.headers.get('content-type');
  return new Response(body, {
    headers: contentType ? { 'content-type': contentType } : undefined,
  }).formData();
}

/** The request body was shorter or longer than the exact length it declared. */
export class RequestBodyLengthMismatchError extends Error {}

function waitForDrainOrClose(sink: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      sink.off('drain', onDrain);
      sink.off('error', onError);
      sink.off('close', onClose);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error('The sink closed before the body was written.'));
    };
    sink.once('drain', onDrain);
    sink.once('error', onError);
    sink.once('close', onClose);
  });
}

/**
 * Streams the request body into `sink` without buffering it whole, with the
 * same per-chunk idle deadline as {@link readRequestBodyWithLimit}. Resolves
 * once the sink has finished (for an object store write stream, once the
 * object is stored). The body must be exactly `expectedBytes` long: a shorter
 * or longer body rejects with {@link RequestBodyLengthMismatchError}. On any
 * failure (mismatch, timeout, client abort, sink error) the sink is destroyed,
 * so a store write discards its partial object, and the reader is cancelled.
 */
export async function pipeRequestBodyToSink(
  request: Request,
  sink: Writable,
  expectedBytes: bigint,
  options: RequestBodyLimitOptions = {},
): Promise<void> {
  const totalDeadline =
    Date.now() +
    (options.totalTimeoutMs ?? DEFAULT_REQUEST_BODY_TOTAL_TIMEOUT_MS);
  const reader = request.body?.getReader();
  let received = BigInt(0);
  // The sink can fail while no write is pending (a store write stream fails
  // asynchronously, for example on ENOSPC). Listen for that from the start so
  // the error rejects the pipe instead of going unhandled. The listener stays
  // attached, so an error emitted after the pipe settles is not unhandled
  // either.
  let onSinkError: (error: Error) => void = () => undefined;
  const sinkFailed = new Promise<never>((_, reject) => {
    onSinkError = reject;
  });
  sinkFailed.catch(() => undefined);
  sink.on('error', onSinkError);
  try {
    if (reader) {
      for (;;) {
        const result = await Promise.race([
          readChunkWithDeadline(
            reader,
            request.signal,
            totalDeadline,
            options.idleTimeoutMs,
          ),
          sinkFailed,
        ]);
        if (result.done) break;
        received += BigInt(result.value.byteLength);
        if (received > expectedBytes) {
          throw new RequestBodyLengthMismatchError();
        }
        if (!sink.write(result.value)) await waitForDrainOrClose(sink);
      }
    }
    if (received !== expectedBytes) throw new RequestBodyLengthMismatchError();
    await finished(sink.end());
  } catch (error) {
    const closed = finished(sink, {
      signal: AbortSignal.timeout(SINK_CLOSE_TIMEOUT_MS),
    });
    if (!sink.destroyed) sink.destroy();
    await Promise.allSettled([closed, reader?.cancel()]);
    throw error;
  } finally {
    try {
      reader?.releaseLock();
    } catch {
      // A read the deadline gave up on may still be pending; the cancel
      // above settles it, and the lock no longer matters.
    }
  }
}
