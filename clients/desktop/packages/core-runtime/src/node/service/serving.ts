import type { ServiceState } from './backend';
import type {
  ServiceDaemonHolder,
  ServiceDaemonProbe,
  ServiceWaitBudget,
} from './wait';

export type ServiceUnknownReason =
  | 'changed'
  | 'no_descriptor'
  | 'unreachable'
  | 'not_service'
  | 'not_active'
  | 'unread';

export type ServiceServing =
  | {
      readonly kind: 'serving';
      readonly state: ServiceState;
      readonly pid: number;
      readonly buildVersion: string;
      readonly owner: string | undefined;
      readonly daemonEpoch: string | undefined;
    }
  | {
      readonly kind: 'held';
      readonly state: ServiceState;
      readonly holder: ServiceDaemonHolder;
    }
  | { readonly kind: 'down'; readonly state: ServiceState }
  | {
      readonly kind: 'unknown';
      readonly state: ServiceState | null;
      readonly reason: ServiceUnknownReason;
    };

function isTransitional({ phase }: ServiceState): boolean {
  return phase === 'starting' || phase === 'stopping' || phase === 'reloading';
}

export function classifyServing(
  state: ServiceState,
  daemon: ServiceDaemonProbe,
): ServiceServing {
  if (isTransitional(state))
    return { kind: 'unknown', state, reason: 'not_active' };
  if (daemon.kind === 'none')
    return state.pid === 0
      ? { kind: 'down', state }
      : { kind: 'unknown', state, reason: 'no_descriptor' };
  if (state.pid <= 0 || daemon.pid !== state.pid)
    return {
      kind: 'held',
      state,
      holder: {
        pid: daemon.pid,
        buildVersion: daemon.buildVersion,
        ...(daemon.lifetime === 'background' && { runsInBackground: true }),
      },
    };
  if (!daemon.reachable)
    return { kind: 'unknown', state, reason: 'unreachable' };
  if ((daemon.lifetime ?? daemon.descriptorLifetime) !== 'service')
    return { kind: 'unknown', state, reason: 'not_service' };
  if (state.phase !== 'active')
    return { kind: 'unknown', state, reason: 'not_active' };
  return {
    kind: 'serving',
    state,
    pid: daemon.pid,
    buildVersion: daemon.buildVersion,
    owner: daemon.owner,
    daemonEpoch: daemon.daemonEpoch,
  };
}

export interface ServiceServingReads {
  readonly readState: (budget?: ServiceWaitBudget) => Promise<ServiceState>;
  readonly probe: (budget?: ServiceWaitBudget) => Promise<ServiceDaemonProbe>;
}

export function isSameServing(a: ServiceState, b: ServiceState): boolean {
  return a.pid === b.pid && a.start === b.start;
}

export async function readServing(
  reads: ServiceServingReads,
): Promise<ServiceServing> {
  let last: ServiceState | null = null;
  try {
    let before = await reads.readState();
    last = before;
    let daemon = await reads.probe();
    let after = await reads.readState();
    last = after;
    if (!isSameServing(before, after)) {
      before = after;
      daemon = await reads.probe();
      after = await reads.readState();
      last = after;
      if (!isSameServing(before, after))
        return { kind: 'unknown', state: after, reason: 'changed' };
    }
    return classifyServing(after, daemon);
  } catch {
    return { kind: 'unknown', state: last, reason: 'unread' };
  }
}
