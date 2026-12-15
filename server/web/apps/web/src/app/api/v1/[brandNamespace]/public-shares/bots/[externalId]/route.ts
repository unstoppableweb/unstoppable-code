import { getPublicBotShare } from '@/lib/bots/bot-service';
import { requireBrandForRoute } from '@/lib/brand';
import { v1Route } from '@/lib/observability/api-route';
import { botReaderVersion } from '@/lib/bots/bot-route';

interface Context {
  params: Promise<{ brandNamespace: string; externalId: string }>;
}

const NO_STORE = { 'Cache-Control': 'private, no-store' };

// Under the brand namespace because every public share kind resolves through
// `publicShareSnapshotApiPath` in `@canopy/protocol`.
export const GET = v1Route(
  '[brandNamespace]/public-shares/bots/[externalId]',
  async (request: Request, { params }: Context): Promise<Response> => {
    const brand = await requireBrandForRoute(request, params);
    if (brand instanceof Response) return brand;

    const { externalId } = await params;
    const share = await getPublicBotShare(
      externalId,
      botReaderVersion(request),
    );
    if (!share) {
      return Response.json(
        { error: 'Share not found' },
        { status: 404, headers: NO_STORE },
      );
    }
    return Response.json(share, { headers: NO_STORE });
  },
);
