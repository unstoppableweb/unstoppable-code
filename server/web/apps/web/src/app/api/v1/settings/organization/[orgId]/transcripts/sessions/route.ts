import { v1Route } from '@/lib/observability/api-route';
import { handleOrgTranscriptSessions } from '@/lib/org-transcripts/routes';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => {
  const p = await params;
  return handleOrgTranscriptSessions(request, p.orgId);
};
const name = 'settings/organization/[orgId]/transcripts/sessions';
export const GET = v1Route(name, handler);
