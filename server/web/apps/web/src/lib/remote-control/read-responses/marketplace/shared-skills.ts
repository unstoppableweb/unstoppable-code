import { listSharedSkills } from '@/lib/skills/skill-service';
import { sharedMarketplaceAccountRoute } from '@/lib/remote-control/shared-marketplace-route';

export function respondSharedSkills(request: Request): Promise<Response> {
  return sharedMarketplaceAccountRoute(request, (user) =>
    listSharedSkills(user, new URL(request.url).searchParams),
  );
}
