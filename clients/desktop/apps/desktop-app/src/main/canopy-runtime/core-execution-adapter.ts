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

async function loadExecutionAccounting(): Promise<DesktopExecutionAccounting> {
  const { getExecutionAccounting } = await import('../execution-accounting');
  return getExecutionAccounting();
}

function daemonExecutionStatusView(
  daemon: DaemonExecutionStatusSource,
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

export function createCoreExecutionAdapter(): CoreExecutionHandlers {
  let handlers: Promise<CoreExecutionHandlers> | null = null;
  const resolve = (): Promise<CoreExecutionHandlers> => {
    handlers ??= loadExecutionAccounting().then((source) =>
      createCoreExecutionHandlers(source, {
        view: daemonExecutionStatusView(getDaemonExecutionStatus()),
      }),
    );
    return handlers;
  };
  return {
    queries: {
      'core.execution.status.get': async (params, context) => {
        await getDaemonExecutionStatus().read({ signal: context.signal });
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
