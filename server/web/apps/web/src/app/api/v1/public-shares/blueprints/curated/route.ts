import { listPublicShareDirectory } from '@/lib/public-share-directory';
import { v1Route } from '@/lib/observability/api-route';

const CACHE_HEADERS = {
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=3600',
};

export const GET = v1Route(
  'public-shares/blueprints/curated',
  async (request: Request): Promise<Response> => {
    const searchParams = new URL(request.url).searchParams;
    for (const key of new Set(searchParams.keys())) {
      if (searchParams.getAll(key).length > 1) {
        return Response.json(
          { error: `Query parameter "${key}" may be provided only once.` },
          { status: 400, headers: CACHE_HEADERS },
        );
      }
    }
    const page = await listPublicShareDirectory({
      includeAgents: false,
      curatedBlueprintsOnly: true,
      kind: 'blueprint',
    });
    return Response.json(
      {
        blueprints: page.items.flatMap((item) =>
          item.kind === 'blueprint' &&
          item.curated === true &&
          item.externalId &&
          item.contentHash
            ? [
                {
                  externalId: item.externalId,
                  contentHash: item.contentHash,
                  name: item.name,
                  description: item.description,
                  ...(item.color === undefined ? {} : { color: item.color }),
                },
              ]
            : [],
        ),
      },
      { headers: CACHE_HEADERS },
    );
  },
);
