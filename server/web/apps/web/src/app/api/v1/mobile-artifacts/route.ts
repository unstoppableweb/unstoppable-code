import { v1Route } from '@/lib/observability/api-route';
import { handlePhoneArtifactList } from '@/lib/shared-artifacts/phone-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'mobile-artifacts',
  async (request: Request): Promise<Response> =>
    handlePhoneArtifactList(request),
);
