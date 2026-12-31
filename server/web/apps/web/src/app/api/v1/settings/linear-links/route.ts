import { handleLinearLinksRead } from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const GET = v1Route('settings/linear-links', handleLinearLinksRead);
