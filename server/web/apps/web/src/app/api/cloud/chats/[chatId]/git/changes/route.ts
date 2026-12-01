import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { parseCloudSessionGitQuery } from '@/lib/cloud/cloud-session-git-query';
import { readCloudSessionGitChanges } from '@/lib/cloud/cloud-session-git';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

/**
 * The changed files of a chat's repository worktree for one scope
 * (REG-3024): every repository, or the one named by `repoId`. Read-only and
 * never waking; absent while this deployment does not offer Cloud Git.
 */
export const GET = cloudRoute(
  'chats/[chatId]/git/changes',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    if (!isCloudGitEnabled()) {
      return jsonError(404, 'not found');
    }
    const { chatId } = await context.params;
    const query = parseCloudSessionGitQuery(new URL(request.url), 'changes');
    if (!query.ok) {
      return Response.json(query.body, { status: query.status });
    }
    const result = await readCloudSessionGitChanges({
      userId: auth.user.id,
      chatId,
      scope: query.value.scope,
      ...(query.value.repoId === undefined
        ? {}
        : { repoId: query.value.repoId }),
    });
    return result.ok
      ? Response.json(result.value)
      : Response.json(result.body, { status: result.status });
  },
);
