import { listPipelines } from '@/lib/pipelines/pipeline-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

/**
 * `GET /api/account/pipelines/shared`. The route handler and the server-rendered first
 * screen share this responder, so the read has one authorization path and one
 * reader.
 */
export function respondSharedPipelines(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, 'pipeline', (user) => {
    const searchParams = new URL(request.url).searchParams;
    // The pipeline bearer API also supports explicit member queries. Account
    // Marketplace reads expose only the viewer-derived ownership facet.
    if (searchParams.get('createdBy')?.trim() === 'anyone')
      searchParams.delete('createdBy');
    return listPipelines(user, searchParams);
  });
}
