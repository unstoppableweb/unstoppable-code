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

export const INSTRUMENTED_ERROR_CODE_HEADER = 'X-Canopy-Error-Code';

export type InstrumentedAuthResult =
  | { ok: true }
  | { ok: false; response: Response };

export interface SerializedRouteError {
  status: number;
  body: unknown;
}

export interface InstrumentedRouteConfig {
  scope: string;
  eventNamespace: string;
  quietSuccessUnderMs?: number;
  authenticate?: (
    request: Request,
  ) => InstrumentedAuthResult | Promise<InstrumentedAuthResult>;
  serializeError?: (error: unknown) => SerializedRouteError;
}

export type InstrumentedRouteHandler = (request: Request) => Promise<Response>;

const DATABASE_FAILURE_DEDUPE_WINDOW_MS = 10_000;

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

const AUTH_REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

export function makeInstrumentedRoute(
  config: InstrumentedRouteConfig,
): <Req extends Request = Request, Args extends unknown[] = []>(
  endpoint: string,
  handler: (request: Req, ...args: Args) => Promise<Response>,
) => (request: Req, ...args: Args) => Promise<Response> {
  const {
    scope,
    eventNamespace,
    quietSuccessUnderMs,
    authenticate,
    serializeError,
  } = config;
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

      const receivedLevel =
        quietSuccessUnderMs === undefined ? 'info' : 'debug';
      log[receivedLevel](`${eventNamespace}.request_received`, {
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

      const requestContext: RequestLogContext = {
        log,
        requestId,
        metadata: requestMetadata,
      };

      try {
        const handled = await runWithRequestLog(requestContext, () =>
          handler(request, ...args),
        );
        const throttledFor = AUTH_REFUSAL_STATUSES.has(handled.status)
          ? bearerAuthThrottleRetryAfter(request)
          : null;
        const response =
          throttledFor === null
            ? handled
            : handled.status === 429
              ? withThrottleHeaders(handled, throttledFor)
              : bearerAuthThrottledResponse(throttledFor);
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
        const rejection =
          response.status >= 400 ? requestContext.rejection : undefined;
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
            error: response.status >= 500 ? requestContext.error : undefined,
          },
          { deliberateRejection: rejection !== undefined, quietSuccessUnderMs },
        );
        return response;
      } catch (error) {
        unstable_rethrow(error);
        const durationMs = Date.now() - startedAt;
        const databaseFailure = classifyDatabaseRequestError(error);
        if (serializeError) {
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
  options?: { deliberateRejection?: boolean; quietSuccessUnderMs?: number },
): void {
  if (meta.status >= 500 && !options?.deliberateRejection) {
    log.error(`${eventNamespace}.request_failed`, meta);
  } else if (meta.status >= 400) {
    log.warn(`${eventNamespace}.request_rejected`, meta);
  } else if (
    options?.quietSuccessUnderMs !== undefined &&
    meta.status === 200 &&
    meta.durationMs < options.quietSuccessUnderMs
  ) {
    log.debug(`${eventNamespace}.request_succeeded`, meta);
  } else {
    log.info(`${eventNamespace}.request_succeeded`, meta);
  }
}
