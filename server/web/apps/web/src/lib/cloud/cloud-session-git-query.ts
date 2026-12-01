// The query of the cloud worktree git read routes (REG-3024). Free of the
// session layer's dependencies so route handlers validate a request before
// any persistence or Core module loads.

import {
  CLOUD_SESSION_GIT_SCOPES,
  type CloudSessionGitScope,
} from '@canopy/protocol/cloud-session';

/** A failed parse: the route's HTTP status and body. */
export interface CloudSessionGitQueryFailure {
  readonly ok: false;
  readonly status: 400;
  readonly body: { readonly error: string };
}

export interface CloudSessionGitQuery {
  readonly scope: CloudSessionGitScope;
  readonly repoId?: string;
  readonly path?: string;
}

function isScope(value: string): value is CloudSessionGitScope {
  return CLOUD_SESSION_GIT_SCOPES.some((scope) => scope === value);
}

/**
 * The read's query. `wake` may only be absent or `false`: these routes never
 * wake, so a request for one is refused rather than silently downgraded.
 */
export function parseCloudSessionGitQuery(
  url: URL,
  kind: 'changes' | 'diff',
):
  | { readonly ok: true; readonly value: CloudSessionGitQuery }
  | CloudSessionGitQueryFailure {
  const params = url.searchParams;
  const wake = params.get('wake');
  if (wake !== null && wake !== 'false') {
    return invalid('git reads never wake the sandbox');
  }
  const scope = params.get('scope');
  if (scope === null || !isScope(scope)) {
    return invalid('scope must be uncommitted, committed or combined');
  }
  const repoId = params.get('repoId');
  if (repoId !== null && repoId.trim() === '') {
    return invalid('invalid repoId');
  }
  const path = params.get('path');
  if (kind === 'diff' && (path === null || path === '')) {
    return invalid('path is required');
  }
  return {
    ok: true,
    value: {
      scope,
      ...(repoId === null ? {} : { repoId }),
      ...(kind === 'diff' && path !== null ? { path } : {}),
    },
  };
}

function invalid(error: string): CloudSessionGitQueryFailure {
  return { ok: false, status: 400, body: { error } };
}
