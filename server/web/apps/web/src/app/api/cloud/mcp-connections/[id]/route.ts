import { cloudRoute } from '@/lib/observability/api-route';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = cloudRoute(
  'mcp-connections/[id]',
  connectionRoute('get', false),
);
export const DELETE = cloudRoute(
  'mcp-connections/[id]',
  connectionRoute('disconnect', false),
);
export const PATCH = cloudRoute(
  'mcp-connections/[id]',
  connectionRoute('update', false),
);
