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

/** A chat a foreground turn is owned in (its scope and chat id). */
export type DaemonChatForegroundKey = Parameters<
  ReturnType<typeof daemonChatQueueWakeBlocker>
>[0];

/**
 * CAN-9909 Z-AQ6: a chat's one foreground owner. A hand-off reserves it
 * atomically with its ready-time wake check and holds it until its run
 * ends (an accepted or unknown consume) or it is refused, so no second
 * permission for the chat is spent meanwhile. A launch may reserve it
 * first, across its prompt commit, and then hand the same run off.
 */
export interface DaemonChatForeground {
  /** The turn holding the chat: one reserved here, else the published one. */
  readonly blocker: (
    key: DaemonChatForegroundKey,
  ) => { readonly turnId: string } | undefined;
  /**
   * Reserves the chat for `turnRunId` unless another turn holds it. Again
   * for the same run, it answers that reservation. Its `release` drops it
   * unless a hand-off of the run took it, which then releases it itself.
   * Nothing is published: a launch refused here parks or rejects itself.
   * With no `blocker` the chat's ownership is not known (hydrate it first).
   */
  reserve(
    key: DaemonChatForegroundKey,
    turnRunId: string,
  ):
    | { readonly ok: true; release(): void }
    | { readonly ok: false; readonly blocker?: { readonly turnId: string } };
}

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
  /** Z-AQ6: the foreground the hand-offs over this ownership serialize by. */
  foreground(ownership: DaemonChatTurnOwnership): DaemonChatForeground;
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

  /** Z-AQ6: chat key -> the run that holds its foreground. */
  type Held = { readonly turnRunId: string; taken: boolean };
  const reserved = new Map<string, Held>();
  const chatOf = ({ scope, chatId }: DaemonChatForegroundKey): string =>
    JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
  /** Drops exactly this entry, never a later one of the same run. */
  const drop = (
    key: DaemonChatForegroundKey,
    entry: Held | undefined,
  ): void => {
    if (entry && reserved.get(chatOf(key)) === entry)
      reserved.delete(chatOf(key));
  };
  const foreground = (
    ownership: DaemonChatTurnOwnership,
  ): DaemonChatForeground & {
    take(key: DaemonChatForegroundKey, turnRunId: string): Held | undefined;
  } => {
    const published = daemonChatQueueWakeBlocker(ownership.port);
    // Unknown or loading ownership never certifies a chat free.
    const known = ({ scope, chatId }: DaemonChatForegroundKey): boolean =>
      ownership.port.isBound() &&
      ownership.port.getSnapshot({ ...scope, chatId }).knowledge === 'known';
    const blocker: DaemonChatForeground['blocker'] = (key) => {
      const held = reserved.get(chatOf(key));
      return held ? { turnId: held.turnRunId } : published(key);
    };
    const claim = (
      key: DaemonChatForegroundKey,
      turnRunId: string,
    ): Held | { readonly blocker?: { readonly turnId: string } } => {
      if (!known(key)) return {};
      // Its own reservation never hides a turn published meanwhile.
      const held = reserved.get(chatOf(key));
      if (held && held.turnRunId !== turnRunId)
        return { blocker: { turnId: held.turnRunId } };
      const woken = published(key);
      if (woken && woken.turnId !== turnRunId) return { blocker: woken };
      const entry = held ?? { turnRunId, taken: false };
      reserved.set(chatOf(key), entry);
      return entry;
    };
    return {
      blocker,
      reserve: (key, turnRunId) => {
        const entry = claim(key, turnRunId);
        if (!('taken' in entry)) return { ok: false, ...entry };
        return {
          ok: true,
          release: (): void => {
            if (!entry.taken) drop(key, entry);
          },
        };
      },
      take: (key, turnRunId) => {
        const entry = claim(key, turnRunId);
        // Single use: a second binding of a taken run never takes it.
        if (!('taken' in entry) || entry.taken) return undefined;
        entry.taken = true;
        return entry;
      },
    };
  };

  return {
    revisions,
    foreground,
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
    handoff: ({
      getRepository,
      ownership,
      getTurns,
    }): DaemonChatTurnHandoff => {
      const gate = foreground(ownership);
      return async ({
        key,
        attemptRef,
        turnRunId,
        intent,
        liveShareQuote,
        hiddenContext,
      }) => {
        const worker = options.worker();
        const repository = getRepository();
        if (!worker || !repository) return 'harness_unavailable';
        const scope = { ...key.scope, chatId: key.chatId };
        // Z-AQ6: known ownership first; a held chat never reaches the host.
        if (!(await ownership.known(scope))) return 'harness_unavailable';
        // Another run, or a binding of this run that took it, owns the chat:
        // refused before admission, changing nothing.
        const holder = gate.blocker(key);
        if (
          (holder && holder.turnId !== turnRunId) ||
          reserved.get(chatOf(key))?.taken
        )
          return 'foreground_held';
        const built = await buildDaemonTurnRunParams(
          { key, turnRunId, intent, liveShareQuote, hiddenContext },
          repository,
          authority,
        );
        if (!built.ok || !authority.admit(built.params))
          return 'harness_unavailable';
        const admissionId = built.params.launch?.approval.admissionId ?? '';
        leases.set(turnRunId, { cwdRootId: intent.cwdRootId, admissionId });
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
        // D3 again on ready: a turn that woke meanwhile keeps the permission.
        // Z-AQ6: atomically, this run now holds the chat until it ends; only
        // the entry it took is ever dropped here.
        const mine = gate.take(key, turnRunId);
        void binding.result
          .catch(() => undefined)
          .finally(() => {
            ended = true;
            live.delete(turnRunId);
            drop(key, mine);
            end();
            if (accepted)
              ownership.publish(scope, {
                ...IDLE,
                endedTurnIds: [turnRunId],
              });
          });
        if (!mine) {
          binding.revoke();
          end();
          return gate.blocker(key) ? 'foreground_held' : 'harness_unavailable';
        }
        const consumed = await binding.consume();
        // Refused or ended already: no run holds the chat any more.
        if (
          ended ||
          (consumed !== 'accepted' && consumed !== 'outcome_unknown')
        )
          drop(key, mine);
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
      };
    },
  };
}
