/**
 * Watcher registration errors live in this dependency-free module so a class
 * binding never sits in `watchers.ts`, whose import graph is circular
 * (watchers -> auto-archive -> ... -> hook-watcher-events -> watchers). An
 * exported class there is uninitialized while that cycle evaluates.
 */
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
