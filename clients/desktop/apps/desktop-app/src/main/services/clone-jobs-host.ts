import {
  runCloneJobInDaemon,
  shutdownDaemonCloneJobs,
  type RunCloneJobInput,
} from '../lib/daemon-clone-jobs-route';
import { stopUntrackedWorkspaceClones } from '../lib/workspace-service';
import type { CloneJobContext } from './clone-jobs';

export interface CloneJobsHost {
  run<T extends { id: string; name: string }>(
    input: RunCloneJobInput,
    work: (context: CloneJobContext) => Promise<T>,
  ): Promise<T>;
}

const cloneJobsHost: CloneJobsHost = {
  run: runCloneJobInDaemon,
};

export function getCloneJobs(): CloneJobsHost {
  return cloneJobsHost;
}

/**
 * Stop in-flight clones before quit. Clone jobs also remove their partial
 * checkouts; clones without a job keep theirs for launch recovery.
 */
export async function shutdownCloneJobs(): Promise<void> {
  stopUntrackedWorkspaceClones();
  await shutdownDaemonCloneJobs();
}
