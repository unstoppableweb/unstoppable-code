import { VISIBLE_ORGANIZATION_WHERE } from '@/lib/teams/personal-organization';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  toOrganizationApiItem,
  type OrganizationApiItem,
} from '@/lib/canopy-entities';
import { requireBrandForRoute } from '@/lib/brand';
import {
  organizationBotModes,
  type OrganizationBotModes,
} from '@/lib/teams/organization-bot-modes';
import { loadOrganizationRolesForUser } from '@/lib/teams/organization-roles';
import { v1Route } from '@/lib/observability/api-route';
import { prisma } from '@/lib/prisma';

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

interface OrganizationsListQuery {
  q?: string;
  limit: number;
}

function parseListQuery(searchParams: URLSearchParams): OrganizationsListQuery {
  const q = searchParams.get('q')?.trim();
  return {
    limit: parseLimit(searchParams.get('limit')),
    q: q || undefined,
  };
}

type OrganizationsListItem = OrganizationApiItem & OrganizationBotModes;

export interface OrganizationsListResponse {
  data: OrganizationsListItem[];
}

export const GET = v1Route(
  '[brandNamespace]/organizations',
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

    let query: OrganizationsListQuery;
    try {
      query = parseListQuery(new URL(request.url).searchParams);
    } catch (error) {
      return jsonError(
        400,
        error instanceof Error ? error.message : 'Invalid query parameters',
      );
    }

    if (
      authResult.user.organizationIds.every(
        (id) => id === authResult.user.personalOrganizationId,
      )
    ) {
      return Response.json({ data: [] } satisfies OrganizationsListResponse);
    }

    const organizations = await prisma.organization.findMany({
      where: {
        AND: [
          VISIBLE_ORGANIZATION_WHERE,
          { id: { in: authResult.user.organizationIds } },
          ...(query.q
            ? [{ name: { contains: query.q, mode: 'insensitive' as const } }]
            : []),
        ],
      },
      include: {
        _count: { select: { users: true } },
        config: { select: { botDefaultMode: true, botMaxMode: true } },
      },
      orderBy: [{ name: 'asc' }, { externalId: 'asc' }],
      take: query.limit,
    });

    const roles = await loadOrganizationRolesForUser(
      authResult.user.id,
      organizations.map((organization) => organization.id),
    );

    const responseBody: OrganizationsListResponse = {
      data: organizations.map(({ config, ...organization }) => ({
        ...toOrganizationApiItem(
          organization,
          roles.get(organization.id) ?? null,
        ),
        memberCount: organization._count.users,
        ...organizationBotModes(config),
      })),
    };

    return Response.json(responseBody);
  },
);
