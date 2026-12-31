import { loadWorktreeSubagentRoots } from '@/lib/cloud/cloud-agent-task-reads';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

export const GET = cloudRoute(
  'worktrees/[worktreeId]/subagent-roots',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    const result = await loadWorktreeSubagentRoots(auth.user.id, worktreeId);
    if (result === null) return jsonError(404, 'worktree not found');
    return Response.json(result);
  },
);
