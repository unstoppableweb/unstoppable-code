// ---------------------------------------------------------------------------
// Request-scoped observability context (generic; billing is the first consumer).
//
// An `AsyncLocalStorage` carries a per-request child logger + correlation id so
// deep service code can add breadcrumbs (`getRequestLog().info(...)`) WITHOUT
// any signature or test changes. When no request context is active — direct
// service calls in unit tests, or non-instrumented callers — `getRequestLog()`
// falls back to the module logger `loggerFor('request')`, so those call sites
// keep working unchanged.
// ---------------------------------------------------------------------------

import { AsyncLocalStorage } from 'node:async_hooks';

import { loggerFor, type WebLogger } from '@/lib/logger';

export interface RequestLogContext {
  log: WebLogger;
  requestId: string;
  metadata?: RequestLogMetadata;
  /**
   * Set when the handler deliberately refused the request (a throttle, not a
   * fault). Read by the route wrapper once the handler returns.
   */
  rejection?: { errorCode: string };
  /**
   * The caught error behind a returned 5xx, recorded by a handler or error
   * mapper that turns it into a response. Read by the route wrapper, which
   * attaches it to the terminal log line only for a status of 500 or more.
   */
  error?: unknown;
}

export type RequestLogMetadata = Record<
  string,
  string | number | boolean | null | undefined
>;

const storage = new AsyncLocalStorage<RequestLogContext>();

/** The module-scoped fallback logger used when no request context is active. */
const fallbackLog = loggerFor('request');

/**
 * Run `fn` with `ctx` bound as the active request context. Any
 * `getRequestLog()` / `getRequestId()` call inside the synchronous or async
 * continuation of `fn` observes `ctx`.
 */
export function runWithRequestLog<T>(ctx: RequestLogContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/**
 * The active request-scoped child logger, or the module fallback logger
 * (`loggerFor('request')`) when no context is active. Never throws.
 */
export function getRequestLog(): WebLogger {
  return storage.getStore()?.log ?? fallbackLog;
}

/**
 * The active request correlation id, or `undefined` when no context is active.
 */
export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

/** The active request's annotated metadata, or `undefined` outside a request. */
export function getRequestLogMetadata():
  | Readonly<RequestLogMetadata>
  | undefined {
  return storage.getStore()?.metadata;
}

/** Merge scalar metadata into the active request's terminal outcome logs. */
export function annotateRequestLog(meta: RequestLogMetadata): void {
  const context = storage.getStore();
  if (!context) return;
  context.metadata ??= {};
  Object.assign(context.metadata, meta);
}

/**
 * Mark the active request as deliberately rejected, so the route wrapper logs
 * its returned 4xx/5xx as `request_rejected` (warn) instead of leveling it by
 * status. A no-op when no request context is active.
 */
export function markRequestRejected(errorCode: string): void {
  const context = storage.getStore();
  if (!context) return;
  context.rejection = { errorCode };
}

/**
 * Record the error behind a returned 5xx so the route wrapper's single terminal
 * line carries it through the sanitized logger (a handler that catches and
 * returns a 500 would otherwise erase the cause). The first error wins; a
 * second call never replaces the root cause. Never logs by itself, and is a
 * no-op when no request context is active.
 */
export function annotateRequestError(error: unknown): void {
  const context = storage.getStore();
  if (!context || context.error !== undefined) return;
  context.error = error;
}
