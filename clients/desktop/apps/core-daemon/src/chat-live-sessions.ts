import {
  WORKER_AGENT_APPROVAL_MODES,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { TurnControlWorker } from '@canopy/core-runtime/node/agent/turns';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { getProviderForModel } from './chat-repository-port';
import { lowerDaemonChatCodexBackgroundMode } from './chat-codex-background-work';
import {
  daemonClaudeKeptSessions,
  type DaemonClaudeKeptSessions,
} from './agent-claude-kept-sessions';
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

function liveRunUnserved(): Error {
  return daemonChatExecutionUncomposed(
    'The daemon does not serve live changes to a running chat turn yet.',
  );
}

interface LiveScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export function createDaemonChatLiveSessions(input: {
  readonly attempts: Pick<
    DaemonChatTurnAttempts,
    | 'running'
    | 'stopLive'
    | 'settleRun'
    | 'unconfirmedUnderWay'
    | 'launching'
    | 'spentHandoffs'
  >;
  readonly suspendDelegation?: (
    target: DaemonChatSessionTarget,
  ) => (() => void) | undefined;
  readonly approvalRevision?: (scope: WorkerAgentTurnScope) => number | null;
  readonly worker?: () => Partial<TurnControlWorker> | undefined;
  readonly liveApprovalMode?: (turnRunId: string) => string | undefined;
  readonly handedOffChats?: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => readonly string[];
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly keptSessions?: () => DaemonClaudeKeptSessions;
  readonly sameScope?: (a: LiveScope, b: LiveScope) => boolean;
}): DaemonChatLiveSessions {
  const kept = input.keptSessions ?? daemonClaudeKeptSessions;
  const sameScope =
    input.sameScope ??
    ((a: LiveScope, b: LiveScope): boolean =>
      a.projectId === b.projectId && a.worktreeId === b.worktreeId);
  const bound = async (
    target: DaemonChatSessionTarget,
  ): Promise<DaemonChatTurnRun | undefined> =>
    (await input.attempts.running(target)).find(
      ({ chatId }) => chatId === target.chatId,
    );
  const boundHere = async (
    target: DaemonChatSessionTarget,
  ): Promise<DaemonChatTurnRun | undefined> =>
    (await input.attempts.running(target)).find(
      ({ chatId, host }) =>
        chatId === target.chatId && host !== 'electron_main',
    );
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
  const lowerLateKept = async (
    target: DaemonChatSessionTarget,
    changed: string | undefined,
  ): Promise<void> => {
    const holder = kept();
    const { projectId, worktreeId, chatId } = target;
    const chat = { projectId, worktreeId, chatId };
    if (!holder.isKept(chat)) return;
    const committed = await approvalNow(target).then(
      (now) => now.committed,
      () => undefined,
    );
    const mode = WORKER_AGENT_APPROVAL_MODES.find(
      (value) => value === (committed ?? changed),
    );
    if (mode) await holder.lowerApproval(chat, mode);
  };
  const stopLooser = async (
    target: DaemonChatSessionTarget,
    run: DaemonChatTurnRun | undefined,
  ): Promise<void> => {
    const { projectId, worktreeId, chatId } = target;
    const stopped = input.attempts.stopLive(
      { scope: { projectId, worktreeId }, chatId },
      run?.turnRunId,
    );
    if (stopped && run)
      await input.attempts.settleRun(
        run.unconfirmed ? { ...run, revoked: true } : run,
        'cancelled',
      );
  };

  const unbound = async (target: DaemonChatSessionTarget): Promise<void> => {
    if (await bound(target)) throw liveRunUnserved();
  };

  const syncApproval: NonNullable<
    DaemonChatLiveSessions['setLiveApprovalMode']
  > = ({ target, approvalMode, lowering, committed: saved }) =>
    inApprovalOrder(target, async () => {
      const keptChat = {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      };
      const holder = kept();
      const lower =
        lowering || saved
          ? WORKER_AGENT_APPROVAL_MODES.find((value) => value === approvalMode)
          : undefined;
      if (lower) lowerDaemonChatCodexBackgroundMode(keptChat, lower);
      if ((lowering || saved) && holder.isKept(keptChat)) {
        if (lower) await holder.lowerApproval(keptChat, lower);
        if (holder.wakeRunning(keptChat)) return;
      }
      if (lowering || saved)
        for (const { turnRunId, settled } of input.attempts.spentHandoffs?.({
          scope: {
            projectId: target.projectId,
            worktreeId: target.worktreeId,
          },
          chatId: target.chatId,
        }) ?? []) {
          const live = input.liveApprovalMode?.(turnRunId);
          if (live === undefined || rank(live) > rank(approvalMode))
            await settled;
        }
      let run: DaemonChatTurnRun | undefined;
      try {
        run = await boundHere(target);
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
        if (run.unconfirmed && input.liveApprovalMode) {
          const live = input.liveApprovalMode(run.turnRunId);
          if (live === undefined || rank(live) <= rank(mode)) return;
        } else if ((lowering || saved) && input.liveApprovalMode) {
          const live = input.liveApprovalMode(run.turnRunId);
          if (live === undefined ? saved : rank(live) < rank(mode)) return;
        }
        if (run.scoped && mode !== undefined && mode !== 'ask') return;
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
        if (run?.unconfirmed) {
          await stopLooser(target, run).catch(() => undefined);
          return;
        }
        if (saved) await stopLooser(target, run).catch(() => undefined);
        throw error;
      } finally {
        if (saved) await lowerLateKept(target, approvalMode);
      }
    });

  const setLiveApprovalMode: NonNullable<
    DaemonChatLiveSessions['setLiveApprovalMode']
  > = (request) => {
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
        ...new Set([
          ...(await input.attempts.running(scope)).map((r) => r.chatId),
          ...(input.handedOffChats?.(scope) ?? []),
        ]),
      ];
      const keptBusy = kept()
        .busyChats(scope)
        .filter(({ chatId }) => !chatIds.includes(chatId));
      const repository = input.getRepository();
      const tabs =
        chatIds.length > 0 && repository
          ? (await repository.getState(scope, { chatIds })).tabsFile.tabs
          : [];
      return {
        activeChatIds: [...chatIds, ...keptBusy.map(({ chatId }) => chatId)],
        sessions: [
          ...keptBusy.map((busy) => ({
            chatId: busy.chatId,
            providerType: 'claude',
            executionHarness: 'claude',
            turnActive: busy.wakeRunning || busy.answerPending,
            activeBackgroundTaskCount: busy.liveTaskCount,
          })),
          ...chatIds.map((chatId) => {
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
        ],
      };
    },
    getContextUsage: async (target) => {
      await unbound(target);
      return null;
    },
    destroySession: async (target) => {
      if (await bound(target)) throw providerStopUnserved();
      const keptChat = {
        projectId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      };
      const holder = kept();
      if (!holder.isKept(keptChat)) return { destroyed: false };
      await holder.end(keptChat);
      return { destroyed: true };
    },
    unconfirmedUnderWay: ({ projectId, worktreeId, chatId }) =>
      input.attempts.unconfirmedUnderWay?.({
        scope: { projectId, worktreeId },
        chatId,
      }) === true,
    launching: (attemptRef) => input.attempts.launching(attemptRef),
    keptWorkChats: (scope) => {
      const answers = new Map<string, boolean>();
      for (const { chatId, answering } of kept().closeHolds((chat) =>
        sameScope(chat, scope),
      ))
        answers.set(chatId, answering || answers.get(chatId) === true);
      return Array.from(answers, ([chatId, answering]) => ({
        chatId,
        ...(answering && { answering }),
      }));
    },
    keptWorkRefusesClose: (target, autoArchive) =>
      kept()
        .closeHolds(
          (chat) => chat.chatId === target.chatId && sameScope(chat, target),
        )
        .some(
          ({ blocksClose, answering }) =>
            blocksClose || (autoArchive && answering),
        ),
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
        if (live === undefined) return lowerLateKept(target, committed);
        if (rank(live) <= rank(committed)) return;
      }
      await setLiveApprovalMode({
        target,
        approvalMode: committed ?? '',
        committed: true,
      });
    },
    syncSettings: async ({ target, fields }) => {
      if (fields.includes('planMode')) {
        const keptChat = {
          projectId: target.projectId,
          worktreeId: target.worktreeId,
          chatId: target.chatId,
        };
        const holder = kept();
        if (holder.isKept(keptChat)) {
          const repository = input.getRepository();
          const tab = repository
            ? (
                await repository.getState(
                  {
                    projectId: target.projectId,
                    worktreeId: target.worktreeId,
                  },
                  { chatIds: [target.chatId] },
                )
              ).tabsFile.tabs.find(({ id }) => id === target.chatId)
            : undefined;
          if (!tab || tab.kind === 'file' || tab.planMode === true)
            await holder.end(keptChat, 'plan-on');
        }
      }
      await unbound(target);
    },
  };
}
