import { accountRoute } from '@/lib/observability/api-route';
import { respondSharedSkills } from '@/lib/remote-control/read-responses/marketplace/shared-skills';

export const dynamic = 'force-dynamic';
export const GET = accountRoute('account/skills/shared', respondSharedSkills);
