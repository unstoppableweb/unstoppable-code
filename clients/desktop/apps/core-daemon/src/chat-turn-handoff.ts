import {
  createApprovalRuleRevisions,
  type ApprovalRuleRevisions,
} from '@canopy/core-runtime/node/agent/approvals';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  steeringUnavailableError,
  type CoreChatTurnRuns,
} from '@canopy/core-runtime/node/agent/turns';
import type { TurnLaunchReferencePort } from '@canopy/core-runtime/node/agent/turns/turn-launch-resolver';
import type { DaemonAgentWorker } from './agent-host-worker';
import {
  createDaemonChatTurnApprovalAuthority,
  type DaemonChatTurnApprovalAuthority,
  type DaemonChatTurnApprovalAuthorityOptions,
} from './agent-turn-approval-authority';
import { daemonChatQueueWakeBlocker } from './chat-host-queue';
import { buildDaemonTurnRunParams } from './chat-turn-launch-builder';
import type { DaemonChatTurnHandoff } from './chat-turn-launch';
import type { DaemonChatTurnOwnership } from './chat-turn-ownership';

type TurnState = Parameters<DaemonChatTurnOwnership['publish']>[1];

const IDLE: TurnState = {
  phase: 'idle',
  decisionPending: false,
  catchingUp: false,
  endedTurnIds: [],
  background: { native: [], managed: { live: 0, queued: 0 } },
};

export interface DaemonChatTurnHandoffsOptions extends Omit<
  DaemonChatTurnApprovalAuthorityOptions,
  'revisions'
> {
  /** Absent: its own; `daemon.ts` shares them with `core.approval.*`. */
  readonly revisions?: ApprovalRuleRevisions;
  /** The agent worker, read per hand-off: it composes after the chat host. */
  readonly worker: () =>
    | (Pick<DaemonAgentWorker, 'bindTurn'> & {
        /** Its steer, for the handed-off runs' steers (CAN-9909). */
        readonly turns?: Pick<DaemonAgentWorker['turns'], 'steer'>;
      })
    | undefined;
  readonly now?: () => number;
}

/**
 * CAN-9909 AQ-5b2: the daemon's chat turn hand-off. It needs one authority
 * and one reference port for the whole daemon, and one hand-off per chat
 * host (its repository and its turn ownership).
 */
export interface DaemonChatTurnHandoffs {
  readonly revisions: ApprovalRuleRevisions;
  readonly authority: DaemonChatTurnApprovalAuthority;
  /**
   * The agent worker's reference port: the root and the approval admission
   * of each run handed off now, nothing else.
   */
  readonly references: TurnLaunchReferencePort;
  /** The approval leases held now: one per run from claim win to its end. */
  leases(): number;
  /**
   * L2-1': whether an accepted run of this id is live here. A run that
   * completed but whose end the I2 writer has not recorded yet is not, so
   * its Stop still sees `accepted` and refuses `provider_stop` (fail closed).
   */
  holdsRun(turnRunId: string): boolean;
  /**
   * L2-1': cancels an accepted run's provider turn (its binding's revoke);
   * false when no accepted run of this id is live here.
   */
  stopRun(turnRunId: string): boolean;
  handoff(host: {
    readonly getRepository: () => ChatStateV2Repository | undefined;
    readonly ownership: DaemonChatTurnOwnership;
    /**
     * CAN-9909: the host's turn runs. A handed-off run is attached there
     * from bind to its end, so it is steered like a run the host began.
     */
    readonly getTurns?: () => Pick<CoreChatTurnRuns, 'attach'> | undefined;
  }): DaemonChatTurnHandoff;
}

export function createDaemonChatTurnHandoffs(
  options: DaemonChatTurnHandoffsOptions,
): DaemonChatTurnHandoffs {
  const revisions = options.revisions ?? createApprovalRuleRevisions();
  const authority = createDaemonChatTurnApprovalAuthority({
    ...options,
    revisions,
  });
  const now = options.now ?? Date.now;
  /** turnRunId -> its lease: the bound root and the admission it holds. */
  const leases = new Map<string, { cwdRootId: string; admissionId: string }>();
  const references: TurnLaunchReferencePort = {
    readClaudeCapabilities: () => null,
    hasRoot: (cwdRootId) =>
      [...leases.values()].some((lease) => lease.cwdRootId === cwdRootId),
    hasAdmission: (admissionId, key, policyRevision) =>
      leases.get(key.turnRunId)?.admissionId === admissionId &&
      authority.isAdmitted(admissionId, key, policyRevision),
    servesRoute: () => false,
  };
  /** L2-1': the accepted runs' bindings, until each run's result settles. */
  const live = new Map<string, { revoke(): unknown }>();
  const release = (turnRunId: string): void => {
    const lease = leases.get(turnRunId);
    if (!lease) return;
    leases.delete(turnRunId);
    authority.admitted.release(lease.admissionId);
  };

  return {
    revisions,
    authority,
    references,
    leases: () => leases.size,
    holdsRun: (turnRunId) => live.has(turnRunId),
    stopRun: (turnRunId) => {
      const binding = live.get(turnRunId);
      if (!binding) return false;
      live.delete(turnRunId);
      binding.revoke();
      return true;
    },
    handoff:
      ({ getRepository, ownership, getTurns }): DaemonChatTurnHandoff =>
      async ({ key, attemptRef, turnRunId, intent }) => {
        const worker = options.worker();
        const repository = getRepository();
        if (!worker || !repository) return 'harness_unavailable';
        const built = await buildDaemonTurnRunParams(
          { key, turnRunId, intent },
          repository,
          authority,
        );
        if (!built.ok || !authority.admit(built.params))
          return 'harness_unavailable';
        const admissionId = built.params.launch?.approval.admissionId ?? '';
        leases.set(turnRunId, { cwdRootId: intent.cwdRootId, admissionId });
        const scope = { ...key.scope, chatId: key.chatId };
        const signal = new AbortController().signal;
        // Steerable from bind to its end, like a run the host began.
        const attached = getTurns?.()?.attach(turnRunId, (params) =>
          worker.turns?.steer
            ? worker.turns.steer(params, signal)
            : Promise.reject(steeringUnavailableError()),
        );
        const end = (): void => {
          attached?.detach();
          release(turnRunId);
        };
        let binding;
        try {
          // Turn frames are I2's: until its writer composes, none is kept.
          // The attached sink reads only the run's steering envelope.
          binding = await worker.bindTurn(
            built.params,
            { attemptRef, generation: key.admissionGeneration },
            signal,
            attached?.sink ?? ((): Promise<void> => Promise.resolve()),
          );
        } catch {
          end();
          return 'harness_unavailable';
        }
        let accepted = false;
        let ended = false;
        void binding.result
          .catch(() => undefined)
          .finally(() => {
            ended = true;
            live.delete(turnRunId);
            end();
            if (accepted)
              ownership.publish(scope, {
                ...IDLE,
                endedTurnIds: [turnRunId],
              });
          });
        // D3 again on ready: a turn that woke meanwhile keeps the permission.
        if (daemonChatQueueWakeBlocker(ownership.port)(key)) {
          binding.revoke();
          end();
          return 'harness_unavailable';
        }
        const consumed = await binding.consume();
        if (consumed === 'accepted') {
          accepted = true;
          // A stopped run takes no steer either.
          const held = binding;
          if (!ended)
            live.set(turnRunId, {
              revoke: () => {
                attached?.detach();
                return held.revoke();
              },
            });
          // The wake producer: a later claim on this chat parks behind it.
          if (!ended)
            ownership.publish(scope, {
              ...IDLE,
              phase: 'foreground',
              current: {
                id: turnRunId,
                origin: 'user',
                userMessageId: key.messageId,
                startedAtMs: now(),
                pauses: [],
              },
            });
          return 'accepted';
        }
        // Never accepted: no steer, though the lease waits for the end.
        attached?.detach();
        if (consumed === 'outcome_unknown') return 'outcome_unknown';
        release(turnRunId);
        return 'harness_unavailable';
      },
  };
}
