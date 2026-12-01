// ---------------------------------------------------------------------------
// Cloud worktrees: the one serializer for a typed refusal (REG-3022).
// Server-only (route handlers and the `cloudRoute` family wrapper).
//
// A `CloudWorktreeError` is the nested cloud envelope
// `{ error: { code, message, details?, retryable? } }` with fixed copy and
// allowlisted details, its contract status, the instrumented error-code
// header, no caching, and `Retry-After` where the error carries one (work that
// is still running, or a capacity refusal). Two callers use it and must stay
// identical: the family wrapper (`cloudRoute`, which serves a refusal that
// escapes any cloud route, such as the execution guard's) and the worktree
// routes' own error mapping (`cloud-worktree-route.ts`). Kept free of the
// service, Prisma and Next imports so the wrapper can load it lazily and light.
// ---------------------------------------------------------------------------

import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import type { CloudWorktreeErrorDetails } from './cloud-worktree-contracts';
import {
  toCloudWorktreeErrorBody,
  type CloudWorktreeError,
} from './cloud-worktree-errors';

export function cloudWorktreeErrorResponse(
  error: CloudWorktreeError,
  details?: CloudWorktreeErrorDetails,
): Response {
  return Response.json(toCloudWorktreeErrorBody(error, details), {
    status: error.status,
    headers: {
      [INSTRUMENTED_ERROR_CODE_HEADER]: error.code,
      'Cache-Control': 'no-store',
      ...(error.retryAfterSeconds === null
        ? {}
        : { 'Retry-After': String(error.retryAfterSeconds) }),
    },
  });
}
