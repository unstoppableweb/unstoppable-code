import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { jsonError } from '@/lib/session-user';
import { TrackedWorkspaceServiceError } from './errors';

/** Small project mutation bodies (metadata, preference, lifecycle). */
export const ORG_PROJECT_SMALL_BODY_MAX_BYTES = 8 * 1024;

/**
 * Gate an organization project browser route. The org-projects rollout flag
 * gates `growth` (creating definitions, adding grants) and portal
 * member-catalog discovery. Management reads and authorized recovery (detail,
 * own preference, grant removal, archive, delete) pass `growth: false` and
 * stay reachable when the flag is off or LaunchDarkly is unavailable, so
 * disabling the rollout never strands existing definitions (plan chapter 06
 * "Entitlement, feature disablement, and offline"). The denial is a 404: a
 * user outside the rollout must not learn that the routes exist.
 */
export async function requireOrgProjectsApiEnabled(
  user: BrowserFeatureFlagUser,
  options: { growth: boolean } = { growth: true },
): Promise<Response | null> {
  if (!options.growth) {
    return null;
  }
  const enabled = await isCanopyOrgProjectsEnabledForBrowserUser(user);
  return enabled ? null : jsonError(404, 'Not found');
}

/**
 * Map a thrown error onto a response: a `TrackedWorkspaceServiceError` becomes
 * `{ error, code }` (and its `reason`, when set) with its status; anything
 * else is rethrown so Next surfaces a 500 instead of a misleading client
 * error.
 */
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

/**
 * Like {@link trackedWorkspaceErrorResponse}, for routes whose service also
 * reaches the GitHub App: a `TeamServiceError` keeps its typed
 * `{ error, code }` envelope (a missing connection, a GitHub rate limit) so the client can branch on `code`.
 */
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

/** Parse `?cursor=&limit=`; an invalid limit is a 400. */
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
