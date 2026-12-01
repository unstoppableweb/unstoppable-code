import { getCurrentSessionUser } from '@/lib/session-user';
import { externalAgentsEnabledForBrowserUser } from './access';
import type { ExternalAgentsUser } from './service';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' } as const;

export type ExternalAgentsOperationError =
  | 'not_found'
  | 'conflict'
  | 'expired'
  | 'invalid_policy'
  | 'failed_precondition';

export type ExternalAgentsOperationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ExternalAgentsOperationError };

export type ExternalAgentsAuthorization =
  | { ok: true; user: ExternalAgentsUser }
  | { ok: false; response: Response };

/** Clone a response with a private, non-cacheable policy. */
export function externalAgentsNoStoreResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** Apply the no-store policy even to responses produced by route instrumentation. */
export function externalAgentsNoStoreRoute<
  Req extends Request,
  Args extends unknown[],
>(
  handler: (request: Req, ...args: Args) => Promise<Response>,
): (request: Req, ...args: Args) => Promise<Response> {
  return async (request, ...args) =>
    externalAgentsNoStoreResponse(await handler(request, ...args));
}

export function externalAgentsJsonResponse(
  body: unknown,
  status = 200,
): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

/**
 * Browser decision writes require an exact brand-origin and Fetch Metadata
 * check. `same-site` is allowed for the separate API deployment; all missing
 * or unrecognized values fail closed.
 */
export function externalAgentsDecisionCsrfResponse(
  request: Request,
  canonicalOrigin: string,
): Response | null {
  const contentType = request.headers.get('content-type');
  const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  const originHeader = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');

  if (
    mediaType !== 'application/json' ||
    (fetchSite !== 'same-origin' && fetchSite !== 'same-site') ||
    originHeader === null ||
    originHeader === 'null'
  ) {
    return externalAgentsJsonResponse({ error: 'forbidden' }, 403);
  }

  try {
    const origin = new URL(originHeader);
    const canonical = new URL(canonicalOrigin);
    if (
      originHeader !== origin.origin ||
      origin.origin !== canonical.origin ||
      canonicalOrigin !== canonical.origin
    ) {
      return externalAgentsJsonResponse({ error: 'forbidden' }, 403);
    }
  } catch {
    return externalAgentsJsonResponse({ error: 'forbidden' }, 403);
  }

  return null;
}

/** Session authentication deliberately precedes the feature gate. */
export async function authorizeExternalAgentsRequest(
  request: Request,
): Promise<ExternalAgentsAuthorization> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) {
    return {
      ok: false,
      response: externalAgentsNoStoreResponse(auth.response),
    };
  }

  if (!(await externalAgentsEnabledForBrowserUser(auth.user))) {
    return {
      ok: false,
      response: externalAgentsJsonResponse({ error: 'not_found' }, 404),
    };
  }

  return { ok: true, user: auth.user };
}

export function externalAgentsResultResponse<T>(
  result: ExternalAgentsOperationResult<T>,
): Response {
  if (result.ok) return externalAgentsJsonResponse(result.value);

  const statusByError: Record<ExternalAgentsOperationError, number> = {
    not_found: 404,
    conflict: 409,
    expired: 409,
    invalid_policy: 422,
    failed_precondition: 409,
  };
  return externalAgentsJsonResponse(
    { error: result.error },
    statusByError[result.error],
  );
}

export interface ExternalAgentsJsonSchema<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: unknown };
}

export type ExternalAgentsJsonBody<T> =
  | { ok: true; value: T }
  | { ok: false; response: Response };

/** Parse a route JSON body and fail closed on malformed JSON or schema drift. */
export async function readExternalAgentsJson<T>(
  request: Request,
  schema: ExternalAgentsJsonSchema<T>,
): Promise<ExternalAgentsJsonBody<T>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return {
      ok: false,
      response: externalAgentsJsonResponse({ error: 'invalid_request' }, 400),
    };
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      response: externalAgentsJsonResponse({ error: 'invalid_request' }, 400),
    };
  }

  return { ok: true, value: parsed.data };
}
