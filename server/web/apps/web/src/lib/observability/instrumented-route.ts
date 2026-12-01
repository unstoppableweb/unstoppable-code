// ---------------------------------------------------------------------------
// Generic instrumented-route boundary wrapper (billing was the first consumer;
// now the shared wrapper for every `apps/web` API route).
//
// A route wrapper that owns the cross-cutting concerns every API surface needs:
// a correlation id, request received/completed/failed logging, an OPTIONAL auth
// gate, and a SINGLE error funnel. The handler it wraps runs inside
// `runWithRequestLog`, so deep service code can add breadcrumbs via
// `getRequestLog()` with no signature changes, and every thrown value flows
// through exactly one place — mapped to a response by the injected (or default)
// `serializeError` and logged exactly once.
//
// Outcome level is decided by status: a returned or mapped status <400 logs
// `request_succeeded` (info), 4xx logs `request_rejected` (warn), and 5xx logs
// `request_failed` (error). A genuine server failure logs at error with the
// underlying `Error` (name/message/stack/Prisma `code`; a Prisma message is
// summarised without its argument values) — the staging-503
// regression guard — regardless of whether it was thrown or returned.
//
// One exception: a handler that deliberately refuses a request (a throttle, not
// a fault) calls `markRequestRejected`. A RETURNED response with status >=400
// from a marked request logs `request_rejected` (warn) whatever its status, so
// an intentional 503 does not read as a server failure. The marker never
// applies to a thrown error or to a response below 400.
//
// A handler that catches an error and RETURNS a 5xx calls `annotateRequestError`
// so that same terminal line carries the cause; it is read only for a status of
// 500 or more, so a 4xx never logs an annotated error.
//
// Two adoption modes:
//   - Full (external billing): pass `authenticate` + `serializeError` so the
//     wrapper owns auth and the typed-error envelope; routes become thin.
//   - Pass-through (every other family, via `@/lib/observability/api-route`): omit
//     both. Auth and inline error responses stay in the handler untouched. The
//     wrapper adds correlation + logging, maps database availability failures to
//     a retryable 503, and rethrows all other uncaught exceptions.
//
// Generic by design: `scope` + `eventNamespace` disambiguate surfaces, the
// handler's Next.js `context` (route params) is threaded through unchanged via a
// generic `Ctx`, and auth/serializer are injected.
// ---------------------------------------------------------------------------

import { unstable_rethrow } from 'next/navigation';

import { loggerFor } from '@/lib/logger';
import {
  bearerAuthThrottledResponse,
  bearerAuthThrottleRetryAfter,
} from '@/lib/auth/bearer-auth-failure-limit';
import {
  classifyDatabaseRequestError,
  type DatabaseAvailabilityClassification,
} from '@/lib/prisma-resilience';

import { newRequestId } from './request-id';
import {
  runWithRequestLog,
  type RequestLogContext,
  type RequestLogMetadata,
} from './request-context';

/** Explicit route-to-observer metadata for typed returned errors. */
export const INSTRUMENTED_ERROR_CODE_HEADER = 'X-Canopy-Error-Code';

/** Auth result shape shared with route guards like `requireExternalBillingAuth`. */
export type InstrumentedAuthResult =
  | { ok: true }
  | { ok: false; response: Response };

/** The `{ status, body }` shape produced by an injected error serializer. */
export interface SerializedRouteError {
  status: number;
  body: unknown;
}

export interface InstrumentedRouteConfig {
  /** Logger scope, e.g. `billing/external/route` or `api/account`. */
  scope: string;
  /** Event-name namespace, e.g. `external_billing` → `external_billing.request_received`. */
  eventNamespace: string;
  /**
   * Optional auth gate. When provided, a failure short-circuits with its own
   * response (logged as `auth_failed`). Omit for pass-through mode, where auth
   * stays inside the handler.
   */
  authenticate?: (
    request: Request,
  ) => InstrumentedAuthResult | Promise<InstrumentedAuthResult>;
  /**
   * Optional map of a thrown value onto `{ status, body }` (pure; must not log).
   * When provided (full mode), the wrapper maps a thrown error to this response.
   * When omitted (pass-through mode), the wrapper maps database availability
   * failures to a retryable 503 and LOGS then RE-THROWS every other error.
   */
  serializeError?: (error: unknown) => SerializedRouteError;
}

/** A route handler that ignores Next's route context (static paths). */
export type InstrumentedRouteHandler = (request: Request) => Promise<Response>;

const DATABASE_FAILURE_DEDUPE_WINDOW_MS = 10_000;

/** Machine-readable `code` clients branch on for a retryable database outage. */
const DATABASE_UNAVAILABLE_CODE = 'database_unavailable';

interface DatabaseFailureDedupeEntry {
  repeatedCount: number;
  timer: ReturnType<typeof setTimeout>;
}

const databaseFailureDedupe = new Map<string, DatabaseFailureDedupeEntry>();

function errorFingerprint(
  error: unknown,
  classification: DatabaseAvailabilityClassification,
): string {
  if (error instanceof Error) {
    return `${classification}:${error.name}:${error.message}:${error.stack ?? ''}`;
  }
  return `${classification}:${String(error)}`;
}

function logDatabaseFailure(
  log: ReturnType<typeof loggerFor>,
  eventNamespace: string,
  meta: {
    method: string;
    status: number;
    durationMs: number;
    errorCode?: string;
    databaseFailure: DatabaseAvailabilityClassification;
    error: unknown;
  },
): void {
  const fingerprint = `${eventNamespace}:${errorFingerprint(
    meta.error,
    meta.databaseFailure,
  )}`;
  const existing = databaseFailureDedupe.get(fingerprint);
  if (existing) {
    existing.repeatedCount += 1;
    return;
  }

  const entry: DatabaseFailureDedupeEntry = {
    repeatedCount: 0,
    timer: setTimeout(() => {
      databaseFailureDedupe.delete(fingerprint);
      if (entry.repeatedCount > 0) {
        log.error(`${eventNamespace}.request_failed_summary`, {
          method: meta.method,
          status: meta.status,
          errorCode: meta.errorCode,
          databaseFailure: meta.databaseFailure,
          repeatedCount: entry.repeatedCount,
          windowMs: DATABASE_FAILURE_DEDUPE_WINDOW_MS,
        });
      }
    }, DATABASE_FAILURE_DEDUPE_WINDOW_MS),
  };
  entry.timer.unref?.();
  databaseFailureDedupe.set(fingerprint, entry);

  logOutcome(log, eventNamespace, meta);
}

/**
 * Pull the taxonomy `error.code` out of a serialized error body without casting.
 * Returns `undefined` when the body is not the `{ error: { code } }` envelope.
 */
function extractErrorCode(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const error = Reflect.get(body, 'error');
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

/**
 * The handler's own 429 with the throttle's `Retry-After` (unless it set
 * one) and `Cache-Control: no-store`, on a copy so immutable headers are
 * never written.
 */
function withThrottleHeaders(
  handled: Response,
  retryAfterSeconds: number,
): Response {
  const headers = new Headers(handled.headers);
  if (!headers.has('Retry-After'))
    headers.set('Retry-After', String(retryAfterSeconds));
  headers.set('Cache-Control', 'no-store');
  return new Response(handled.body, {
    status: handled.status,
    statusText: handled.statusText,
    headers,
  });
}

/** Statuses a handler may map a throttled bearer refusal to. */
const AUTH_REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

/**
 * Build a route wrapper bound to one surface's `scope`, `eventNamespace`, and
 * optional auth + error serializer. The returned factory is generic over the
 * handler's Next.js route `context` (`Ctx`) so dynamic-segment routes
 * (`[orgId]`, `[brandNamespace]`, `[...path]`) keep their exact signature and
 * pass their params through unchanged.
 */
export function makeInstrumentedRoute(
  config: InstrumentedRouteConfig,
): <Req extends Request = Request, Args extends unknown[] = []>(
  endpoint: string,
  handler: (request: Req, ...args: Args) => Promise<Response>,
) => (request: Req, ...args: Args) => Promise<Response> {
  const { scope, eventNamespace, authenticate, serializeError } = config;
  const baseLog = loggerFor(scope);

  return <Req extends Request = Request, Args extends unknown[] = []>(
    endpoint: string,
    handler: (request: Req, ...args: Args) => Promise<Response>,
  ) => {
    return async (request: Req, ...args: Args): Promise<Response> => {
      const requestId = newRequestId(request);
      const log = baseLog.child({ requestId, endpoint });
      const startedAt = Date.now();
      const requestMetadata: RequestLogMetadata = {};

      log.info(`${eventNamespace}.request_received`, {
        method: request.method,
      });

      if (authenticate) {
        const auth = await authenticate(request);
        if (!auth.ok) {
          log.warn(`${eventNamespace}.auth_failed`, {
            method: request.method,
            status: auth.response.status,
            durationMs: Date.now() - startedAt,
          });
          return auth.response;
        }
      }

      // Held in a local so the wrapper can read what the handler recorded on
      // it (a deliberate-rejection marker) once the handler returns.
      const requestContext: RequestLogContext = {
        log,
        requestId,
        metadata: requestMetadata,
      };

      try {
        const handled = await runWithRequestLog(requestContext, () =>
          handler(request, ...args),
        );
        // A bearer attempt throttled before its key lookup (CAN-8014) answers
        // 429 with Retry-After, whatever auth refusal (401, 403 or 429) the
        // handler mapped it to: some handlers report every non-401 refusal as
        // 403. Bearer throttling wins over a 401 or 403 from another
        // credential on the same request, since the caller did present a
        // throttled bearer. Any other response keeps its status: a success
        // through another credential, or an unrelated 4xx or 5xx.
        // A handler that already answered 429 keeps its own body, such as
        // Slack desktop-connect's typed `rate_limited` refusal, and only
        // gains the throttle's headers (CAN-8220).
        const throttledFor = AUTH_REFUSAL_STATUSES.has(handled.status)
          ? bearerAuthThrottleRetryAfter(request)
          : null;
        const response =
          throttledFor === null
            ? handled
            : handled.status === 429
              ? withThrottleHeaders(handled, throttledFor)
              : bearerAuthThrottledResponse(throttledFor);
        // A replaced body still carries the handler's error code, naming the
        // refusal it mapped the throttle to, for the outcome log below
        // (CAN-8220). A kept 429 already has it.
        const handledErrorCode = handled.headers.get(
          INSTRUMENTED_ERROR_CODE_HEADER,
        );
        if (
          throttledFor !== null &&
          handled.status !== 429 &&
          handledErrorCode !== null
        )
          response.headers.set(
            INSTRUMENTED_ERROR_CODE_HEADER,
            handledErrorCode,
          );
        // A marker only counts on a returned error response: one left behind on
        // a request that then succeeds must not turn a 2xx into a rejection.
        const rejection =
          response.status >= 400 ? requestContext.rejection : undefined;
        // Level by the returned status so inline 4xx/5xx responses (pass-through
        // routes that `return jsonError(...)` instead of throwing) are still
        // visible at the right level, not logged as a plain success.
        logOutcome(
          log,
          eventNamespace,
          {
            ...requestMetadata,
            method: request.method,
            status: response.status,
            durationMs: Date.now() - startedAt,
            errorCode:
              rejection?.errorCode ??
              response.headers.get(INSTRUMENTED_ERROR_CODE_HEADER) ??
              undefined,
            // The handler's annotated cause, only for a returned 5xx: a 4xx
            // never carries an error, whatever was annotated.
            error: response.status >= 500 ? requestContext.error : undefined,
          },
          { deliberateRejection: rejection !== undefined },
        );
        return response;
      } catch (error) {
        // Re-throw Next.js control-flow signals (`redirect()`, `notFound()`,
        // dynamic-usage errors). These are thrown-by-design for the framework to
        // catch; serializing/handling them would break navigation.
        unstable_rethrow(error);
        const durationMs = Date.now() - startedAt;
        const databaseFailure = classifyDatabaseRequestError(error);
        // The raw `error` is passed to the logger, whose `sanitizeError` keeps
        // the Error name/message/stack (emails masked) and any Prisma `code`.
        // A Prisma error's message prints the call's argument values, so it
        // becomes a summary and its stack keeps frames only. `errorCode` is
        // the response's taxonomy code.
        if (serializeError) {
          // Full mode: the surface owns the error → response mapping.
          const { status, body } = serializeError(error);
          const meta = {
            ...requestMetadata,
            method: request.method,
            status,
            durationMs,
            errorCode: extractErrorCode(body),
            databaseFailure,
            error,
          };
          if (databaseFailure && status >= 500) {
            logDatabaseFailure(log, eventNamespace, {
              ...meta,
              databaseFailure,
            });
          } else {
            logOutcome(log, eventNamespace, meta);
          }
          return Response.json(body, { status });
        }
        if (databaseFailure) {
          logDatabaseFailure(log, eventNamespace, {
            ...requestMetadata,
            method: request.method,
            status: 503,
            durationMs,
            errorCode: DATABASE_UNAVAILABLE_CODE,
            databaseFailure,
            error,
          });
          return Response.json(
            {
              error: { code: DATABASE_UNAVAILABLE_CODE },
            },
            {
              status: 503,
              headers: {
                'Cache-Control': 'no-store',
                'Retry-After': '1',
                [INSTRUMENTED_ERROR_CODE_HEADER]: DATABASE_UNAVAILABLE_CODE,
              },
            },
          );
        }
        // Pass-through mode: log the full error, then RE-THROW so the route's
        // own error propagation (Next → 500) is unchanged.
        logOutcome(log, eventNamespace, {
          ...requestMetadata,
          method: request.method,
          status: 500,
          durationMs,
          error,
        });
        throw error;
      }
    };
  };
}

/**
 * Emit the single terminal request line, leveled by status (info/warn/error).
 * `deliberateRejection` logs a status >=500 as `request_rejected` (warn): the
 * handler refused the request on purpose, so it is not a server failure.
 */
function logOutcome(
  log: ReturnType<typeof loggerFor>,
  eventNamespace: string,
  meta: {
    method: string;
    status: number;
    durationMs: number;
    errorCode?: string;
    databaseFailure?: DatabaseAvailabilityClassification;
    error?: unknown;
  },
  options?: { deliberateRejection?: boolean },
): void {
  if (meta.status >= 500 && !options?.deliberateRejection) {
    log.error(`${eventNamespace}.request_failed`, meta);
  } else if (meta.status >= 400) {
    log.warn(`${eventNamespace}.request_rejected`, meta);
  } else {
    log.info(`${eventNamespace}.request_succeeded`, meta);
  }
}
