// ---------------------------------------------------------------------------
// Repository-backed cloud projects: the error mapping every repository route
// shares (REG-3021). Server-only (route handlers).
//
// - A typed `CloudRepositoryError` / `GitHubCloudConnectionError` is the nested
//   envelope `{ error: { code, message, details?, retryable? } }` with fixed
//   copy, allowlisted details, its contract status, the instrumented
//   error-code header, `no-store` and `Retry-After` where it applies
//   (`cloudRepositoryErrorResponse`). After the workspace row exists the
//   failure carries `details.workspaceId`.
// - A missing, foreign, archived or purged project answers the fixed 404 the
//   Cloud Git gate answers, so a 404 says nothing about why.
// - The account-provisioning 503 and the work-owner refusal keep the shapes
//   the create route already answers.
// - A Next.js control-flow signal or a database availability failure is
//   rethrown (the `cloudRoute` wrapper maps the latter to a retryable 503).
// - Anything else is a fixed 500 whose body and log line carry no message.
// ---------------------------------------------------------------------------

import { unstable_rethrow } from 'next/navigation';
import { isGitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import {
  describeGitHubCloudFailure,
  gitHubCloudJson,
  gitHubCloudNotFoundResponse,
  GITHUB_CLOUD_INTERNAL_ERROR_CODE,
  GITHUB_CLOUD_INTERNAL_ERROR_COPY,
  type GitHubCloudRouteContext,
} from '@/lib/github/cloud-connection-route';
import { INSTRUMENTED_ERROR_CODE_HEADER } from '@/lib/observability/instrumented-route';
import { getRequestLog } from '@/lib/observability/request-context';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import { CloudNotFoundError } from './cloud-errors';
import { isCloudRepositoryError } from './cloud-repository-errors';
import { cloudRepositoryErrorResponse } from './cloud-repository-responses';
import { isCloudRepositoryWorkspaceError } from './cloud-repository-workspace-error';
import { CloudAccountProvisioningError } from './cloud-service';

/** The body of the sanitized 500 on repository routes. */
export const CLOUD_REPOSITORY_INTERNAL_ERROR_BODY = {
  error: {
    code: GITHUB_CLOUD_INTERNAL_ERROR_CODE,
    message: GITHUB_CLOUD_INTERNAL_ERROR_COPY,
  },
} as const;

function codedResponse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return gitHubCloudJson(
    { error: { code, message } },
    {
      status,
      headers: { ...headers, [INSTRUMENTED_ERROR_CODE_HEADER]: code },
    },
  );
}

/** The response for anything a repository route's work threw. */
export function cloudRepositoryRouteErrorResponse(
  error: unknown,
  context: GitHubCloudRouteContext,
): Response {
  unstable_rethrow(error);
  if (isCloudRepositoryWorkspaceError(error)) {
    return cloudRepositoryErrorResponse(error.error, {
      workspaceId: error.workspaceId,
    });
  }
  if (isCloudRepositoryError(error) || isGitHubCloudConnectionError(error)) {
    return cloudRepositoryErrorResponse(error);
  }
  if (error instanceof CloudNotFoundError) return gitHubCloudNotFoundResponse();
  if (error instanceof CloudAccountProvisioningError) {
    // Another request is still provisioning this user's Core tenancy:
    // retryable and imminent, as on the Cowork create path.
    return codedResponse(503, error.code, error.message, {
      'Retry-After': String(error.retryAfterSeconds),
    });
  }
  if (error instanceof WorkOwnerRefusedError) {
    return codedResponse(error.status, error.code, error.message);
  }
  if (classifyDatabaseRequestError(error) !== undefined) throw error;
  getRequestLog().error('cloud_repository.route_failed', {
    endpoint: context.endpoint,
    method: context.method,
    ...describeGitHubCloudFailure(error),
  });
  return gitHubCloudJson(CLOUD_REPOSITORY_INTERNAL_ERROR_BODY, {
    status: 500,
    headers: {
      [INSTRUMENTED_ERROR_CODE_HEADER]: GITHUB_CLOUD_INTERNAL_ERROR_CODE,
    },
  });
}
