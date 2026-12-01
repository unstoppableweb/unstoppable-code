import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import type { OrganizationTeamApiItem } from '@/lib/canopy-entities';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import {
  listTeamsForMembership,
  type TeamsListQuery,
} from '@/lib/teams/team-list-service';

const DEFAULT_LIMIT = 50;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function parseLimit(value: string | null): number {
  if (value == null || value === '') {
    return DEFAULT_LIMIT;
  }

  if (!/^\d+$/.test(value)) {
    throw new Error(
      `limit must be an integer between ${MIN_LIMIT} and ${MAX_LIMIT}`,
    );
  }

  const limit = Number.parseInt(value, 10);

  if (!Number.isInteger(limit) || limit < MIN_LIMIT || limit > MAX_LIMIT) {
    throw new Error(
      `limit must be an integer between ${MIN_LIMIT} and ${MAX_LIMIT}`,
    );
  }

  return limit;
}

function parseListQuery(searchParams: URLSearchParams): TeamsListQuery {
  const q = searchParams.get('q')?.trim();
  return {
    limit: parseLimit(searchParams.get('limit')),
    id: searchParams.get('id')?.trim() || undefined,
    q: q || undefined,
  };
}

export interface TeamsListResponse {
  data: OrganizationTeamApiItem[];
}

export const GET = v1Route(
  '[brandNamespace]/teams',
  async (
    request: Request,
    context: { params: Promise<{ brandNamespace: string }> },
  ): Promise<Response> => {
    const brand = await requireBrandForRoute(request, context.params);
    if (brand instanceof Response) return brand;

    const authResult = await getCurrentCanopyApiUser(request);

    if (!authResult.ok) {
      return jsonError(authResult.status, authResult.error);
    }

    let query: TeamsListQuery;
    try {
      query = parseListQuery(new URL(request.url).searchParams);
    } catch (error) {
      return jsonError(
        400,
        error instanceof Error ? error.message : 'Invalid query parameters',
      );
    }

    const responseBody: TeamsListResponse = {
      data: await listTeamsForMembership(
        authResult.user.organizationTeamIds,
        query,
      ),
    };

    return Response.json(responseBody);
  },
);
