import { v1Route } from '@/lib/observability/api-route';
import { handleOrgTranscriptExportDelete } from '@/lib/org-transcripts/routes';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string; exportId: string }> },
): Promise<Response> => {
  const p = await params;
  return handleOrgTranscriptExportDelete(request, p.orgId, p.exportId);
};
const name = 'settings/organization/[orgId]/transcripts/exports/[exportId]';
export const DELETE = v1Route(name, handler);
