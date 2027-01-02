import {
  pairedAccessLost,
  pairedContinueRefusal,
  pairedRunProjects,
} from '@canopy/core-runtime/node/automation/paired-schedule';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import { PAIRED_SCHEDULE_UNREADABLE_MESSAGE } from '@canopy/protocol/automations/schedule-manage';
import { initiatorDeviceId, loadExecutionState } from './execution-state';
import type { ExecutionRuntime } from './types';

export class PairedRunRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairedRunRefusedError';
  }
}

type PairedRunRuntime = Pick<
  ExecutionRuntime,
  'executionsDir' | 'pairedDeviceProjects'
>;

async function continueRefusal(
  state: ExecutionState,
  runtime: PairedRunRuntime,
): Promise<string | null> {
  if (state.initiator_unreadable) return PAIRED_SCHEDULE_UNREADABLE_MESSAGE;
  const deviceId = initiatorDeviceId(state.initiator);
  if (deviceId === undefined) return null;
  const { pairedDeviceProjects } = runtime;
  if (!pairedDeviceProjects) return PAIRED_SCHEDULE_UNREADABLE_MESSAGE;
  try {
    const refused = await pairedContinueRefusal(
      deviceId,
      await pairedRunProjects(state, (id) =>
        loadExecutionState(id, runtime.executionsDir),
      ),
      pairedDeviceProjects,
    );
    return refused && refused.message;
  } catch {
    return PAIRED_SCHEDULE_UNREADABLE_MESSAGE;
  }
}

export async function assertPairedRunContinues(
  state: ExecutionState,
  runtime: PairedRunRuntime,
): Promise<void> {
  const refused = await continueRefusal(state, runtime);
  if (refused !== null) throw new PairedRunRefusedError(refused);
}

function accessLost(
  state: ExecutionState,
  { executionsDir, pairedDeviceProjects }: PairedRunRuntime,
): Promise<string | null> {
  return pairedAccessLost(state, {
    projects:
      pairedDeviceProjects ??
      (() => Promise.reject(new Error('This executor has no device list.'))),
    loadRun: (id) => loadExecutionState(id, executionsDir),
  });
}

export function pairedStartRefusal(
  state: ExecutionState,
  runtime: PairedRunRuntime,
): Promise<string | null> {
  return accessLost(state, runtime).catch(
    () => PAIRED_SCHEDULE_UNREADABLE_MESSAGE,
  );
}

export async function notePairedStop(
  cancelled: ExecutionState,
  runtime: PairedRunRuntime,
): Promise<void> {
  const reason = await accessLost(cancelled, runtime).catch(() => null);
  if (reason !== null) cancelled.error = reason;
}
