import { handleLinearInstallCallback } from '@/lib/linear-app/http';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Linear's redirect after a Linear admin installs the "Unstoppable" app
 * (CAN-10228). Saves the install for the workspace the app token names, then
 * sends the browser (303) to Settings → Connections with `?linear=<outcome>`.
 * Signed out, it sends the browser to sign in and back first.
 */
export const GET = v1Route(
  'linear/install/callback',
  handleLinearInstallCallback,
);
