import { loadWorktreeSubagentRoots } from '@/lib/cloud/cloud-agent-task-reads';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

/**
 * The Subagents roots of one owned sidebar row (a Cowork task chat id or a
 * repository worktree id): open tabs with their Core task counts, plus
 * closed tabs whose work is still live. `{ available: false }` when agent
 * tasks are off or Core cannot read scoped task summaries.
 */
export const GET = cloudRoute(
  'worktrees/[worktreeId]/subagent-roots',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    const result = await loadWorktreeSubagentRoots(auth.user.id, worktreeId);
    if (result === null) return jsonError(404, 'worktree not found');
    return Response.json(result);
  },
);
