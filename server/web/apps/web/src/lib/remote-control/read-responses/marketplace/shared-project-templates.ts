import { listWorkspaceTemplateShares } from '@/lib/workspace-templates/workspace-template-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

/**
 * `GET /api/account/project-templates/shared`. The route handler and the server-rendered first
 * screen share this responder, so the read has one authorization path and one
 * reader.
 */
export function respondSharedProjectTemplates(
  request: Request,
): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, 'project-template', (user) =>
    listWorkspaceTemplateShares(user, new URL(request.url).searchParams),
  );
}
