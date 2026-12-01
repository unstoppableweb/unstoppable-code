import { v1Route } from '@/lib/observability/api-route';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = v1Route(
  'mcp-connections/[id]',
  connectionRoute('get', true),
);
export const DELETE = v1Route(
  'mcp-connections/[id]',
  connectionRoute('disconnect', true),
);
export const PATCH = v1Route(
  'mcp-connections/[id]',
  connectionRoute('update', true),
);
