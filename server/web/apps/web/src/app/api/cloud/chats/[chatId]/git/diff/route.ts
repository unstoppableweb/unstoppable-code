import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { parseCloudSessionGitQuery } from '@/lib/cloud/cloud-session-git-query';
import { readCloudSessionGitDiff } from '@/lib/cloud/cloud-session-git';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * One path's patch in a chat's repository worktree for one scope
 * (REG-3024). Read-only and never waking; absent while this deployment does
 * not offer Cloud Git.
 */
export const GET = cloudRoute(
  'chats/[chatId]/git/diff',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    if (!isCloudGitEnabled()) {
      return jsonError(404, 'not found');
    }
    const { chatId } = await context.params;
    const query = parseCloudSessionGitQuery(new URL(request.url), 'diff');
    if (!query.ok) {
      return Response.json(query.body, { status: query.status });
    }
    const { scope, repoId, path } = query.value;
    if (path === undefined) return jsonError(400, 'path is required');
    const result = await readCloudSessionGitDiff({
      userId: auth.user.id,
      chatId,
      scope,
      path,
      ...(repoId === undefined ? {} : { repoId }),
    });
    return result.ok
      ? Response.json(result.value)
      : Response.json(result.body, { status: result.status });
  },
);
