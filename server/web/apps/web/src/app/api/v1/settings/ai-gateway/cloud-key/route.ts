import { v1Route } from '@/lib/observability/api-route';
import { handleCloudKey } from '@/lib/model-gateway/cloud-key-handler';

export const dynamic = 'force-dynamic';
const handler = (request: Request): Promise<Response> =>
  handleCloudKey(request, 'personal');
export const GET = v1Route('settings/ai-gateway/cloud-key', handler);
export const PUT = v1Route('settings/ai-gateway/cloud-key', handler);
export const DELETE = v1Route('settings/ai-gateway/cloud-key', handler);
