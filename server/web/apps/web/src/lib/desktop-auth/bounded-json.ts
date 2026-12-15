// Bounded JSON body reader for the unauthenticated in-app desktop sign-in
// routes (CAN-10018). Stops reading once the body passes the cap, so a caller
// can't make the server buffer an arbitrarily large request.
//
// Only the exact `application/json` media type is accepted (parameters and
// case aside; `+json` types are not), which is what desktop main always
// sends. A web page can send a cross-site POST with no CORS preflight only as
// text/plain, form-urlencoded or multipart. Requiring JSON makes the browser
// preflight first, and a preflight from another origin is refused, because
// no foreign origin is ever allowed. A page therefore can't use its visitors'
// browsers to create flows, request emailed codes or spread password
// attempts. Routes check `isJsonContentType` before charging the per-IP
// budget, so a refused cross-site request doesn't spend it either.

/** Generous for every in-app sign-in body, which is well under 1 KB. */
export const DESKTOP_AUTH_MAX_BODY_BYTES = 8192;

/** Whether a request declares the JSON body these routes require. */
export function isJsonContentType(request: Pick<Request, 'headers'>): boolean {
  const value = request.headers.get('content-type');
  if (!value) return false;
  const mediaType = value.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

/** Throws when the body is not declared JSON, is missing, too large, or not JSON. */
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
