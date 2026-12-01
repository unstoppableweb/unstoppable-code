import { v1Route } from '@/lib/observability/api-route';
import { desktopConnectionRoute } from '@/lib/mcp-connections/desktop-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = v1Route('mcp-connections/desktop', desktopConnectionRoute);
