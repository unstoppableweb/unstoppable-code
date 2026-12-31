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

/**
 * `provider-usage:limits-get` is served by core-daemon
 * (`worker.agent.usageLimits.get`, CAN-9909) on darwin, linux and win32 from
 * Electron main's passive published snapshot, with no in-process fallback.
 * Resolve the invoking surface for every call before routing.
 */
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

      // Admits only tracked desktop windows and authorized bridge senders.
      runtime.resolveCaller(event);
      return getUsageLimitsDaemonRoute().get();
    },
  );
}
