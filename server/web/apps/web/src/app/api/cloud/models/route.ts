import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudModels } from '@/lib/cloud/read-responses/models';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export type { CloudModelOption } from '@/lib/cloud/model-catalog';

export const GET = cloudRoute('models', respondCloudModels);
