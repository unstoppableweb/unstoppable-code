import { v1Route } from '@/lib/observability/api-route';
import { publishResponse } from '@/lib/plugin-marketplaces/desktop-plugin-routes';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const POST = v1Route(
  'plugin-marketplaces/desktop/plugins',
  publishResponse,
);
