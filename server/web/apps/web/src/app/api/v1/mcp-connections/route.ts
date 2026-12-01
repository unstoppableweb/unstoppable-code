import { v1Route } from '@/lib/observability/api-route';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = v1Route('mcp-connections', connectionRoute('list', true));
export const POST = v1Route('mcp-connections', connectionRoute('start', true));
