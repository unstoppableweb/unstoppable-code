import { v1Route } from '@/lib/observability/api-route';
import { handleOrgTranscriptAccessEvents } from '@/lib/org-transcripts/routes';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => {
  const p = await params;
  return handleOrgTranscriptAccessEvents(request, p.orgId);
};
const name = 'settings/organization/[orgId]/transcripts/access-events';
export const GET = v1Route(name, handler);
