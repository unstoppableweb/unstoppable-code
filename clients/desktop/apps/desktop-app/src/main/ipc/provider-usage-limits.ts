import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { UsageLimitsSnapshot } from '@canopy/protocol/provider-usage';
import { RemoteControlProviderUsageLimitsGetPayloadSchema } from '@canopy/protocol/remote-control/shell';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { getUsageLimitsDaemonRoute } from '../agent-providers/daemon-usage-limits-route';
import { registerIpcHandler } from './register';
import type { DesktopIpcCallerResolver } from './file-tree';

interface ProviderUsageLimitsIpcRuntime {
  resolveCaller: DesktopIpcCallerResolver;
}

export function registerProviderUsageLimitsHandlers(
  runtime: ProviderUsageLimitsIpcRuntime,
): void {
  registerIpcHandler<unknown[], UsageLimitsSnapshot>(
    IPC_CHANNELS.providerUsageLimitsGet,
    async (event, ...rawArgs) => {
      if (rawArgs.length !== 1) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message:
            'Provider usage limits requests must contain one empty object.',
          retry: { kind: 'never' },
        });
      }
      const request =
        RemoteControlProviderUsageLimitsGetPayloadSchema.safeParse(rawArgs[0]);
      if (!request.success) {
        throw new CanopyOperationError({
          kind: 'invalid_argument',
          message: 'Provider usage limits requests must be empty.',
          retry: { kind: 'never' },
        });
      }

      runtime.resolveCaller(event);
      return getUsageLimitsDaemonRoute().get();
    },
  );
}
