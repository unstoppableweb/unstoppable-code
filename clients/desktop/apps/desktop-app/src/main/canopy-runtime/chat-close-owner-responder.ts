import {
  buildSessionKey,
  chatCloseBlockReason,
  chatHasNativeBackgroundWork,
  destroySession,
  markChatSessionIdle,
  markSessionTeardownCause,
} from '@canopy/core-runtime/node/agent/session';
import type {
  ChatCloseOwnerBlockReason,
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import { revokeClosedChatSecretsDurably } from '../agent-secrets/lifecycle';
import {
  ARCHIVE_RELOAD_REASON,
  deferredToolsReloadCoordinator,
} from '../deferred-tools/reload-coordinator';
import type * as Watchers from '../app-advisor/watchers';
import type * as ArchiveBookkeeping from '../lib/chat-archive-bookkeeping';
import { chatCloseReplay, captureCloseSession } from '../lib/chat-close-replay';
import { logMainProcessError } from '../lib/main-process-logging';
import type { DaemonPipelineOwnerAnswer } from '../pipelines/daemon-pipeline-owner';

export interface ChatCloseOwnerHost {
  closeBlockReason(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<ChatCloseOwnerBlockReason | null>;
  closeDelegations(
    target: ChatCloseTarget,
    signal?: AbortSignal,
  ): Promise<void>;
  revokeSecrets(
    target: ChatCloseTarget,
    cutoffMs?: number,
    closeId?: string,
  ): Promise<void>;
  handback(target: ChatCloseTarget, archivedAt: string): Promise<boolean>;
  teardown(
    target: ChatCloseTarget,
    options: { keepSession: boolean; archived: boolean },
    signal?: AbortSignal,
  ): Promise<void>;
}

export interface ChatCloseTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

function owner(value: WorkerPipelineOwnerResult): DaemonPipelineOwnerAnswer {
  return { result: { status: 'owner', value } };
}

const UNHANDLED: DaemonPipelineOwnerAnswer = {
  result: {
    status: 'failure',
    failureReason: null,
    message: 'This chat close request is not served here.',
    outputs: {},
  },
};

export interface ChatCloseTeardownPort {
  teardownChatClosedOnDaemon(
    target: ChatCloseTarget,
    keepSession: boolean,
    signal?: AbortSignal,
  ): Promise<void>;
}

interface ChatCloseOwnerPorts {
  getPort?: () => Partial<ChatCloseTeardownPort> | null;
  hasTerminalTurn(target: ChatCloseTarget): Promise<boolean>;
  holdsUnopenedTurn?(target: ChatCloseTarget): Promise<boolean>;
  loadBookkeeping(): Promise<typeof ArchiveBookkeeping>;
  loadWatchers?(): Promise<typeof Watchers>;
}

export function createElectronChatCloseOwnerHost(
  ports: ChatCloseOwnerPorts,
): ChatCloseOwnerHost {
  return {
    closeBlockReason: async (projectId, worktreeId, chatId) => {
      const live = chatCloseBlockReason(projectId, worktreeId, chatId);
      if (live) return live;
      const target = { projectId, worktreeId, chatId };
      if (await ports.hasTerminalTurn(target)) return 'terminal';
      return (await ports.holdsUnopenedTurn?.(target)) ? 'terminal' : null;
    },
    closeDelegations: async (target, signal) => {
      if (ports.getPort?.()?.teardownChatClosedOnDaemon) return;
      const { closeDelegationScopeForDaemonChat } =
        await import('../agents/delegation/lifecycle');
      signal?.throwIfAborted();
      await closeDelegationScopeForDaemonChat(target, signal);
    },
    revokeSecrets: (target, cutoffMs, closeId) =>
      revokeClosedChatSecretsDurably(target, cutoffMs, closeId),
    handback: async (target, archivedAt) => {
      const { recordChatArchiveHandback } = await ports.loadBookkeeping();
      return recordChatArchiveHandback(target, archivedAt);
    },
    teardown: async (target, { keepSession, archived }, signal) => {
      const replay = chatCloseReplay(signal);
      const currentSession = captureCloseSession(target, signal);
      if (signal?.aborted) return;
      let retired: Promise<boolean> | undefined;
      if (signal && archived && !keepSession) {
        deferredToolsReloadCoordinator.captureCancellation(
          target,
          ARCHIVE_RELOAD_REASON,
        )();
        const watchers = await (
          ports.loadWatchers?.() ?? import('../app-advisor/watchers')
        ).catch((error: unknown) => {
          logMainProcessError(
            '[chat-close] Could not load delegate watchers',
            error,
          );
          return undefined;
        });
        while (replay?.paused) await replay.paused;
        if (signal.aborted) return;
        const retireWatchers = async (): Promise<boolean> => {
          if (!watchers) return false;
          const service = watchers.getAppAdvisorWatcherService();
          const ids = await service.captureDelegateWatcherIds(target);
          if (replay?.isOrphan) return false;
          await service.removeDelegateWatchersForChat(
            target,
            undefined,
            undefined,
            ids,
          );
          return true;
        };
        if (!replay?.isOrphan)
          retired = retireWatchers().catch((error: unknown) => {
            logMainProcessError(
              '[chat-close] Could not retire delegate watchers',
              error,
            );
            return false;
          });
      }
      const bookkeeping = signal ? undefined : await ports.loadBookkeeping();
      while (replay?.paused) await replay.paused;
      if (signal?.aborted) return;
      if (archived && !keepSession) {
        if (currentSession()) {
          try {
            markSessionTeardownCause(
              buildSessionKey(
                target.projectId,
                target.worktreeId,
                target.chatId,
              ),
              'archive',
            );
          } catch {}
        }
        if (signal?.aborted) return;
        bookkeeping?.cancelArchivedChatDeferredToolsReload(target);
      }
      if (!keepSession) {
        const { forgetMainHostedChats } =
          await import('./daemon-chat-provider-event-route');
        while (replay?.paused) await replay.paused;
        if (signal?.aborted) return;
        if (!replay?.isOrphan || currentSession())
          forgetMainHostedChats(target);
      }
      const closeSession = async (): Promise<void> => {
        if (!currentSession()) return;
        if (signal?.aborted) return;
        const service = ports.getPort?.();
        if (service?.teardownChatClosedOnDaemon)
          await service.teardownChatClosedOnDaemon(target, keepSession, signal);
        else if (keepSession) {
          const { releaseArchivedChatSessionWhenIdle } =
            await import('../lib/archived-chat-session-release');
          while (replay?.paused) await replay.paused;
          if (!currentSession()) return;
          markChatSessionIdle(
            target.projectId,
            target.worktreeId,
            target.chatId,
          );
          releaseArchivedChatSessionWhenIdle(target, 'daemon');
        } else
          await destroySession(
            target.projectId,
            target.worktreeId,
            target.chatId,
            {
              retainDelegations: true,
            },
          );
      };
      const [session, watchers] = await Promise.allSettled([
        closeSession(),
        retired,
      ]);
      if (session.status === 'rejected')
        throw session.reason instanceof Error
          ? session.reason
          : new Error('Session cleanup failed');
      if (watchers.status === 'rejected' || watchers.value === false)
        throw new Error('Delegate watcher cleanup failed');
      while (replay?.paused) await replay.paused;
      if (archived && !keepSession)
        await bookkeeping?.removeArchivedChatDelegateWatchers(target);
    },
  };
}

export async function answerChatCloseOwnerRequest(
  envelope: Pick<WorkerPipelineHostRequest, 'request'>,
  host: ChatCloseOwnerHost,
  signal?: AbortSignal,
): Promise<DaemonPipelineOwnerAnswer> {
  const request = envelope.request;
  switch (request.action) {
    case 'owner.chat.close.prepare': {
      const blocked: { chatId: string; reason: ChatCloseOwnerBlockReason }[] =
        [];
      const ids = new Set(request.chatIds);
      for (const chatId of ids) {
        signal?.throwIfAborted();
        const reason = await host.closeBlockReason(
          request.projectId,
          request.worktreeId,
          chatId,
        );
        signal?.throwIfAborted();
        if (reason) blocked.push({ chatId, reason });
      }
      if (!request.keepSession && blocked.length === 0) {
        const { projectId, worktreeId } = request;
        for (const chatId of ids) {
          signal?.throwIfAborted();
          await host.closeDelegations(
            { projectId, worktreeId, chatId },
            signal,
          );
          signal?.throwIfAborted();
        }
      }
      return owner({ kind: 'chat.close.prepare', blocked });
    }
    case 'owner.chat.backgroundWork.read': {
      const { projectId, worktreeId, chatId } = request;
      return owner({
        kind: 'chat.backgroundWork.read',
        running: chatHasNativeBackgroundWork(projectId, worktreeId, chatId),
      });
    }
    case 'owner.chat.close.revokeSecrets': {
      const target = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      };
      try {
        await host.revokeSecrets(target, request.cutoffMs, request.closeId);
        return owner({ kind: 'chat.close.revokeSecrets', revoked: true });
      } catch (error) {
        logMainProcessError(
          "[chat-close] Couldn't delete a chat's secrets after core-daemon closed it",
          error,
        );
        return owner({ kind: 'chat.close.revokeSecrets', revoked: false });
      }
    }
    case 'owner.chat.close.handback': {
      const { projectId, worktreeId, chatId, archivedAt } = request;
      const recorded = await host.handback(
        { projectId, worktreeId, chatId },
        archivedAt,
      );
      return owner({ kind: 'chat.close.handback', recorded });
    }
    case 'owner.chat.close.teardown': {
      const target = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      };
      try {
        await host.teardown(
          target,
          {
            keepSession: request.keepSession,
            archived: request.archived,
          },
          signal,
        );
        return owner({
          kind: 'chat.close.teardown',
          settled: !signal?.aborted,
        });
      } catch (error) {
        logMainProcessError(
          `[chat-close] Couldn't tear down ${target.worktreeId}/${target.chatId} after core-daemon closed it`,
          error,
        );
        return owner({ kind: 'chat.close.teardown', settled: false });
      }
    }
    default:
      return UNHANDLED;
  }
}
