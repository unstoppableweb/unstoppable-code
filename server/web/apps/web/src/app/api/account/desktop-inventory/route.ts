import { respondBrowserDesktopInventory } from '@/lib/desktop-inventory/read-responses/browser-inventory';
import { accountRoute } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
export const GET = accountRoute(
  'account/desktop-inventory',
  respondBrowserDesktopInventory,
);
