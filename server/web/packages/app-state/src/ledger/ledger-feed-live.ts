import type {
  LedgerAgentLiveState,
  LedgerAgentWaitKind,
} from '@canopy/app-core';
import type {
  LedgerActorKind,
  LedgerLeftOpen,
} from '@canopy/protocol/canopy-core';

export interface LedgerChatLiveInput {
  readonly kind: 'chat';
  readonly turnRunning: boolean;
  readonly pendingQuestion: boolean;
  readonly pendingPlan: boolean;
  readonly pendingApproval: boolean;
  readonly backgroundTasks: number;
  readonly unread: boolean;
  readonly catchingUp: boolean;
}

export interface LedgerDelegationLiveInput {
  readonly kind: 'delegation';
  readonly running: boolean;
}

export interface LedgerPipelineLiveInput {
  readonly kind: 'pipeline';
  readonly status: 'running' | 'waiting_approval' | 'failed' | 'idle';
}

export type LedgerAgentLiveInput =
  | LedgerChatLiveInput
  | LedgerDelegationLiveInput
  | LedgerPipelineLiveInput;

export const LEDGER_AGENT_IDLE: LedgerAgentLiveState = {
  phase: 'idle',
  waitingOn: null,
  backgroundTasks: 0,
  unread: false,
  catchingUp: false,
};

function chatWait(input: LedgerChatLiveInput): LedgerAgentWaitKind | null {
  if (input.pendingQuestion) return 'question';
  if (input.pendingPlan) return 'plan';
  if (input.pendingApproval) return 'approval';
  return null;
}

export function projectAgentLiveState(
  input: LedgerAgentLiveInput,
): LedgerAgentLiveState {
  switch (input.kind) {
    case 'chat': {
      const backgroundTasks = Math.max(0, input.backgroundTasks);
      const waitingOn = chatWait(input);
      const phase: LedgerAgentLiveState['phase'] =
        waitingOn !== null
          ? 'waiting'
          : input.turnRunning
            ? 'working'
            : backgroundTasks > 0
              ? 'background'
              : 'idle';
      return {
        phase,
        waitingOn,
        backgroundTasks,
        unread: input.unread,
        catchingUp: phase === 'working' && input.catchingUp,
      };
    }
    case 'delegation':
      return input.running
        ? { ...LEDGER_AGENT_IDLE, phase: 'working' }
        : LEDGER_AGENT_IDLE;
    case 'pipeline':
      switch (input.status) {
        case 'running':
          return { ...LEDGER_AGENT_IDLE, phase: 'working' };
        case 'waiting_approval':
          return {
            ...LEDGER_AGENT_IDLE,
            phase: 'waiting',
            waitingOn: 'approval',
          };
        case 'failed':
          return {
            ...LEDGER_AGENT_IDLE,
            phase: 'waiting',
            waitingOn: 'failed_run',
          };
        case 'idle':
          return LEDGER_AGENT_IDLE;
      }
  }
}

export function ledgerAgentIsWorking(state: LedgerAgentLiveState): boolean {
  return state.phase === 'working' || state.phase === 'background';
}

export function ledgerAgentIsResting(state: LedgerAgentLiveState): boolean {
  return (
    state.phase === 'idle' ||
    (state.phase === 'waiting' && state.waitingOn === 'failed_run')
  );
}

export const LEDGER_LEFT_OPEN_IDLE_MS = 10 * 60_000;

export function ledgerLeftOpenShowsAt(
  leftOpen: LedgerLeftOpen,
  ownerKind: LedgerActorKind,
  live: LedgerAgentLiveState | undefined,
): number | null {
  if (live === undefined && ownerKind !== 'user') return null;
  const ancestry = live?.ancestry;
  if (ancestry !== undefined) {
    if (!ancestry.idle) return null;
  } else if (live !== undefined && !ledgerAgentIsResting(live)) {
    return null;
  }
  const handedBack = Date.parse(leftOpen.at);
  const lastActive =
    ancestry?.lastActiveAt === undefined
      ? Number.NEGATIVE_INFINITY
      : Date.parse(ancestry.lastActiveAt);
  const since = Math.max(
    Number.isFinite(handedBack) ? handedBack : 0,
    Number.isFinite(lastActive) ? lastActive : 0,
  );
  return since + LEDGER_LEFT_OPEN_IDLE_MS;
}

export function ledgerAgentLiveStateKey(
  agents: Readonly<Record<string, LedgerAgentLiveState>>,
): string {
  return Object.keys(agents)
    .sort()
    .map((actorId) => {
      const state = agents[actorId];
      if (state === undefined) return actorId;
      return [
        actorId,
        state.phase,
        state.waitingOn ?? '',
        String(state.backgroundTasks),
        state.unread ? 'u' : '',
        state.catchingUp ? 'c' : '',
      ].join(':');
    })
    .join(',');
}
