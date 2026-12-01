// The shared handler of `/api/cloud/chats/[chatId]/git/{commit,push,pull}`
// (REG-3025). Server-only. Gates as `cloudPullRequestRoute`; answers
// `{ pending, view }`, with the fresh PR view after a settled action. A view
// that cannot be read (a GitHub rate limit, say) does not fail the action
// that already happened: `view` is then null and the next refresh fills in.
// In a multi-repository worktree it acts on the repository `repoId` names
// (REG-3023).
import {
  cloudPullRequestRoute,
  type RouteContext,
} from './cloud-pull-request-route';
import {
  cloudGitActionBodySchema,
  cloudGitCommitBodySchema,
} from './cloud-pull-request-schemas';
import { withCloudPullRequestMutationResult } from './cloud-pull-request-projection';
import { refreshCloudPullRequest } from './cloud-pull-requests';
import {
  runCloudGitAction,
  type CloudGitActionKind,
} from './cloud-worktree-git-actions';

export function cloudGitActionRoute(
  kind: CloudGitActionKind,
): (request: Request, context: RouteContext) => Promise<Response> {
  return cloudPullRequestRoute(
    `git/${kind}`,
    kind === 'commit' ? cloudGitCommitBodySchema : cloudGitActionBodySchema,
    async (target, body) => {
      const result = await runCloudGitAction(kind, target, body);
      if (result.status === 'pending') {
        return { pending: true, operationId: result.operationId, view: null };
      }
      const view = await refreshCloudPullRequest(target).catch(
        (): null => null,
      );
      return withCloudPullRequestMutationResult(target, {
        pending: false,
        view,
      });
    },
  );
}
