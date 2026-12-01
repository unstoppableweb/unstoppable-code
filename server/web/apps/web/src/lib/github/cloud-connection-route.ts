// ---------------------------------------------------------------------------
// Shared transport helpers for the "GitHub for cloud" Cloud routes (REG-3020):
// `/api/cloud/github/connection/**`.
//
// The routes stay thin. This module owns what all of them share:
//   - the auth + Cloud Git gate (`requireGitHubCloudUser`);
//   - the response shape (`gitHubCloudJson`): every response, success or
//     failure, is `Cache-Control: no-store`;
//   - safe error serialization (`gitHubCloudErrorResponse`): a typed
//     `GitHubCloudConnectionError` becomes exactly `{ error, code }` with its
//     contract status; ANY other failure becomes a fixed 500 whose body and
//     log line carry no message, token, nonce, state or provider text;
//   - request-shape validation for Connect (`readGitHubCloudConnectBody`) and
//     the server-derived request facts the Task 8 routing helpers need.
//
// Route-level (non-domain) error codes follow the neighboring cloud routes'
// snake_case convention (`invalid_request`, `not_found`, `internal_error`). They
// are deliberately NOT part of `GITHUB_CLOUD_ERROR_CODES`: those nine are the
// expected outcomes the client maps to bespoke copy, and the client falls back
// to generic copy for any other code.
//
// Identity and routing are never read from a request body or query string: the
// session decides the user, and Task 8's `resolveGitHubCloudInstallRouting`
// derives where Connect completes from server configuration plus the raw
// `Host` and browser `Origin` headers.
// ---------------------------------------------------------------------------

import { unstable_rethrow } from 'next/navigation';
import { z } from 'zod';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { checkBackendApiGatewayIngress } from '@/lib/backend-api/gateway-ingress';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { getRequestLog } from '@/lib/observability/request-context';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
import {
  getRawRequestHostFromHeaders,
  getRequestOrigin,
} from '@/lib/request-origin';
import { getCurrentSessionUser } from '@/lib/session-user';
import {
  GITHUB_CLOUD_CONNECT_INTENTS,
  type GitHubCloudConnectIntent,
} from './cloud-connection-contracts';
import {
  isGitHubCloudConnectionError,
  toGitHubCloudErrorBody,
} from './cloud-connection-errors';
import type {
  GitHubCloudInstallRoutingRejection,
  GitHubCloudRequestFacts,
} from './cloud-install-state';

// ---------------------------------------------------------------------------
// Route-level error vocabulary
// ---------------------------------------------------------------------------

/**
 * The fixed body for any failure the service did not type (including install
 * state signing or routing failures that happen after evidence was already
 * published). `internal_error` is the code the codebase's other typed route
 * families use for the same case.
 */
export const GITHUB_CLOUD_INTERNAL_ERROR_CODE = 'internal_error';
export const GITHUB_CLOUD_INTERNAL_ERROR_COPY =
  'Something went wrong. Try again.';

const ROUTE_ERRORS = {
  /** Malformed or unacceptable request shape: nothing durable happened. */
  invalid_request: { status: 400, error: "Couldn't process that request." },
  /** The browser `Origin` is not one this deployment routes for. */
  origin_not_allowed: {
    status: 403,
    error: "That request isn't allowed from this site.",
  },
  /** Cloud Git is off: indistinguishable from a missing route. */
  not_found: { status: 404, error: 'Not found.' },
  [GITHUB_CLOUD_INTERNAL_ERROR_CODE]: {
    status: 500,
    error: GITHUB_CLOUD_INTERNAL_ERROR_COPY,
  },
} as const;
type RouteErrorCode = keyof typeof ROUTE_ERRORS;

/** Identifies the failing route in logs; never request or error content. */
export interface GitHubCloudRouteContext {
  endpoint: string;
  method: string;
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export interface GitHubCloudJsonInit {
  status?: number;
  headers?: Record<string, string>;
  /** One ready-to-send `Set-Cookie` value. */
  setCookie?: string;
}

/** A JSON response that is never cached. */
export function gitHubCloudJson(
  body: unknown,
  init: GitHubCloudJsonInit = {},
): Response {
  const headers = new Headers(init.headers);
  headers.set('Cache-Control', 'no-store');
  if (init.setCookie !== undefined) {
    headers.append('Set-Cookie', init.setCookie);
  }
  return Response.json(body, { status: init.status ?? 200, headers });
}

function routeErrorResponse(code: RouteErrorCode): Response {
  const { status, error } = ROUTE_ERRORS[code];
  return gitHubCloudJson(
    { error, code },
    { status, headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: code } },
  );
}

/**
 * The fixed 404 the Cloud Git gate answers. Routes that must not reveal whether
 * a resource exists (REG-3021 repository projects) answer a missing, foreign
 * or archived one with exactly this response too.
 */
export function gitHubCloudNotFoundResponse(): Response {
  return routeErrorResponse('not_found');
}

/** The same response with `Cache-Control: no-store` forced on. */
function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ---------------------------------------------------------------------------
// Auth + Cloud Git gate
// ---------------------------------------------------------------------------

export type GitHubCloudRouteGate =
  | { ok: true; user: CurrentAccountUser }
  | { ok: false; response: Response };

export interface GitHubCloudRouteGateOptions {
  /**
   * Whether Cloud Git (`isCloudGitEnabled`) must be on for this route.
   * Required rather than defaulted so a route can never skip the gate by
   * omission: only Disconnect passes `false` (cleanup stays available).
   */
  requireCloudGit: boolean;
}

/**
 * The authenticated user for a GitHub-for-cloud route, or the response to
 * return instead.
 *
 * The session is resolved with the DEFAULT policy of `getCurrentSessionUser`
 * (no `allowAnonymous` opt-in): browser guests and service accounts are
 * refused with its 401, exactly as for every other non-guest `/api/cloud/**`
 * route, and an inactive user or missing second factor keeps its 403. With
 * Cloud Git off for this deployment the route is a fixed 404. Every refusal
 * is `no-store`.
 */
export async function requireGitHubCloudUser(
  request: Request,
  options: GitHubCloudRouteGateOptions,
): Promise<GitHubCloudRouteGate> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return { ok: false, response: withNoStore(auth.response) };
  if (options.requireCloudGit && !isCloudGitEnabled()) {
    return { ok: false, response: gitHubCloudNotFoundResponse() };
  }
  return { ok: true, user: auth.user };
}

// ---------------------------------------------------------------------------
// Error serialization
// ---------------------------------------------------------------------------

const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;
const SAFE_ERROR_CODE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The only facts about an untyped failure that reach a log line: its class name
 * and a short machine code (a Prisma/Node/`GitHubCloudInstallStateError` code),
 * each constrained to a plain identifier shape. Never its message, stack,
 * cause, or any property that could carry a token, nonce, state or provider
 * text.
 */
export function describeGitHubCloudFailure(error: unknown): {
  errorName: string;
  errorCode?: string;
} {
  if (!(error instanceof Error)) return { errorName: 'NonError' };
  const errorName = SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error';
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && SAFE_ERROR_CODE.test(code)
    ? { errorName, errorCode: code }
    : { errorName };
}

/**
 * The response for a failure thrown by a route's work.
 *
 * - A typed `GitHubCloudConnectionError`: exactly `{ error, code }` with the
 *   contract status and fixed copy.
 * - A Next.js control-flow signal or a database availability failure is
 *   RETHROWN: the first must reach the framework, and the second is mapped by
 *   the `cloudRoute` family wrapper to its retryable 503, which a catch-all 500
 *   would silently remove.
 * - Anything else (a provider failure the service did not type, an install-state
 *   signing or routing failure after evidence was published, an unexpected
 *   bug): a fixed 500 `{ error, code: 'internal_error' }`, logged with the error
 *   name and a safe code only. The route wrapper would otherwise log the raw
 *   error, whose message may carry provider text.
 */
export function gitHubCloudErrorResponse(
  error: unknown,
  context: GitHubCloudRouteContext,
): Response {
  unstable_rethrow(error);
  if (isGitHubCloudConnectionError(error)) {
    return gitHubCloudJson(toGitHubCloudErrorBody(error), {
      status: error.status,
      headers: { [INSTRUMENTED_ERROR_CODE_HEADER]: error.code },
    });
  }
  if (classifyDatabaseRequestError(error) !== undefined) throw error;
  getRequestLog().error('github_cloud.route_failed', {
    endpoint: context.endpoint,
    method: context.method,
    ...describeGitHubCloudFailure(error),
  });
  return routeErrorResponse(GITHUB_CLOUD_INTERNAL_ERROR_CODE);
}

/**
 * Run work that must never fail a response whose durable effect already
 * happened (the follow-up after a successful Disconnect). Any failure is
 * logged under the fixed `event` with the same safe error facts as
 * {@link gitHubCloudErrorResponse} and yields `undefined`; the caller falls back
 * to something it can still say truthfully.
 */
export async function gitHubCloudBestEffort<T>(
  work: () => Promise<T>,
  event: string,
  context: GitHubCloudRouteContext,
): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    getRequestLog().warn(event, {
      endpoint: context.endpoint,
      method: context.method,
      ...describeGitHubCloudFailure(error),
    });
    return undefined;
  }
}

/**
 * The response for a Connect whose server-side routing was refused. Origin and
 * host problems are the caller's (400/403); a backend prefix that cannot form a
 * valid Setup path is a deployment fault, so it answers the fixed 500 instead.
 * The reason is an enumerated value, safe to log; no request value is.
 */
export function gitHubCloudRoutingRejectionResponse(
  reason: GitHubCloudInstallRoutingRejection,
  context: GitHubCloudRouteContext,
): Response {
  const log = getRequestLog();
  const meta = {
    endpoint: context.endpoint,
    method: context.method,
    reason,
  };
  switch (reason) {
    case 'origin-not-allowed':
      log.warn('github_cloud.connect_routing_rejected', meta);
      return routeErrorResponse('origin_not_allowed');
    case 'origin-missing':
    case 'not-completion-host':
    case 'request-origin-invalid':
      log.warn('github_cloud.connect_routing_rejected', meta);
      return routeErrorResponse('invalid_request');
    case 'completion-endpoint-invalid':
      log.error('github_cloud.connect_routing_rejected', meta);
      return routeErrorResponse(GITHUB_CLOUD_INTERNAL_ERROR_CODE);
  }
}

// ---------------------------------------------------------------------------
// Connect request body
// ---------------------------------------------------------------------------

/**
 * A Connect body contains short optional fields; anything larger is not one.
 * Enforced by the shared `readBoundedRequestText` (content-length pre-check
 * plus a streamed cap).
 */
const MAX_CONNECT_BODY_BYTES = 4 * 1024;

/**
 * Exactly `{ returnTo?, intent?, continuationGeneration? }`. Strict so an identity, account or origin
 * field is refused rather than honored or quietly ignored. `returnTo` must be a
 * string; whether the string is an acceptable in-app path is the service's
 * `safeGitHubCloudReturnTo` policy, which normalizes any unsafe value to the
 * Settings default inside the signed state (it never reaches a redirect raw), so
 * the route does not duplicate it. An explicit `intent` must be one of the
 * known values: a typo is a 400, never silently treated as `connect`.
 */
const connectBodySchema = z.strictObject({
  returnTo: z.string().optional(),
  intent: z.enum(GITHUB_CLOUD_CONNECT_INTENTS).optional(),
  continuationGeneration: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
});

export interface GitHubCloudConnectBody {
  returnTo?: string;
  intent?: GitHubCloudConnectIntent;
  continuationGeneration?: number;
}

export type GitHubCloudConnectBodyResult =
  | { ok: true; body: GitHubCloudConnectBody }
  | { ok: false; response: Response };

/**
 * Parse and validate the Connect body. A missing, oversized, non-JSON,
 * non-object, mistyped or unknown-keyed body is a fixed 400 `invalid_request`;
 * clients always send a JSON object (`{}` at minimum).
 */
export async function readGitHubCloudConnectBody(
  request: Request,
): Promise<GitHubCloudConnectBodyResult> {
  const invalid = {
    ok: false,
    response: routeErrorResponse('invalid_request'),
  } as const;
  let text: string;
  try {
    text = await readBoundedRequestText(request, MAX_CONNECT_BODY_BYTES);
  } catch (error) {
    // An over-cap body is just another malformed Connect body; anything else
    // (a failed body stream) is not this route's to translate.
    if (error instanceof RequestBodyTooLargeError) return invalid;
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return invalid;
  }
  const parsed = connectBodySchema.safeParse(raw);
  return parsed.success ? { ok: true, body: parsed.data } : invalid;
}

// ---------------------------------------------------------------------------
// Request facts for the Task 8 routing helpers
// ---------------------------------------------------------------------------

/**
 * The request's resolved public origin, RAW forwarded host and gateway ingress,
 * the facts `resolveGitHubCloudInstallRouting` / `resolveGitHubCloudSetupEndpoint` need.
 * The raw host is untrusted: it is only ever compared against server config.
 */
export async function readGitHubCloudRequestFacts(
  request: Request,
): Promise<GitHubCloudRequestFacts> {
  return {
    requestOrigin: (await getRequestOrigin()).origin,
    requestHost: getRawRequestHostFromHeaders(request),
    gatewayIngress: checkBackendApiGatewayIngress(request.headers),
  };
}
