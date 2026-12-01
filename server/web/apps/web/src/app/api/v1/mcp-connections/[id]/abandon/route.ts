import { v1Route } from '@/lib/observability/api-route';
import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
/**
 * A failed add-account sign-in's own cleanup (CAN-6226): removes the account
 * it added only while it never connected. A route of its own, so a server
 * that predates it answers 404 instead of reading it as a removal.
 */
export const POST = v1Route(
  'mcp-connections/[id]/abandon',
  connectionRoute('abandon', true),
);
