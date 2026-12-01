import { cloudRoute } from '@/lib/observability/api-route';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const PATCH = cloudRoute(
  'mcp-connections/[id]/tools',
  connectionRoute('tools', false),
);
export const GET = cloudRoute(
  'mcp-connections/[id]/tools',
  connectionRoute('listTools', false),
);
