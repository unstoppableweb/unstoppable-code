import type {
  ServicePhase,
  ServiceStartProblem,
  ServiceState,
} from '@canopy/core-runtime/node/service/backend';

export type ServiceUnitStatus = {
  readonly loadState: string;
  readonly activeState: string;
  readonly subState: string;
  readonly unitFileState: string;
  readonly mainPid: number;
  readonly restarts: number | null;
  readonly execMainStatus: number | null;
  readonly result: string;
  readonly activeSince: string | null;
  readonly fragmentPath: string;
  readonly needDaemonReload: boolean;
  readonly start: {
    readonly invocationId: string;
    readonly startedAt: string;
  };
};

const RUNNING_STATES = ['active', 'activating', 'reloading', 'deactivating'];
const EXIT_EXEC = 203;

export function isServiceUnitRunning(status: ServiceUnitStatus): boolean {
  return RUNNING_STATES.includes(status.activeState);
}

function phaseOf({ activeState, subState }: ServiceUnitStatus): ServicePhase {
  switch (activeState) {
    case 'active':
    case 'failed':
      return activeState;
    case 'activating':
      return subState.startsWith('auto-restart') ? 'retrying' : 'starting';
    case 'deactivating':
      return 'stopping';
    case 'reloading':
    case 'refreshing':
      return 'reloading';
    default:
      return 'inactive';
  }
}

function startProblemOf(
  unit: ServiceUnitStatus,
  refusalExitCodes: readonly number[],
): ServiceStartProblem | null {
  const code = unit.execMainStatus;
  if (code === null) return null;
  if (code === EXIT_EXEC) return { kind: 'cannot_run' };
  if (unit.mainPid === 0 && code >= 200 && code <= 254)
    return { kind: 'setup' };
  return unit.activeState === 'failed' && refusalExitCodes.includes(code)
    ? { kind: 'refused', exitCode: code }
    : null;
}

export function serviceStateOf(
  unit: ServiceUnitStatus,
  refusalExitCodes: readonly number[],
): ServiceState {
  const installed = unit.loadState !== 'not-found';
  return {
    installed,
    enabled: installed && unit.unitFileState === 'enabled',
    phase: phaseOf(unit),
    mayStillRun: isServiceUnitRunning(unit),
    retryWaiting: unit.subState === 'auto-restart',
    pid: unit.mainPid,
    start: `${unit.start.invocationId} ${unit.start.startedAt}`,
    startProblem: startProblemOf(unit, refusalExitCodes),
    lastExit: unit.execMainStatus,
    restarts: unit.restarts,
    activeSince: unit.activeSince,
    text: {
      state: unit.activeState,
      detail: unit.subState,
      enablement: unit.unitFileState,
      result: unit.result,
    },
    native: unit,
  };
}
