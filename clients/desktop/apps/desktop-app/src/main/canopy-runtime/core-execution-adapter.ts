import { BRAND } from '@canopy/brand/current';
import { createCoreExecutionHandlers } from '@canopy/core-runtime/execution/handlers';
import {
  type CoreExecutionHandlers,
  type ExecutionAccountingSnapshot,
  type ExecutionStatusView,
} from '@canopy/core-runtime';
import type { ResourceMetadata } from '@canopy/desktop-shared/types';
import type { DesktopExecutionAccounting } from '../execution-accounting';
import { mergeDaemonExecutionStatus } from '../resource-monitor/daemon-status';
import {
  getDaemonExecutionStatus,
  type DaemonExecutionStatusSource,
} from './daemon-execution-status';

/*
 * Registers `core.execution.*` (CAN-5080) over the in-process execution
 * accounting that Electron main hosts (CAN-4135), so every client reads the
 * same accounting. The accounting loads on the first call, never when the
 * runtime is built.
 *
 * Clients read one execution status: Electron main's accounting with the
 * daemon's status folded in by the resource monitor's merge (CAN-5693), so
 * Portal and other clients see daemon-hosted work as the resource monitor
 * does. With no daemon status (no session, an older daemon, a dropped
 * connection) or a stale one, they read Electron main's accounting alone.
 * Family counts stay Electron main's; the memory guard counts the merged
 * memory, as admission does (CAN-5695).
 */

async function loadExecutionAccounting(): Promise<DesktopExecutionAccounting> {
  const { getExecutionAccounting } = await import('../execution-accounting');
  return getExecutionAccounting();
}

type DaemonStatus = Pick<DaemonExecutionStatusSource, 'current' | 'subscribe'> &
  Partial<Pick<DaemonExecutionStatusSource, 'read'>>;

/** Electron main's accounting with the daemon's current status merged in. */
function daemonExecutionStatusView(
  daemon: DaemonStatus,
): ExecutionStatusView<ResourceMetadata> {
  return {
    project: (snapshot): ExecutionAccountingSnapshot<ResourceMetadata> => {
      const status = daemon.current();
      return status
        ? mergeDaemonExecutionStatus(snapshot, status, {
            productName: BRAND.displayName,
            now: Date.now(),
          })
        : snapshot;
    },
    subscribe: (onChange): (() => void) => daemon.subscribe(() => onChange()),
  };
}

export function createCoreExecutionAdapter(
  accounting: () => Promise<DesktopExecutionAccounting> = loadExecutionAccounting,
  daemon: () => DaemonStatus = getDaemonExecutionStatus,
): CoreExecutionHandlers {
  let daemonStatus: DaemonStatus | undefined;
  const getDaemon = (): DaemonStatus => (daemonStatus ??= daemon());
  let handlers: Promise<CoreExecutionHandlers> | null = null;
  const resolve = (): Promise<CoreExecutionHandlers> => {
    handlers ??= accounting().then((source) =>
      createCoreExecutionHandlers(source, {
        view: daemonExecutionStatusView(getDaemon()),
      }),
    );
    return handlers;
  };
  return {
    queries: {
      'core.execution.status.get': async (params, context) => {
        const statusSource = getDaemon();
        if (statusSource.read) {
          await statusSource.read({ signal: context.signal });
        }
        return (await resolve()).queries['core.execution.status.get'](
          params,
          context,
        );
      },
    },
    streams: {
      'core.execution.status.events': async (params, context, sink) =>
        (await resolve()).streams['core.execution.status.events'](
          params,
          context,
          sink,
        ),
    },
  };
}
