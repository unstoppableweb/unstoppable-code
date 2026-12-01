import {
  startTranscriptLinkAccess,
  withFeedTranscriptLinks,
} from '@/lib/org-transcripts/entry-points';
import { accountRoute } from '@/lib/observability/api-route';
import { FEED_ITEM_TYPES, type FeedItemType } from '@canopy/protocol';
import { getCurrentSessionUser } from '@/lib/session-user';
import { teamErrorResponse } from '@/lib/teams/route-support';
import { resolveFeedScope } from '@/lib/feed/feed-scope';
import {
  getTeamActivityFeed,
  resolveActorInternalId,
} from '@/lib/feed/feed-service';
import type { FeedFilters } from '@/lib/feed/feed-types';

interface RouteContext {
  params: Promise<{ orgId: string }>;
}

function parseLimit(raw: string | null): number | undefined {
  if (raw === null) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const KNOWN_FEED_ITEM_TYPES: ReadonlySet<string> = new Set<string>(
  FEED_ITEM_TYPES,
);

function isFeedItemType(value: string): value is FeedItemType {
  return KNOWN_FEED_ITEM_TYPES.has(value);
}

/**
 * Parse the `types` CSV into a validated set. Unknown tokens are ignored;
 * undefined/empty yields undefined so the query includes every type.
 */
function parseTypes(raw: string | null): Set<FeedItemType> | undefined {
  if (raw === null) {
    return undefined;
  }
  const set = new Set<FeedItemType>();
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (isFeedItemType(trimmed)) {
      set.add(trimmed);
    }
  }
  return set.size > 0 ? set : undefined;
}

function parseQuery(raw: string | null): string | undefined {
  if (raw === null) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const GET = accountRoute(
  'organizations/[orgId]/feed',
  async (request: Request, { params }: RouteContext): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }
    const { orgId } = await params;
    // Overlaps the feed work; used only to decide whether to attach links.
    const linkAccess = startTranscriptLinkAccess(authResult.user.id, orgId);
    const url = new URL(request.url);
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const teamId = url.searchParams.get('teamId');
    const limit = parseLimit(url.searchParams.get('limit'));
    const types = parseTypes(url.searchParams.get('types'));
    const q = parseQuery(url.searchParams.get('q'));
    const actorIdParam = url.searchParams.get('actorId');

    try {
      const scope = await resolveFeedScope(authResult.user.id, orgId, teamId);
      if (
        scope.kind === 'owner' &&
        scope.ownerType === 'USER' &&
        actorIdParam
      ) {
        return Response.json(
          { error: 'Personal timeline does not support member filters' },
          { status: 400 },
        );
      }
      let actorInternalId: number | undefined;
      if (actorIdParam) {
        const resolvedActorId = await resolveActorInternalId(actorIdParam);
        if (resolvedActorId === null) {
          return Response.json({ items: [], nextCursor: null });
        }
        actorInternalId = resolvedActorId;
      }
      const filters: FeedFilters = { types, q, actorInternalId };
      const page = await getTeamActivityFeed(scope, { cursor, limit, filters });
      // Viewer-specific, so applied after the shared hydration.
      return Response.json({
        ...page,
        items: await withFeedTranscriptLinks(linkAccess, page.items),
      });
    } catch (error) {
      return teamErrorResponse(error);
    }
  },
);
