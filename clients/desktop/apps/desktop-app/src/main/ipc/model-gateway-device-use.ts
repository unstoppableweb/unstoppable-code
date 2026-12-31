import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import {
  onModelGatewayDeviceUseDrift,
  readModelGatewayDeviceOptOutsStrict,
  setModelGatewayUsedOnThisComputer,
} from '../canopy-runtime/electron-daemon-model-gateway-device-use-access';
import { refreshLocalModelGatewayPolicy } from '../services/org-enforced-settings';
import { registerIpcHandler } from './register';

function parseSetInput(
  input: unknown,
): { organizationId: string; used: boolean } | null {
  if (
    typeof input !== 'object' ||
    input === null ||
    !('organizationId' in input) ||
    !('used' in input) ||
    typeof input.used !== 'boolean'
  )
    return null;
  const organizationId = normalizeUuid(input.organizationId);
  return organizationId ? { organizationId, used: input.used } : null;
}

export function registerModelGatewayDeviceUseHandlers(): void {
  onModelGatewayDeviceUseDrift(() => {
    void refreshLocalModelGatewayPolicy().catch(() => undefined);
  });

  registerIpcHandler(
    IPC_CHANNELS.modelGatewayDeviceUseRead,
    async (): Promise<string[]> => [
      ...(await readModelGatewayDeviceOptOutsStrict()),
    ],
  );

  registerIpcHandler(
    IPC_CHANNELS.modelGatewayDeviceUseSet,
    async (_event, input: unknown): Promise<void> => {
      const parsed = parseSetInput(input);
      if (!parsed) throw new Error('Invalid AI gateway choice');
      if (
        await setModelGatewayUsedOnThisComputer(
          parsed.organizationId,
          parsed.used,
        )
      )
        await refreshLocalModelGatewayPolicy();
    },
  );
}
