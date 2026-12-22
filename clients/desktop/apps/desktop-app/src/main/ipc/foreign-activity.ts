import { sendToAllWindows } from '../lib/window-send';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ForeignActivityProjection } from '@canopy/protocol/foreign-activity';
import { getForeignActivityInDaemon } from '../canopy-runtime/daemon-foreign-activity-route';
import { getForeignActivityCarryoverService } from '../services/foreign-activity-carryover-service';
import { registerIpcHandler } from './register';

export function registerForeignActivityHandlers(): void {
  const service = getForeignActivityCarryoverService();
  service.subscribe((projection): void => {
    sendToAllWindows(IPC_CHANNELS.foreignActivityChanged, projection);
  });
  registerIpcHandler<[], ForeignActivityProjection>(
    IPC_CHANNELS.foreignActivityGet,
    async (): Promise<ForeignActivityProjection> => {
      await service.whenIdle();
      return getForeignActivityInDaemon();
    },
  );
}
