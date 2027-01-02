export class ProjectsReloadRequiredError extends Error {
  constructor() {
    super('Reload your projects before saving changes.');
    this.name = 'ProjectsReloadRequiredError';
  }
}

export type SidebarItemsInvalidReason =
  | 'duplicate-id'
  | 'external-path'
  | 'repo-path'
  | 'source-repo-path'
  | 'temporary'
  | 'compatibility-symlink';

export class SidebarItemsInvalidError extends Error {
  constructor(
    readonly reason: SidebarItemsInvalidReason,
    message: string,
  ) {
    super(message);
    this.name = 'SidebarItemsInvalidError';
  }
}
