import { v1Route } from '@/lib/observability/api-route';
import { handlePhoneArtifactContent } from '@/lib/shared-artifacts/phone-routes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ artifactId: string }>;
}

export const GET = v1Route(
  'mobile-artifacts/[artifactId]/content',
  async (request: Request, context: Context): Promise<Response> =>
    handlePhoneArtifactContent(request, (await context.params).artifactId),
);
