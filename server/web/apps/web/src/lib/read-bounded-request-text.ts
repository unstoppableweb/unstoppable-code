/**
 * Read a request body as text while enforcing a byte cap up front (via
 * `content-length`, so an over-budget upload is refused before any of it is
 * read) AND while streaming (so a chunked, absent, or understated header can
 * never make the server buffer more than `maxBytes` before refusing). Route
 * handlers map {@link RequestBodyTooLargeError} to a 413.
 */
export class RequestBodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes.`);
    this.name = 'RequestBodyTooLargeError';
  }
}

/**
 * Read a request body as UTF-8 text under the byte cap. Decoding is the
 * default `TextDecoder`: not fatal, and a leading BOM is stripped.
 */
export async function readBoundedRequestText(
  request: Request,
  maxBytes: number,
): Promise<string> {
  return new TextDecoder().decode(
    await readBoundedRequestBytes(request, maxBytes),
  );
}

/**
 * Read a request body as its exact bytes under the byte cap. An absent body
 * returns an empty array. Use this when the bytes themselves matter (for
 * example, verifying a signature over them and passing them on unchanged).
 */
export async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > maxBytes) {
      throw new RequestBodyTooLargeError(maxBytes);
    }
  }

  const body = request.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Stop the producer as soon as the cap is crossed; the chunks read
        // so far are dropped, never decoded.
        await reader.cancel().catch(() => undefined);
        throw new RequestBodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
