// ---------------------------------------------------------------------------
// Repository-backed cloud projects: route error responses (REG-3021).
// Server-only (route handlers).
//
// One serializer for every route that can surface a `CloudRepositoryError` or
// (on repository routes) a `GitHubCloudConnectionError`: the nested cloud
// envelope `{ error: { code, message, details?, retryable? } }` with fixed
// copy and allowlisted details only, the contract status, the instrumented
// error-code header, no caching, and `Retry-After` when the error carries one
// (or, for a GitHub rate limit, the fixed policy below: GitHub's own delay is
// not surfaced by the transport).
// ---------------------------------------------------------------------------

import type { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import type { CloudRepositoryErrorDetails } from './cloud-repository-contracts';
import {
  isCloudRepositoryError,
  toCloudRepositoryErrorBody,
  type CloudRepositoryError,
} from './cloud-repository-errors';

/** `Retry-After` for `github-rate-limited`; its copy says "in a minute". */
const GITHUB_RATE_LIMIT_RETRY_AFTER_SECONDS = 60;

function retryAfterOf(
  error: CloudRepositoryError | GitHubCloudConnectionError,
): number | null {
  if (isCloudRepositoryError(error)) return error.retryAfterSeconds;
  return error.code === 'github-rate-limited'
    ? GITHUB_RATE_LIMIT_RETRY_AFTER_SECONDS
    : null;
}

export function cloudRepositoryErrorResponse(
  error: CloudRepositoryError | GitHubCloudConnectionError,
  details?: CloudRepositoryErrorDetails,
): Response {
  const retryAfterSeconds = retryAfterOf(error);
  return Response.json(toCloudRepositoryErrorBody(error, details), {
    status: error.status,
    headers: {
      [INSTRUMENTED_ERROR_CODE_HEADER]: error.code,
      'Cache-Control': 'no-store',
      ...(retryAfterSeconds === null
        ? {}
        : { 'Retry-After': String(retryAfterSeconds) }),
    },
  });
}
