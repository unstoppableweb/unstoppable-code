import { accountRoute } from '@/lib/observability/api-route';
import {
  listPublishableArtifacts,
  listPublishedProfileArtifacts,
  searchPublishableArtifacts,
} from '@/lib/profile/profile-artifact-service';
import { serializeProfileArtifactError } from '@/lib/profile/profile-artifact-errors';
import type {
  ListPublishableArtifactsResponse,
  ListPublishedProfileArtifactsResponse,
  SearchPublishableArtifactsResponse,
} from '@/lib/profile/profile-publishing-contracts';
import { getCurrentSessionUser } from '@/app/api/account/api-keys/_lib';

/**
 * Three read modes for the Featured work manager:
 * - `?view=published` — the caller's current profile listings (small set)
 * - `?kind=<k>&q=<query>` — per-kind title search for the Add work picker
 * - no params — legacy full listing (newest-50 per kind with publish state)
 */
export const GET = accountRoute(
  'public-profile/artifacts',
  async (request: Request): Promise<Response> => {
    const authResult = await getCurrentSessionUser(request);
    if (!authResult.ok) {
      return authResult.response;
    }

    const url = new URL(request.url);
    if (url.searchParams.get('view') === 'published') {
      const published = await listPublishedProfileArtifacts(authResult.user.id);
      return Response.json(
        published satisfies ListPublishedProfileArtifactsResponse,
      );
    }

    const kind = url.searchParams.get('kind');
    if (kind !== null) {
      try {
        const results = await searchPublishableArtifacts(
          authResult.user.id,
          kind,
          url.searchParams.get('q') ?? '',
        );
        return Response.json(
          results satisfies SearchPublishableArtifactsResponse,
        );
      } catch (error) {
        const serialized = serializeProfileArtifactError(error);
        if (serialized) {
          return serialized;
        }
        throw error;
      }
    }

    const artifacts = await listPublishableArtifacts(authResult.user.id);
    return Response.json(artifacts satisfies ListPublishableArtifactsResponse);
  },
);
