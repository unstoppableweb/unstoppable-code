import {
  LiveShareError,
  listLiveSharesSharedWithMe,
} from '@/lib/live-share/live-share-service';
import { phoneViewerUser } from '@/lib/live-share/phone-viewer-session';
import { v1Route } from '@/lib/observability/api-route';
import { classifyDatabaseRequestError } from '@/lib/prisma-resilience';

export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'live-share/shared-with-me',
  async (request: Request): Promise<Response> => {
    const user = await phoneViewerUser(request);
    if (user instanceof Response) return user;
    const cursor = new URL(request.url).searchParams.get('cursor');
    try {
      const page = await listLiveSharesSharedWithMe(user, {
        ...(cursor === null ? {} : { cursor }),
      });
      return Response.json(page, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      if (error instanceof LiveShareError && error.kind === 'invalid')
        return Response.json({ error: error.message }, { status: 400 });
      if (
        (error instanceof LiveShareError && error.kind === 'unavailable') ||
        classifyDatabaseRequestError(error) !== undefined
      )
        return Response.json(
          { error: 'Live shares are temporarily unavailable.' },
          { status: 503, headers: { 'retry-after': '5' } },
        );
      throw error;
    }
  },
);
