import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';

/** The OAuth error codes the token and revocation endpoints return. */
export type OAuthEndpointError =
  | 'invalid_request'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_target'
  | 'unsupported_grant_type';

/** Far above any valid token or revocation request (every field is bounded). */
export const OAUTH_FORM_MAX_BYTES = 16 * 1024;

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
} as const;

/** A JSON OAuth response that no cache may keep (RFC 6749 §5.1). */
export function oauthJson(
  body: Record<string, unknown>,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: { ...NO_STORE_HEADERS, ...headers },
  });
}

/** An RFC 6749 §5.2 error response. */
export function oauthError(error: OAuthEndpointError): Response {
  return oauthJson({ error }, 400);
}

/** The reply while the surface is off or this host has no canonical origin. */
export function oauthNotFound(): Response {
  return new Response('Not found', { status: 404, headers: NO_STORE_HEADERS });
}

function isFormContentType(value: string | null): boolean {
  return (
    value !== null &&
    value.split(';')[0].trim().toLowerCase() ===
      'application/x-www-form-urlencoded'
  );
}

/**
 * The parameters of a form-encoded OAuth request, or `{ ok: false }` when the
 * content type is wrong, the body is too large, or a parameter repeats
 * (RFC 6749 §3.2). Empty values count as omitted (RFC 6749 §3.1).
 */
export async function readOAuthForm(
  request: Request,
): Promise<{ ok: true; params: ReadonlyMap<string, string> } | { ok: false }> {
  if (!isFormContentType(request.headers.get('content-type'))) {
    return { ok: false };
  }
  let text: string;
  try {
    text = await readBoundedRequestText(request, OAUTH_FORM_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return { ok: false };
    throw error;
  }
  const params = new Map<string, string>();
  const seen = new Set<string>();
  for (const [name, value] of new URLSearchParams(text)) {
    if (seen.has(name)) return { ok: false };
    seen.add(name);
    if (value !== '') params.set(name, value);
  }
  return { ok: true, params };
}
