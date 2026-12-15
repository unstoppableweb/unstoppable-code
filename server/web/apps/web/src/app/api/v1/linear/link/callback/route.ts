import { handleLinearLinkCallback } from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Linear's redirect after Linear sign-in (CAN-10227). Links the Linear user to
 * the signed-in account that started the link and to its computer, then
 * sends the browser (303) to Settings → Connections with `?linear=<outcome>`.
 * Signed out, it sends the browser to sign in and back first.
 */
export const GET = v1Route('linear/link/callback', handleLinearLinkCallback);
