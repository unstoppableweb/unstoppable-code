import type { GitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import type { CloudRepositoryErrorDetails } from './cloud-repository-contracts';
import {
  isCloudRepositoryError,
  toCloudRepositoryErrorBody,
  type CloudRepositoryError,
} from './cloud-repository-errors';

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
