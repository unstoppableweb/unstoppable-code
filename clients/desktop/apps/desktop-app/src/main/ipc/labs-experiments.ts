import { BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  labsExperimentChoiceRequestSchema,
  LOCAL_SANDBOX_EXPERIMENT_ID,
} from '@canopy/protocol/experiments';
import type { LabsExperimentsSnapshot } from '@canopy/desktop-shared/lib/labs-experiments';
import { getLabsExperimentsService } from '../services/labs-experiments-runtime';
import { registerIpcHandler } from './register';
import { sendToWebContents } from '../lib/web-contents-send';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';

export function registerLabsExperimentsHandlers(): void {
  const service = getLabsExperimentsService();
  registerIpcHandler(
    IPC_CHANNELS.experimentsGetSnapshot,
    (): LabsExperimentsSnapshot => service.getSnapshot(),
  );
  registerIpcHandler<[unknown], LabsExperimentsSnapshot>(
    IPC_CHANNELS.experimentsSetChoice,
    (event, request): Promise<LabsExperimentsSnapshot> => {
      const choice = labsExperimentChoiceRequestSchema.parse(request);
      if (
        choice.experimentId === LOCAL_SANDBOX_EXPERIMENT_ID &&
        resolveRemoteBridgeSender(event.sender) !== null
      )
        throw new Error('Local sandbox can only be changed on this computer.');
      return service.setChoice(choice);
    },
  );
  service.onSnapshotChanged((snapshot) => {
    for (const window of BrowserWindow.getAllWindows())
      if (!window.isDestroyed())
        sendToWebContents(
          window.webContents,
          IPC_CHANNELS.experimentsSnapshotChanged,
          snapshot,
        );
  });
}
