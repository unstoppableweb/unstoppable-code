import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedProjectTemplates } from '@/lib/remote-control/read-responses/marketplace/shared-project-templates';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/project-templates/shared',
  respondSharedProjectTemplates,
);
