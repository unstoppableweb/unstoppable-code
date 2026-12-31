export type TrackedWorkspaceErrorCode =
  | 'creation_key_conflict'
  | 'creation_retired'
  | 'creation_unconfirmed'
  | 'stale_selection'
  | 'name_conflict'
  | 'not_found'
  | 'forbidden'
  | 'invalid_request'
  | 'conflict'
  | 'member_project_limit'
  | 'repository_project_exists'
  | 'member_project_exists'
  | 'share_confirmation_required'
  | 'not_restorable'
  | 'catalog_limit'
  | 'personal_catalog_removed'
  | 'personal_catalog_device_collision'
  | 'personal_catalog_stale_installation'
  | 'not_converted'
  | 'not_personal'
  | 'repository_mismatch'
  | 'scope_prohibited'
  | 'source_project_conflict'
  | 'body_unreadable'
  | 'project_redirected'
  | 'manifest_read_only'
  | 'invalid_cursor';

export class TrackedWorkspaceServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: TrackedWorkspaceErrorCode,
    public readonly reason?: string,
  ) {
    super(message);
    this.name = 'TrackedWorkspaceServiceError';
  }
}

export function trackedWorkspaceNotFound(): TrackedWorkspaceServiceError {
  return new TrackedWorkspaceServiceError(
    404,
    'Project not found',
    'not_found',
  );
}

export class ProjectRedirectedError extends TrackedWorkspaceServiceError {
  constructor(public readonly projectId: string) {
    super(409, 'This project moved; use its new ID', 'project_redirected');
    this.name = 'ProjectRedirectedError';
  }
}
