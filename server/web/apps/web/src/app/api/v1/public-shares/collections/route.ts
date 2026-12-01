import { v1Route } from '@/lib/observability/api-route';
import { listPublicCollectionShareDirectory } from '@/lib/public-share-directory';

const CACHE_HEADERS = {
  'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=3600',
};

export const GET = v1Route(
  'public-shares/collections',
  async (request: Request): Promise<Response> => {
    const searchParams = new URL(request.url).searchParams;
    const page = Number(searchParams.get('page') ?? '1');
    const sort = searchParams.get('sort');
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      (sort !== null && sort !== 'recent' && sort !== 'popular')
    ) {
      return Response.json(
        { error: 'Invalid collection directory query' },
        { status: 400 },
      );
    }
    return Response.json(
      await listPublicCollectionShareDirectory({
        page,
        query: searchParams.get('query') ?? '',
        ...(sort ? { sort } : {}),
      }),
      { headers: CACHE_HEADERS },
    );
  },
);
