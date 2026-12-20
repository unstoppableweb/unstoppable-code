import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import {
  onModelGatewayDeviceUseDrift,
  readModelGatewayDeviceOptOutsStrict,
  setModelGatewayUsedOnThisComputer,
  type ModelGatewayDeviceUseRoute,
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

export interface RegisterModelGatewayDeviceUseHandlersOptions {
  readonly route?: ModelGatewayDeviceUseRoute;
  readonly refreshPolicy?: () => Promise<unknown>;
}

/** "Use on this computer" for the Personal AI gateway (CAN-7644 / CAN-9913). */
export function registerModelGatewayDeviceUseHandlers(
  options: RegisterModelGatewayDeviceUseHandlersOptions = {},
): void {
  const route = options.route;
  const refreshPolicy =
    options.refreshPolicy ??
    ((): Promise<unknown> => refreshLocalModelGatewayPolicy());
  // A save that committed after its reply was lost reaches policy on the next
  // daemon read that finds it.
  onModelGatewayDeviceUseDrift(() => {
    void refreshPolicy().catch(() => undefined);
  });

  registerIpcHandler(
    IPC_CHANNELS.modelGatewayDeviceUseRead,
    async (): Promise<string[]> => [
      ...(await readModelGatewayDeviceOptOutsStrict(route)),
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
          route,
        )
      )
        await refreshPolicy();
    },
  );
}
