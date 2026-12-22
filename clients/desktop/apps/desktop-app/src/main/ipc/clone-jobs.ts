import {
  IPC_CHANNELS,
  type CloneJobSnapshot,
} from '@canopy/desktop-shared/types';
import {
  backgroundCloneJobInDaemon,
  cancelCloneJobInDaemon,
  dismissCloneJobInDaemon,
  listCloneJobsInDaemon,
} from '../lib/daemon-clone-jobs-route';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';

export function registerCloneJobHandlers(): void {
  registerIpcHandler(
    IPC_CHANNELS.cloneJobsList,
    (): Promise<CloneJobSnapshot[]> => listCloneJobsInDaemon(),
  );

  registerIpcHandler(
    IPC_CHANNELS.cloneJobsBackground,
    (_event, jobId: string): Promise<boolean> => {
      validateId(jobId, 'jobId');
      return backgroundCloneJobInDaemon(jobId);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.cloneJobsCancel,
    async (_event, jobId: string): Promise<void> => {
      validateId(jobId, 'jobId');
      await cancelCloneJobInDaemon(jobId);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.cloneJobsDismiss,
    async (_event, jobId: string): Promise<void> => {
      validateId(jobId, 'jobId');
      await dismissCloneJobInDaemon(jobId);
    },
  );
}
