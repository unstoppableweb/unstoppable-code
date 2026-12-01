import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedPlugins } from '@/lib/remote-control/read-responses/marketplace/shared-plugins';

export const dynamic = 'force-dynamic';
export const GET = accountRoute('account/plugins/shared', respondSharedPlugins);
