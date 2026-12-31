export const DESKTOP_AUTH_MAX_BODY_BYTES = 8192;

export function isJsonContentType(request: Pick<Request, 'headers'>): boolean {
  const value = request.headers.get('content-type');
  if (!value) return false;
  const mediaType = value.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

export async function readBoundedJson(
  request: Request,
  maxBytes: number = DESKTOP_AUTH_MAX_BODY_BYTES,
): Promise<unknown> {
  if (!isJsonContentType(request)) {
    throw new Error('Request body must be application/json');
  }
  if (!request.body) throw new Error('Missing request body');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > maxBytes) {
        await reader.cancel();
        throw new Error('Request body too large');
      }
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}
