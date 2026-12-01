import { publicRoute } from '@/lib/observability/api-route';
import { mcpClientIdMetadataDocumentResponse } from '@/lib/mcp-connections/client-metadata';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = publicRoute(
  'api/mcp-connections/client-metadata/[brand]/desktop',
  async (
    _request: Request,
    context: { params: Promise<{ brand: string }> },
  ): Promise<Response> =>
    mcpClientIdMetadataDocumentResponse(
      'desktop',
      (await context.params).brand,
    ),
);
