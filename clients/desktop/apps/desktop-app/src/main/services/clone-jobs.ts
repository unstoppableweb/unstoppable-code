import type { GitCloneProgressUpdate } from '../lib/git-clone-progress';

export class CloneCancelledError extends Error {
  constructor() {
    super('Clone cancelled');
    this.name = 'CloneCancelledError';
  }
}

export interface CloneJobContext {
  signal: AbortSignal;
  setDestination: (
    path: string,
    releaseRemovedDestination?: () => Promise<void>,
  ) => void;
  progress: (update: GitCloneProgressUpdate) => void;
  finishing: () => void;
}
