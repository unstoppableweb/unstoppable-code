import {
  WORKER_AGENT_APPROVAL_MODES,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { TurnControlWorker } from '@canopy/core-runtime/node/agent/turns';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { getProviderForModel } from './chat-repository-port';
import {
  daemonChatExecutionUncomposed,
  type DaemonChatLiveSessions,
  type DaemonChatSessionTarget,
} from './chat-host-sessions';
import {
  providerStopUnserved,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnRun,
} from './chat-turn-launch';

/*
 * The daemon chat host's live sessions over the turn attempt store
 * (CAN-9909 8-C D5c-L, Ruling 17:38 OQ1). A chat has a live run exactly when
 * its newest attempt is `accepted` and not yet `ended`; the ledger is the
 * only index, so a restart answers the same. A live approval change targets exactly this
 * accepted run. Other session verbs still refuse a live target. Composed only where the host composes turn attempts.
 */

function liveRunUnserved(): Error {
  return daemonChatExecutionUncomposed(
    'The daemon does not serve live changes to a running chat turn yet.',
  );
}

export function createDaemonChatLiveSessions(input: {
  readonly attempts: Pick<
    DaemonChatTurnAttempts,
    'running' | 'stopLive' | 'settleRun'
  >;
  readonly suspendDelegation?: (
    target: DaemonChatSessionTarget,
  ) => (() => void) | undefined;
  readonly approvalRevision?: (scope: WorkerAgentTurnScope) => number | null;
  readonly worker?: () => Partial<TurnControlWorker> | undefined;
  /** The mode a live run has now; undefined once the worker holds none. */
  readonly liveApprovalMode?: (turnRunId: string) => string | undefined;
  readonly getRepository: () => ChatStateV2Repository | undefined;
}): DaemonChatLiveSessions {
  const bound = async (
    target: DaemonChatSessionTarget,
  ): Promise<DaemonChatTurnRun | undefined> =>
    (await input.attempts.running(target)).find(
      ({ chatId }) => chatId === target.chatId,
    );
  /** Per chat, the tail of its live approval syncs, in call order. */
  const approvalTails = new Map<string, Promise<void>>();
  const inApprovalOrder = (
    target: DaemonChatSessionTarget,
    sync: () => Promise<void>,
  ): Promise<void> => {
    const key = JSON.stringify([
      target.projectId,
      target.worktreeId,
      target.chatId,
    ]);
    const previous = approvalTails.get(key) ?? Promise.resolve();
    const next = previous.then(sync, sync);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    approvalTails.set(key, tail);
    void tail.then(() => {
      if (approvalTails.get(key) === tail) approvalTails.delete(key);
    });
    return next;
  };
  /**
   * The chat's committed mode; undefined when it cannot be read. A chat that
   * stores none ranks as full access, as the lifecycle's downgrade check.
   */
  const committedMode = async (
    target: DaemonChatSessionTarget,
  ): Promise<string | undefined> => {
    const repository = input.getRepository();
    if (!repository) return undefined;
    const tab = (
      await repository.getState(
        { projectId: target.projectId, worktreeId: target.worktreeId },
        { chatIds: [target.chatId] },
      )
    ).tabsFile.tabs.find(({ id }) => id === target.chatId);
    if (!tab || tab.kind === 'file') return undefined;
    return tab.approvalMode ?? 'full-access';
  };
  const rank = (mode: string | undefined): number =>
    WORKER_AGENT_APPROVAL_MODES.findIndex((value) => value === mode);

  /**
   * The committed mode and the revision it stands at. A commit moves the
   * revision before its state is readable, and a read waits for it, so a
   * revision unchanged across the read names exactly this mode.
   */
  const approvalNow = async (
    target: DaemonChatSessionTarget,
  ): Promise<{ committed: string | undefined; revision: number | null }> => {
    const scope = {
      workspaceId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    };
    for (let tries = 0; tries < 8; tries += 1) {
      const revision = input.approvalRevision?.(scope) ?? null;
      const committed = await committedMode(target);
      if ((input.approvalRevision?.(scope) ?? null) === revision)
        return { committed, revision };
    }
    throw liveRunUnserved();
  };
  /**
   * Stops a run that cannot take its chat's committed mode: at the provider
   * first, synchronously, then in the ledger.
   */
  const stopLooser = async (
    target: DaemonChatSessionTarget,
    run: DaemonChatTurnRun | undefined,
  ): Promise<void> => {
    const { projectId, worktreeId, chatId } = target;
    const stopped = input.attempts.stopLive(
      { scope: { projectId, worktreeId }, chatId },
      run?.turnRunId,
    );
    if (stopped && run) await input.attempts.settleRun(run, 'cancelled');
  };

  /** Refuses before any commit when the chat has a live run. */
  const unbound = async (target: DaemonChatSessionTarget): Promise<void> => {
    if (await bound(target)) throw liveRunUnserved();
  };

  // A downgrade syncs before its commit and again after it, and an escalation
  // after its own, so two changes can interleave. They run one at a time per
  // chat, each reads the revision and the committed mode when it sends, and a
  // mode looser than the committed one is never sent. Nothing here waits for
  // an attempt's lock while a holder of that lock waits for this order.
  const syncApproval: NonNullable<
    DaemonChatLiveSessions['setLiveApprovalMode']
  > = ({ target, approvalMode, lowering, committed: saved }) =>
    inApprovalOrder(target, async () => {
      let run: DaemonChatTurnRun | undefined;
      try {
        run = await bound(target);
        if (!run) return;
        const worker = input.worker?.();
        const { committed, revision } = await approvalNow(target);
        const requested = WORKER_AGENT_APPROVAL_MODES.find(
          (value) => value === (saved ? committed : approvalMode),
        );
        const mode =
          requested && committed !== undefined && rank(committed) >= 0
            ? rank(committed) < rank(requested)
              ? WORKER_AGENT_APPROVAL_MODES[rank(committed)]
              : requested
            : undefined;
        if ((lowering || saved) && input.liveApprovalMode) {
          const live = input.liveApprovalMode(run.turnRunId);
          // A send narrower than its chat, or a newer change, already holds
          // the turn stricter: lowering the chat never widens it. A run the
          // worker does not hold has ended once the mode is saved; before
          // that the control below answers for it, and refuses the change.
          if (live === undefined ? saved : rank(live) < rank(mode)) return;
        }
        if (!worker?.control || !mode || revision === null)
          throw liveRunUnserved();
        const result = await worker.control(
          {
            turnRunId: run.turnRunId,
            control: {
              kind: 'approvalMode',
              mode,
              authorityRevision: revision,
            },
          },
          new AbortController().signal,
        );
        if (result.kind !== 'approvalMode' || result.mode !== mode)
          throw liveRunUnserved();
      } catch (error) {
        if (saved) await stopLooser(target, run).catch(() => undefined);
        throw error;
      }
    });

  const setLiveApprovalMode: NonNullable<
    DaemonChatLiveSessions['setLiveApprovalMode']
  > = (request) => {
    // Withdraw authority before even joining the queue. The pre-commit
    // change also covers a turn accepted during the write and its resync.
    const release =
      request.lowering || request.committed
        ? input.suspendDelegation?.(request.target)
        : undefined;
    const sync = syncApproval(request);
    if (release) {
      const settled = request.changeSettled ?? sync;
      void settled.then(release, release);
    }
    return sync;
  };

  return {
    listActiveSessions: async (scope) => {
      const chatIds = [
        ...new Set((await input.attempts.running(scope)).map((r) => r.chatId)),
      ];
      const repository = input.getRepository();
      const tabs =
        chatIds.length > 0 && repository
          ? (await repository.getState(scope, { chatIds })).tabsFile.tabs
          : [];
      return {
        activeChatIds: chatIds,
        sessions: chatIds.map((chatId) => {
          const tab = tabs.find(({ id }) => id === chatId);
          const model = tab?.kind === 'file' ? undefined : tab?.model;
          return {
            chatId,
            providerType:
              (tab?.kind === 'file' ? undefined : tab?.providerType) ??
              (model ? getProviderForModel(model) : undefined),
            ...(model && { model }),
            turnActive: true,
          };
        }),
      };
    },
    getContextUsage: async (target) => {
      await unbound(target);
      return null;
    },
    destroySession: async (target) => {
      // A run the worker accepted stops only through the provider stop port.
      if (await bound(target)) throw providerStopUnserved();
      return { destroyed: false };
    },
    syncModel: ({ target }) => unbound(target),
    setLiveApprovalMode,
    confirmLaunchedApproval: async (run) => {
      const target = { ...run.scope, chatId: run.chatId };
      let committed: string | undefined;
      try {
        ({ committed } = await approvalNow(target));
      } catch (error) {
        await stopLooser(target, run).catch(() => undefined);
        throw error;
      }
      if (input.liveApprovalMode) {
        const live = input.liveApprovalMode(run.turnRunId);
        // Ended, or not looser than its chat: nothing to send. An unreadable
        // mode ranks below every mode, so it goes on to the stop.
        if (live === undefined || rank(live) <= rank(committed)) return;
      }
      await setLiveApprovalMode({
        target,
        approvalMode: committed ?? '',
        committed: true,
      });
    },
    syncSettings: ({ target }) => unbound(target),
  };
}
