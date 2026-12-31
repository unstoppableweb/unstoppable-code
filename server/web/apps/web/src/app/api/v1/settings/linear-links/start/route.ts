import { handleLinearLinkStart } from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const POST = v1Route(
  'settings/linear-links/start',
  handleLinearLinkStart,
);
