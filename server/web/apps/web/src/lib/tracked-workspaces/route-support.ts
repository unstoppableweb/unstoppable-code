import { teamErrorResponse } from '@/lib/teams/route-support';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { jsonError } from '@/lib/session-user';
import { TrackedWorkspaceServiceError } from './errors';

export const ORG_PROJECT_SMALL_BODY_MAX_BYTES = 8 * 1024;

export function trackedWorkspaceErrorResponse(error: unknown): Response {
  if (error instanceof TrackedWorkspaceServiceError) {
    return Response.json(
      {
        error: error.message,
        code: error.code,
        ...(error.reason === undefined ? {} : { reason: error.reason }),
      },
      { status: error.status },
    );
  }
  throw error;
}

export function organizationGitHubErrorResponse(error: unknown): Response {
  if (error instanceof TeamServiceError) {
    return teamErrorResponse(error);
  }
  return trackedWorkspaceErrorResponse(error);
}

export interface ListQuery {
  cursor?: string;
  limit?: number;
}

export function parseListQuery(
  searchParams: URLSearchParams,
): { ok: true; value: ListQuery } | { ok: false; response: Response } {
  const value: ListQuery = {};
  const cursor = searchParams.get('cursor');
  if (cursor) {
    value.cursor = cursor;
  }
  const limit = searchParams.get('limit');
  if (limit !== null && limit !== '') {
    if (!/^\d+$/.test(limit)) {
      return {
        ok: false,
        response: jsonError(400, 'limit must be a positive integer'),
      };
    }
    value.limit = Number.parseInt(limit, 10);
  }
  return { ok: true, value };
}
