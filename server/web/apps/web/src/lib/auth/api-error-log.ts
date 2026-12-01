import { safeErrorMeta } from '@canopy/backend-logging';
import { isAPIError } from 'better-auth/api';
import { loggerFor } from '@/lib/logger';
import {
  annotateRequestLog,
  getRequestId,
  getRequestLogMetadata,
} from '@/lib/observability/request-context';

const log = loggerFor('auth');
const AUTH_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Better Auth hands `onAPIError` no request, so a `hooks.before` middleware
 * records the route template (`/reset-password/:token`, never the raw path) of
 * each endpoint its router dispatches on the `[...all]` request log. Direct
 * server calls carry no request and leave it alone.
 */
export function recordAuthEndpointPath(ctx: {
  request?: Request;
  path?: string;
}): void {
  if (ctx.request && ctx.path) annotateRequestLog({ authPath: ctx.path });
}

/**
 * `onAPIError.onError`: an internal failure becomes a 500 or an `/error`
 * redirect, and the disabled Better Auth logger was its only record. The
 * message is never logged; it can carry the recipient address.
 */
export function logAuthApiError(error: unknown): void {
  const apiError = isAPIError(error) ? error : undefined;
  const bodyCode: unknown = apiError?.body?.code;
  const authPath = getRequestLogMetadata()?.authPath;
  log.error('auth.api_error', {
    requestId: getRequestId(),
    path: typeof authPath === 'string' ? authPath : undefined,
    status: apiError?.statusCode ?? 500,
    ...safeErrorMeta(error),
    ...(typeof bodyCode === 'string' && AUTH_ERROR_CODE_PATTERN.test(bodyCode)
      ? { errorCode: bodyCode }
      : {}),
  });
}
