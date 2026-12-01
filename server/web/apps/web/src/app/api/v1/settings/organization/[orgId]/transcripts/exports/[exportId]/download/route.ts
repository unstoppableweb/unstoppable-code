import { v1Route } from '@/lib/observability/api-route';
import { handleOrgTranscriptExportDownload } from '@/lib/org-transcripts/routes';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string; exportId: string }> },
): Promise<Response> => {
  const p = await params;
  return handleOrgTranscriptExportDownload(request, p.orgId, p.exportId);
};
const name =
  'settings/organization/[orgId]/transcripts/exports/[exportId]/download';
export const GET = v1Route(name, handler);
