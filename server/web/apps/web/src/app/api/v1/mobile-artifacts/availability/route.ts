import { v1Route } from '@/lib/observability/api-route';
import { handlePhoneArtifactsAvailability } from '@/lib/shared-artifacts/phone-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = v1Route(
  'mobile-artifacts/availability',
  async (request: Request): Promise<Response> =>
    handlePhoneArtifactsAvailability(request),
);
