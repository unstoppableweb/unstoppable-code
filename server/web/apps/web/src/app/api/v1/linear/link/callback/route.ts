import { handleLinearLinkCallback } from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = v1Route('linear/link/callback', handleLinearLinkCallback);
