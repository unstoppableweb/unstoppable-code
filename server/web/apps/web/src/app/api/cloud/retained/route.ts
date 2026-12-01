import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudRetained } from '@/lib/cloud/read-responses/retained';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = cloudRoute('retained', respondCloudRetained);
