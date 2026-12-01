import { v1Route } from '@/lib/observability/api-route';
import { handleOrgTranscriptExportEstimate } from '@/lib/org-transcripts/routes';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => {
  const p = await params;
  return handleOrgTranscriptExportEstimate(request, p.orgId);
};
const name = 'settings/organization/[orgId]/transcripts/exports/estimate';
export const GET = v1Route(name, handler);
