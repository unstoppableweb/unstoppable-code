import { v1Route } from '@/lib/observability/api-route';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const PATCH = v1Route(
  'mcp-connections/[id]/tools',
  connectionRoute('tools', true),
);
export const GET = v1Route(
  'mcp-connections/[id]/tools',
  connectionRoute('listTools', true),
);
