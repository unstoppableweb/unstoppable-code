import { listWorkspaceTemplateShares } from '@/lib/workspace-templates/workspace-template-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

export function respondSharedProjectTemplates(
  request: Request,
): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, (user) =>
    listWorkspaceTemplateShares(user, new URL(request.url).searchParams),
  );
}
