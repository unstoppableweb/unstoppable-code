import {
  CLOUD_SESSION_GIT_SCOPES,
  type CloudSessionGitScope,
} from '@canopy/protocol/cloud-session';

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
