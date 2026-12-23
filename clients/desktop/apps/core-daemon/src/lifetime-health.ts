import type { RuntimeHealthCheck, RuntimeService } from '@canopy/core-runtime';
import type { CanopyOwnerHandover } from '@canopy/core-runtime/node';
import type { DaemonLifetimeMode } from './arguments';

/** The lifetime check's name; `daemon status` reads its `details`. */
export const DAEMON_LIFETIME_SERVICE = 'core.daemon.lifetime';

/** Set once the control plane serves; until then the check reports no owner. */
export interface DaemonLifetimeReport {
  current?: {
    readonly lifetime: DaemonLifetimeMode;
    readonly handover: Pick<CanopyOwnerHandover, 'state'> | undefined;
  };
}

/**
 * CAN-10787: reports `lifetime`, `owner` (`none` without a composed handover)
 * and `ownerGeneration` under `details`. A service daemon that could not
 * compose its handover (no peer addon) warns: nobody can ever claim it.
 */
export function daemonLifetimeService(
  lifetime: DaemonLifetimeMode,
  report: DaemonLifetimeReport,
): RuntimeService {
  const health = (): RuntimeHealthCheck => {
    const composed = report.current;
    const state = composed?.handover?.state();
    const details = {
      lifetime,
      owner: state?.owner ?? 'none',
      ownerGeneration: state?.ownerGeneration ?? 0,
    };
    if (lifetime === 'service' && composed && !state)
      return {
        name: DAEMON_LIFETIME_SERVICE,
        status: 'warn',
        message: 'The background service cannot take an owner.',
        reason: 'owner_handover_unavailable',
        details,
      };
    return {
      name: DAEMON_LIFETIME_SERVICE,
      status: 'pass',
      message: null,
      details,
    };
  };
  return {
    name: DAEMON_LIFETIME_SERVICE,
    plane: 'core',
    required: false,
    health,
  };
}
