import type { SearchPullRequestsResponse } from '@canopy/desktop-shared/types';
import { normalizePullRequestTitleQuery } from '@canopy/desktop-shared/lib/pull-request-search';
import { validateAbsolutePath } from '../lib/validation';
import {
  searchPullRequestsForIpc,
  type LazyCaller,
} from '../canopy-runtime/github-pull-request-dispatch';

export async function handleSearchPullRequestsRequest(
  request: unknown,
  resolveCaller: LazyCaller,
): Promise<SearchPullRequestsResponse> {
  if (
    !request ||
    typeof request !== 'object' ||
    Array.isArray(request) ||
    !('repoPath' in request) ||
    typeof request.repoPath !== 'string' ||
    !('query' in request) ||
    typeof request.query !== 'string'
  ) {
    throw new Error('Invalid pull request search request.');
  }
  validateAbsolutePath(request.repoPath, 'repoPath');
  normalizePullRequestTitleQuery(request.query);
  return searchPullRequestsForIpc(resolveCaller, {
    repoPath: request.repoPath,
    query: request.query,
  });
}
