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
