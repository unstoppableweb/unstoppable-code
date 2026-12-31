import { handleLinearLinkRemove } from '@/lib/linear-app/link/http';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

export const DELETE = v1Route(
  'settings/linear-links/[linkId]',
  async (
    request: Request,
    { params }: { params: Promise<{ linkId: string }> },
  ): Promise<Response> =>
    handleLinearLinkRemove(request, (await params).linkId),
);
