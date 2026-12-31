import { listPipelines } from '@/lib/pipelines/pipeline-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

export function respondSharedPipelines(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, (user) => {
    const searchParams = new URL(request.url).searchParams;
    if (searchParams.get('createdBy')?.trim() === 'anyone')
      searchParams.delete('createdBy');
    return listPipelines(user, searchParams);
  });
}
