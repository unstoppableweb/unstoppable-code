import { handleLinearInstallCallback } from '@/lib/linear-app/http';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'linear/install/callback',
  handleLinearInstallCallback,
);
