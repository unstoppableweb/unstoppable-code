import { W5RecoveryReasonSchema } from '@canopy/protocol/remote-control/shell';
import type {
  W5RecoveryEntry,
  W5RecoveryReason,
  W5RecoveryStatus,
} from '@canopy/protocol/remote-control/shell';

export interface W5RecoverySnapshot {
  readonly entries: readonly W5RecoveryEntry[];
  readonly applicability:
    | 'current-target'
    | 'retained-target'
    | 'none'
    | 'unavailable';
  readonly reason?: W5RecoveryReason;
}

export interface W5RecoveryControllerPorts {
  enabled(): boolean;
  live(): Promise<W5RecoverySnapshot>;
  peers(): Promise<readonly string[]>;
  preflight(): Promise<void>;
  quiesce(): Promise<void>;
  request(): Promise<void>;
  onChanged?(status: W5RecoveryStatus): void;
}
export interface W5RecoveryController {
  status(): Promise<W5RecoveryStatus>;
  prepare(): Promise<W5RecoveryStatus>;
  peek(): W5RecoveryStatus;
}
const hidden = (): W5RecoveryStatus => ({
  state: 'hidden',
  canRecover: false,
  entries: [],
});

export function createW5RecoveryController(
  ports: W5RecoveryControllerPorts,
): W5RecoveryController {
  let current = hidden();
  const update = (next: W5RecoveryStatus): void => {
    const changed = JSON.stringify(current) !== JSON.stringify(next);
    current = next;
    if (changed) ports.onChanged?.(current);
  };
  let fenced = false;
  let reading: Promise<W5RecoveryStatus> | undefined;
  let preparing: Promise<W5RecoveryStatus> | undefined;
  const status = (): Promise<W5RecoveryStatus> => {
    if (!ports.enabled()) return Promise.resolve(hidden());
    if (fenced) return Promise.resolve(current);
    if (reading) return reading;
    const flight = (async (): Promise<W5RecoveryStatus> => {
      try {
        const snapshot = await ports.live();
        const entries = [...snapshot.entries].slice(0, 200);
        if (fenced) return current;
        update(
          entries.length === 0
            ? hidden()
            : {
                state: 'blocked',
                canRecover:
                  snapshot.applicability === 'current-target' ||
                  snapshot.applicability === 'retained-target',
                ...(snapshot.reason ? { reason: snapshot.reason } : {}),
                entries,
              },
        );
      } catch {
        if (!fenced) update({ ...current, canRecover: false });
      }
      return current;
    })();
    reading = flight;
    void flight.finally(() => {
      if (reading === flight) reading = undefined;
    });
    return flight;
  };
  const prepare = (): Promise<W5RecoveryStatus> => {
    if (!ports.enabled()) return Promise.resolve(hidden());
    if (preparing) return preparing;
    if (fenced) return Promise.resolve(current);
    const flight = (async (): Promise<W5RecoveryStatus> => {
      try {
        if (!(await status()).canRecover) return current;
        await ports.preflight();
        const peers = await ports.peers();
        if (peers.length) {
          update({
            ...current,
            state: 'refused',
            canRecover: false,
            reason: peers.includes('cli') ? 'cli-active' : 'host-active',
          });
          return current;
        }
        if (!current.canRecover) return current;
        fenced = true;
        update({ ...current, state: 'restart-required', canRecover: false });
        await ports.quiesce();
        await ports.request();
      } catch (error) {
        const reason = W5RecoveryReasonSchema.safeParse(
          typeof error === 'object' && error !== null && 'reason' in error
            ? error.reason
            : undefined,
        );
        update({
          ...current,
          state: 'refused',
          canRecover: false,
          reason: reason.success
            ? reason.data
            : fenced
              ? 'request-unavailable'
              : 'cohort-ambiguous',
        });
      }
      return current;
    })();
    preparing = flight;
    void flight.finally(() => {
      if (preparing === flight) preparing = undefined;
    });
    return flight;
  };
  return { status, prepare, peek: () => current };
}
