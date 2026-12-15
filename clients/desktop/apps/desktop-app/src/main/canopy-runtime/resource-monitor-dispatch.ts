import {
  CORE_EXECUTION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { ResourceMonitorSnapshot } from '@canopy/desktop-shared/types';
import { getResourceMonitorService } from '../resource-monitor';
import { getExecutionAccounting } from '../execution-accounting';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { preserveRuntimeCauseError } from './runtime-cause-error';

/*
 * `resource-monitor:get-snapshot` behind `core.execution.status.get`
 * (CAN-5080, CAN-8161). The call holds only `core.execution.read`, and the
 * snapshot is read only after it resolves. The resource monitor projects
 * Electron main's own accounting sample, adding the desktop guard counts and
 * host metadata and merging the daemon status it follows, so the payload is
 * unchanged wherever the status read is served.
 */

export type ExecutionStatusDispatcher = Pick<DesktopCanopyDispatcher, 'query'>;

export async function readResourceMonitorSnapshotThroughCore(
  dispatcher: ExecutionStatusDispatcher,
  caller: CanopyCallerDescriptor,
): Promise<ResourceMonitorSnapshot> {
  await preserveRuntimeCauseError(
    dispatcher.query(
      'core.execution.status.get',
      {},
      { caller: { ...caller, grants: [CORE_EXECUTION_GRANTS.read] } },
    ),
  );
  return getResourceMonitorService().snapshotFor(
    await getExecutionAccounting().currentSnapshot(),
  );
}
