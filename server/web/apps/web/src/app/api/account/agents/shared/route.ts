import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedAgents } from '@/lib/remote-control/read-responses/marketplace/shared-agents';

export const dynamic = 'force-dynamic';
export const GET = accountRoute('account/agents/shared', respondSharedAgents);
