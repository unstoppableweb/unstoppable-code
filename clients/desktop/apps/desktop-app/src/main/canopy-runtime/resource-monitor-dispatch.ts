import {
  CORE_EXECUTION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { ResourceMonitorSnapshot } from '@canopy/desktop-shared/types';
import { getResourceMonitorService } from '../resource-monitor';
import { getExecutionAccounting } from '../execution-accounting';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { preserveRuntimeCauseError } from './runtime-cause-error';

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
