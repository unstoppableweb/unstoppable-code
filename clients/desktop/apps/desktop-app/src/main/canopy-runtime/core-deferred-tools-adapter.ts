import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { getDaemonDeferredToolsRoute } from './daemon-deferred-tools-route';
import type { DesktopDomainAdapter } from './desktop-runtime';

function rethrowDaemonError(error: unknown): never {
  if (error instanceof CanopyClientError) {
    throw new CanopyOperationError(error.payload);
  }
  throw error;
}

/**
 * `core.agent.deferredTools.search` and `.load` on the desktop dispatcher
 * (CAN-5995 / CAN-9909). Calls route directly to `core-daemon` via
 * `daemon-deferred-tools-route.ts` on macOS, Linux, and Windows with no
 * in-process fallback.
 */
export function createCoreDeferredToolsAdapter(): DesktopDomainAdapter {
  return {
    queries: {
      'core.agent.deferredTools.search': async (params, context) => {
        try {
          return await getDaemonDeferredToolsRoute().search(params, {
            ...(context.signal ? { signal: context.signal } : {}),
          });
        } catch (error) {
          rethrowDaemonError(error);
        }
      },
    },
    instructions: {
      'core.agent.deferredTools.load': async (params, context) => {
        try {
          const idempotencyKey =
            context.metadata.idempotencyKey ?? params._meta.idempotencyKey;
          return await getDaemonDeferredToolsRoute().load(params, {
            metadata: { idempotencyKey },
            ...(context.signal ? { signal: context.signal } : {}),
          });
        } catch (error) {
          rethrowDaemonError(error);
        }
      },
    },
  };
}
