import { v1Route } from '@/lib/observability/api-route';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = v1Route(
  'mcp-connections/[id]/abandon',
  connectionRoute('abandon', true),
);
