import {
  cloudWorktreeJson,
  cloudWorktreeNotFoundResponse,
  cloudWorktreeRouteErrorResponse,
  cloudWorktreeRequestInvalidResponse,
  readCloudWorktreeBody,
} from '@/lib/cloud/cloud-worktree-route';
import { runCloudWorktreeSetup } from '@/lib/cloud/cloud-worktrees';
import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser } from '@/lib/session-user';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface RouteContext {
  params: Promise<{ worktreeId: string }>;
}

/** Run a stored setup command on an owned worktree repository. */
export const POST = cloudRoute(
  'worktrees/[worktreeId]/setup',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
    if (!auth.ok) return auth.response;
    const { worktreeId } = await context.params;
    if (!isUuid(worktreeId)) return cloudWorktreeNotFoundResponse();
    const body = await readCloudWorktreeBody(request);
    if (!body.ok) return body.response;
    const repositoryId = body.body.repositoryId;
    if (
      Object.keys(body.body).some((key) => key !== 'repositoryId') ||
      (repositoryId !== undefined &&
        (typeof repositoryId !== 'string' || !isUuid(repositoryId)))
    )
      return cloudWorktreeRequestInvalidResponse();
    try {
      const worktree = await runCloudWorktreeSetup(
        auth.user.id,
        canonicalizeUuid(worktreeId),
        repositoryId === undefined ? undefined : canonicalizeUuid(repositoryId),
      );
      const setup =
        repositoryId === undefined
          ? worktree.setup
          : worktree.repositories.find(
              (repository) =>
                repository.externalId === canonicalizeUuid(repositoryId),
            )?.setup;
      return cloudWorktreeJson({
        worktree,
        pending: ['pending', 'running', 'stopping'].includes(
          setup?.status ?? '',
        ),
      });
    } catch (error) {
      return cloudWorktreeRouteErrorResponse(error);
    }
  },
);
