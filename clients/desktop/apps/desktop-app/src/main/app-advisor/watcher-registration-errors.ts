export class WatcherRegistrationRollbackError extends Error {
  constructor(
    readonly code:
      | 'watcher_registration_rollback_not_owned'
      | 'watcher_registration_rollback_failed',
  ) {
    super('Watcher registration could not be rolled back.');
    this.name = 'WatcherRegistrationRollbackError';
  }
}
