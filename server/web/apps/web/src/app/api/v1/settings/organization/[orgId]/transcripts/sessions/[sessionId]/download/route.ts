import { v1Route } from '@/lib/observability/api-route';
import { handleOrgTranscriptSessionDownload } from '@/lib/org-transcripts/routes';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string; sessionId: string }> },
): Promise<Response> => {
  const p = await params;
  return handleOrgTranscriptSessionDownload(request, p.orgId, p.sessionId);
};
const name =
  'settings/organization/[orgId]/transcripts/sessions/[sessionId]/download';
export const GET = v1Route(name, handler);
