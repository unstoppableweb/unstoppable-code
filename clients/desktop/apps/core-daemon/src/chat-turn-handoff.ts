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
import type {
  DaemonChatTurnAttemptKey,
  DaemonChatTurnHandoff,
} from './chat-turn-launch';
import type { DaemonChatTurnOwnership } from './chat-turn-ownership';
import { endStoredTurn } from './chat-turn-stored-end';

type TurnState = Parameters<DaemonChatTurnOwnership['publish']>[1];

const IDLE: TurnState = {
  phase: 'idle',
  decisionPending: false,
  catchingUp: false,
  endedTurnIds: [],
  background: { native: [], managed: { live: 0, queued: 0 } },
};

/** How long a stopped run's end waits to be stored before it frees the chat. */
export const DAEMON_CHAT_STORED_END_TIMEOUT_MS = 10_000;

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
  /**
   * Keeps the daemon from its idle exit until the returned release runs
   * (CAN-10760 R7a). Taken for each run from its hand-off until its result
   * settles: with no client attached nothing else keeps a running turn alive.
   */
  readonly keepAlive?: () => () => void;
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
   * L2-1': whether a run of this id that spent its permission is live here:
   * accepted, or never confirmed (`outcome_unknown`), which may still run
   * (CAN-10760 R8). A run that completed but whose end the I2 writer has not
   * recorded yet is not, so its Stop still sees `accepted` and refuses
   * `provider_stop` (fail closed).
   */
  holdsRun(turnRunId: string): boolean;
  /**
   * CAN-10760 R8: whether a run of this id has not ended here yet, from its
   * hand-off to its settled result. A stopped run is no longer held, but it
   * still is under way.
   */
  underWay(turnRunId: string): boolean;
  /**
   * The approval revision this daemon admitted a held run's launch at; null
   * for a run `holdsRun` denies. Its stored intent names the sender's own
   * counter instead, which is not comparable with this daemon's.
   */
  admittedRevision(turnRunId: string): number | null;
  /**
   * L2-1': cancels a held run's provider turn (its binding's revoke);
   * false when `holdsRun` is.
   */
  stopRun(turnRunId: string): boolean;
  /** As `stopRun`, for the chat's accepted run when its id is not known. */
  stopChat(key: DaemonChatForegroundKey): boolean;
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
    /** Logs a stopped run's end that was not stored; never throws. */
    readonly onError?: (error: unknown, context: string) => void;
    /** Bounds that write (default 10 s); then the chat is freed without it. */
    readonly storedEndTimeoutMs?: number;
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
  const leases = new Map<
    string,
    { cwdRootId: string; admissionId: string; policyRevision: number }
  >();
  const references: TurnLaunchReferencePort = {
    readClaudeCapabilities: () => null,
    hasRoot: (cwdRootId) =>
      [...leases.values()].some((lease) => lease.cwdRootId === cwdRootId),
    hasAdmission: (admissionId, key, policyRevision) =>
      leases.get(key.turnRunId)?.admissionId === admissionId &&
      authority.isAdmitted(admissionId, key, policyRevision),
    servesRoute: () => false,
  };
  /** L2-1': the spent runs' bindings, until each run's result settles. */
  const live = new Map<string, { readonly chat: string; revoke(): unknown }>();
  const stopRun = (turnRunId: string): boolean => {
    const binding = live.get(turnRunId);
    if (!binding) return false;
    live.delete(turnRunId);
    binding.revoke();
    return true;
  };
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
    underWay: (turnRunId) => leases.has(turnRunId),
    admittedRevision: (turnRunId) =>
      live.has(turnRunId)
        ? (leases.get(turnRunId)?.policyRevision ?? null)
        : null,
    stopRun,
    stopChat: (key) =>
      [...live]
        .filter(([, { chat }]) => chat === chatOf(key))
        .map(([turnRunId]) => stopRun(turnRunId))
        .includes(true),
    handoff: ({
      getRepository,
      ownership,
      getTurns,
      onError,
      storedEndTimeoutMs = DAEMON_CHAT_STORED_END_TIMEOUT_MS,
    }): DaemonChatTurnHandoff => {
      const gate = foreground(ownership);
      /**
       * CAN-10760 R8: ends a stopped run's turn in its chat, which gets no
       * final frame from it. The run still holds the chat, so no newer turn
       * can be there; past the bound nothing is written. A failure is only
       * reported: the next Stop of the turn writes the end.
       */
      const endInChat = async ({
        scope,
        chatId,
        messageId,
      }: DaemonChatTurnAttemptKey): Promise<void> => {
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            getRepository()?.transactWith(
              scope,
              (current) =>
                expired
                  ? []
                  : endStoredTurn(
                      current,
                      chatId,
                      messageId,
                      'cancelled',
                      now(),
                    ),
              // Its open rows can lie outside the active window.
              { source: 'provider', chatIds: [chatId], fullTranscript: true },
            ),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                expired = true;
                reject(new Error('Storing the stopped turn timed out.'));
              }, storedEndTimeoutMs);
              timer.unref?.();
            }),
          ]);
        } catch (error) {
          onError?.(error, 'chat-turn-stop:stored-end');
        } finally {
          clearTimeout(timer);
        }
      };
      const bind: DaemonChatTurnHandoff = async ({
        key,
        attemptRef,
        turnRunId,
        intent,
        liveShareQuote,
        desktop,
        onAcceptedIntent,
        admittedRevision,
        hiddenContext,
        retryReady,
        trackSettings,
        retrySettings,
        manualResume,
        onRetryEnd,
        onRetryResult,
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
          {
            key,
            turnRunId,
            intent,
            liveShareQuote,
            hiddenContext,
            ...(retrySettings && { retrySettings }),
            ...(manualResume && { manualResume }),
            ...(admittedRevision !== undefined && { admittedRevision }),
          },
          repository,
          authority,
        );
        // Never start from a caller's prompt or session handle. The committed
        // message and the checked intent are the authority for this launch.
        if (
          desktop &&
          built.ok &&
          (built.params.providerId !== desktop.params.providerId ||
            (desktop.params.model !== null &&
              built.params.model !== desktop.params.model) ||
            desktop.signal.aborted)
        )
          return 'harness_unavailable';
        if (!built.ok || !authority.admit(built.params))
          return 'harness_unavailable';
        const approval = built.params.launch?.approval;
        const admissionId = approval?.admissionId ?? '';
        const policyRevision = approval?.policyRevision ?? Number.NaN;
        leases.set(turnRunId, {
          cwdRootId: intent.cwdRootId,
          admissionId,
          policyRevision,
        });
        const signal = desktop?.signal ?? new AbortController().signal;
        // Steerable from bind to its end, like a run the host began.
        const attached = getTurns?.()?.attach(turnRunId, (params) =>
          worker.turns?.steer
            ? worker.turns.steer(params, signal)
            : Promise.reject(steeringUnavailableError()),
        );
        const letIdle = options.keepAlive?.();
        // Session signals can arrive inside consume, before acceptance.
        // Keep the worker settings only for the lifetime of this binding.
        const launch = built.params.launch;
        const forgetSettings =
          launch && launch.mode.planMode !== null
            ? trackSettings?.({
                planMode: launch.mode.planMode,
                deferredToolsAllowed:
                  launch.capabilities.deferredToolsAllowed === true,
              })
            : undefined;
        let released = false;
        const end = (): void => {
          if (released) return;
          released = true;
          forgetSettings?.();
          attached?.detach();
          release(turnRunId);
          letIdle?.();
        };
        let binding;
        try {
          // Turn frames are I2's: until its writer composes, none is kept.
          // The attached sink reads only the run's steering envelope.
          binding = await worker.bindTurn(
            built.params,
            { attemptRef, generation: key.admissionGeneration },
            signal,
            async (event) => {
              await attached?.sink(event);
              await desktop?.sink({
                ...event,
                turnRunId: desktop.params.turnRunId,
              });
            },
          );
        } catch {
          end();
          return 'harness_unavailable';
        }
        const run = {
          scope: key.scope,
          chatId: key.chatId,
          attemptRef,
          admissionGeneration: key.admissionGeneration,
          turnRunId,
        };
        desktop?.bound(run, binding);
        let accepted = false;
        let ended = false;
        let stopped = false;
        // D3 again on ready: a turn that woke meanwhile keeps the permission.
        // Z-AQ6: atomically, this run now holds the chat until it ends; only
        // the entry it took is ever dropped here.
        // Binding can await worker startup. A superseded or cancelled retry
        // must revoke that permission before consume, even on a read error.
        const ready = !retryReady || (await retryReady().catch(() => false));
        const mine = ready ? gate.take(key, turnRunId) : undefined;
        const free = (): void => {
          drop(key, mine);
          end();
          if (accepted)
            ownership.publish(scope, {
              ...IDLE,
              endedTurnIds: [turnRunId],
            });
        };
        void binding.result
          .catch(() => undefined)
          .finally(() => {
            ended = true;
            live.delete(turnRunId);
            onRetryEnd?.();
            // Electron main writes the end of a turn it runs itself.
            if (stopped && !desktop) void endInChat(key).then(free);
            else free();
          });
        if (!mine) {
          binding.revoke();
          end();
          return gate.blocker(key) ? 'foreground_held' : 'harness_unavailable';
        }
        // An approval change that landed while the host prepared the run saw
        // no live run to sync. Nothing awaits between this check and the
        // permission, so a run bound to an older approval never starts.
        if (
          !authority.isAdmitted(
            admissionId,
            { turnRunId, scope: built.params.scope },
            policyRevision,
          )
        ) {
          binding.revoke();
          drop(key, mine);
          end();
          return 'harness_unavailable';
        }
        // Held before it is spent, so a Stop reaches the run whatever consume
        // answers; its end, or a refusal below, drops it (CAN-10760 R8).
        const held = binding;
        live.set(turnRunId, {
          chat: chatOf(key),
          revoke: () => {
            stopped = true;
            // A stopped run takes no steer either.
            attached?.detach();
            return held.revoke();
          },
        });
        const consumed = await binding.consume();
        const spent = consumed === 'accepted' || consumed === 'outcome_unknown';
        if (!spent) live.delete(turnRunId);
        // Refused: no run holds the chat. One that ended lets go of it itself.
        if (!spent) drop(key, mine);
        if (consumed === 'accepted') {
          accepted = true;
          if (onRetryResult)
            void binding.result.then(
              ({ status }) => onRetryResult(run, status),
              () => onRetryResult(run, 'failed'),
            );
          // Preserve the actual dispatch for a retry, never the completed
          // desktop request's signal, event sink or public run identity.
          if (launch) {
            const harness = launch.executionHarness;
            onAcceptedIntent?.({
              ...intent,
              approval: { ...intent.approval, mode: launch.approval.mode },
              ...(desktop &&
                harness && {
                  harness: { providerType: harness, executionHarness: harness },
                }),
            });
          }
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
      return async (request) => {
        if (!request.onRetryEnd) return bind(request);
        // Only acceptance transfers cleanup to the worker result. A refusal
        // or error can precede binding, or race a late result after revoke.
        let finish: (() => void) | undefined = request.onRetryEnd;
        const once = (): void => {
          const notify = finish;
          finish = undefined;
          notify?.();
        };
        let accepted = false;
        try {
          const outcome = await bind({ ...request, onRetryEnd: once });
          accepted = outcome === 'accepted';
          return outcome;
        } finally {
          if (!accepted) once();
        }
      };
    },
  };
}
