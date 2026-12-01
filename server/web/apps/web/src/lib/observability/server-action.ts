// ---------------------------------------------------------------------------
// Server-action logging boundary.
//
// Route handlers get request logging from `makeInstrumentedRoute`; a `'use
// server'` action does not pass through a route wrapper, and the actions that
// map a failure onto a `{ ok: false, error }` result swallow it before Next's
// `onRequestError` can see it. `withServerActionLog` is the one place those
// actions log an unexpected failure, correlated with a request id, then rethrow
// so each action's own catch keeps shaping the user-facing result unchanged.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';

import { safeErrorMeta } from '@canopy/backend-logging';
import { unstable_rethrow } from 'next/navigation';

import { loggerFor } from '@/lib/logger';

import { runWithRequestLog } from './request-context';

export interface ServerActionLogOptions {
  /**
   * Failures the action already maps onto a deliberate user-facing result
   * (its own service and auth error classes). They are rethrown unlogged:
   * only unknown failures are faults worth an error line.
   */
  isExpected?: (error: unknown) => boolean;
}

/**
 * Run `fn` as a server action inside a request-scoped log context. Control-flow
 * errors (`redirect()`, `notFound()`, dynamic-usage signals) are rethrown first,
 * untouched. Any other thrown value is logged once as `server_action.failed`
 * (name, codes and stack frames only; never the message) unless
 * `options.isExpected` claims it, and is then rethrown for the caller to map.
 */
export async function withServerActionLog<T>(
  scope: string,
  fn: () => Promise<T>,
  options: ServerActionLogOptions = {},
): Promise<T> {
  const requestId = randomUUID();
  const log = loggerFor(scope).child({ requestId });
  try {
    return await runWithRequestLog({ log, requestId }, fn);
  } catch (error) {
    unstable_rethrow(error);
    if (options.isExpected?.(error) !== true) {
      log.error('server_action.failed', safeErrorMeta(error));
    }
    throw error;
  }
}
