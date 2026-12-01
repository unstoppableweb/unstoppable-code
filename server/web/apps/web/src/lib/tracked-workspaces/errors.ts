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
  // Converted-project activity transfer (CAN-3418).
  | 'not_converted'
  | 'not_personal'
  | 'repository_mismatch'
  | 'scope_prohibited'
  | 'source_project_conflict'
  | 'body_unreadable'
  // Cloud project identity (CAN-5189).
  | 'project_redirected'
  | 'manifest_read_only'
  | 'invalid_cursor';

/**
 * Typed error for the tracked-workspace service. Routes map `status` and
 * `message` onto the response; `code` is the machine-readable discriminator.
 * `reason`, when set, names the cause of a refusal one code covers, such as
 * a claim's `conflict` (`ORG_PROJECT_CLAIM_CONFLICT_REASONS`).
 * Missing and inaccessible definitions both surface as 404 `not_found` so an
 * id probe learns nothing (plan chapter 02).
 */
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

/**
 * A project ID that now redirects (CAN-5189): a merged duplicate, or a
 * Personal project that moved into an organization. The 409 body names the
 * project to bind instead (`CloudProjectRedirect`).
 */
export class ProjectRedirectedError extends TrackedWorkspaceServiceError {
  constructor(public readonly projectId: string) {
    super(409, 'This project moved; use its new ID', 'project_redirected');
    this.name = 'ProjectRedirectedError';
  }
}
