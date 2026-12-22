import type { GitCloneProgressUpdate } from '../lib/git-clone-progress';

/** Rejection for a clone the user cancelled or the app stopped. */
export class CloneCancelledError extends Error {
  constructor() {
    super('Clone cancelled');
    this.name = 'CloneCancelledError';
  }
}

/** Handle the clone work uses to report into its job. */
export interface CloneJobContext {
  signal: AbortSignal;
  /**
   * Record the empty checkout directory this clone has reserved, and how to
   * release that reservation once the job has removed the directory.
   */
  setDestination: (
    path: string,
    releaseRemovedDestination?: () => Promise<void>,
  ) => void;
  progress: (update: GitCloneProgressUpdate) => void;
  /** The checkout is complete; the project is now being added. */
  finishing: () => void;
}
