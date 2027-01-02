import type { RuntimeHealthCheck, RuntimeService } from '@canopy/core-runtime';
import type {
  CanopyObligationRegistry,
  CanopyOwnerHandover,
} from '@canopy/core-runtime/node';
import type { DaemonLifetimeMode } from './arguments';
import type { DaemonBackgroundLifetime } from './background-lifetime';

export const DAEMON_LIFETIME_SERVICE = 'core.daemon.lifetime';
export const CHAT_PREPARATION_HOLD = 'chat turn preparation';
export const CHAT_REPLY_HOLD = 'chat turn';
export const CHAT_SAVE_HOLD = 'chat turn save';
export const BRANCH_NAMING_HOLD = 'branch naming';
export const WORKFLOW_RUN_HOLD = 'pipeline execution';
export const PAIRED_RUN_STOP_HOLD = 'paired device run stop';

export interface DaemonLifetimeReport {
  current?: {
    readonly lifetime: DaemonLifetimeMode;
    readonly handover:
      | Pick<CanopyOwnerHandover, 'state' | 'ownerProcessGone'>
      | undefined;
    readonly background?: Pick<DaemonBackgroundLifetime, 'held'>;
  };
}

export function ownerIsGone(
  handover: Pick<CanopyOwnerHandover, 'state' | 'ownerProcessGone'> | undefined,
  { neverHadOne }: { readonly neverHadOne: boolean },
): boolean {
  if (!handover) return false;
  if (handover.ownerProcessGone()) return true;
  if (!neverHadOne) return false;
  const { owner, ownerGeneration } = handover.state();
  return owner === 'vacant' && ownerGeneration === 0;
}

export function appMayConnect(
  { current }: DaemonLifetimeReport,
  { neverHadOne }: { readonly neverHadOne: boolean },
): boolean {
  if (!current) return true;
  if (!current.handover) return false;
  if (!neverHadOne) return true;
  const { owner, ownerGeneration } = current.handover.state();
  return owner !== 'vacant' || ownerGeneration > 0;
}

export function daemonLifetimeService(
  lifetime: DaemonLifetimeMode,
  report: DaemonLifetimeReport,
  obligations: Pick<CanopyObligationRegistry, 'count'>,
): RuntimeService {
  const health = (): RuntimeHealthCheck => {
    const composed = report.current;
    const state = composed?.handover?.state();
    const details = {
      lifetime: composed?.background?.held() ? 'background' : lifetime,
      owner: state?.owner ?? 'none',
      ownerGeneration: state?.ownerGeneration ?? 0,
      running: {
        chats: obligations.count(CHAT_REPLY_HOLD),
        runs: obligations.count(WORKFLOW_RUN_HOLD),
      },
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
