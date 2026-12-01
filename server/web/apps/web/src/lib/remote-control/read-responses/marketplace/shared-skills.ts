import { listSharedSkills } from '@/lib/skills/skill-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

/**
 * `GET /api/account/skills/shared`. The route handler and the server-rendered first
 * screen share this responder, so the read has one authorization path and one
 * reader.
 */
export function respondSharedSkills(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, 'skill', (user) =>
    listSharedSkills(user, new URL(request.url).searchParams),
  );
}
