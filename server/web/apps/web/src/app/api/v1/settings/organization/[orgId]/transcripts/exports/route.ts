import { v1Route } from '@/lib/observability/api-route';
import { handleOrgTranscriptExports } from '@/lib/org-transcripts/routes';

export const dynamic = 'force-dynamic';
const handler = async (
  request: Request,
  { params }: { params: Promise<{ orgId: string }> },
): Promise<Response> => {
  const p = await params;
  return handleOrgTranscriptExports(request, p.orgId);
};
const name = 'settings/organization/[orgId]/transcripts/exports';
export const GET = v1Route(name, handler);
export const POST = v1Route(name, handler);
