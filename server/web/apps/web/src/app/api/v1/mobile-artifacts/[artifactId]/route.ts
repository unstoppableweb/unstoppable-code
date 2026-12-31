import { v1Route } from '@/lib/observability/api-route';
import { handlePhoneArtifact } from '@/lib/shared-artifacts/phone-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ artifactId: string }>;
}

export const GET = v1Route(
  'mobile-artifacts/[artifactId]',
  async (request: Request, context: Context): Promise<Response> =>
    handlePhoneArtifact(request, (await context.params).artifactId),
);
