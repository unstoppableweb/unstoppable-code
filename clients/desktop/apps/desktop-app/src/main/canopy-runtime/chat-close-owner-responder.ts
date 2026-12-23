import {
  buildSessionKey,
  chatCloseBlockReason,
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
import type * as ArchiveBookkeeping from '../lib/chat-archive-bookkeeping';
import { logMainProcessError } from '../lib/main-process-logging';
import type { DaemonPipelineOwnerAnswer } from '../pipelines/daemon-pipeline-owner';

/*
 * CAN-9908: Electron main's answers to core-daemon's chat close hooks
 * (`owner.chat.close.*`, scope `core:chat-close`). The daemon commits chat
 * closes for every client; what only main holds runs here:
 * - `prepare`: the live close-blocking work main's own close checks
 *   (live delegates, close-blocking background work, a running Claude
 *   terminal automation turn), then fence manual delegation scopes before
 *   the daemon commits;
 * - `revokeSecrets`: deletes a closed chat's agent secrets from main's vault,
 *   durably, before it answers `revoked: true`;
 * - `handback`: the Ledger session-end intent keyed by the committed archive time;
 * - `teardown`: the provider session and held sends main keeps for the
 *   closed chat, plus an archived chat's deferred-tools reload and delegate
 *   watchers, as the `chat:archive-tab` and in-process close paths do.
 */

export interface ChatCloseOwnerHost {
  closeBlockReason(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): Promise<ChatCloseOwnerBlockReason | null>;
  closeDelegations(target: ChatCloseTarget): Promise<void>;
  revokeSecrets(target: ChatCloseTarget): Promise<void>;
  handback(target: ChatCloseTarget, archivedAt: string): Promise<boolean>;
  teardown(
    target: ChatCloseTarget,
    options: { keepSession: boolean; archived: boolean },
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

/** Main supplies the admitted service only while it hosts chat state. */
export interface ChatCloseTeardownPort {
  teardownChatClosedOnDaemon(
    target: ChatCloseTarget,
    keepSession: boolean,
  ): Promise<void>;
}

interface ChatCloseOwnerPorts {
  getPort?: () => Partial<ChatCloseTeardownPort> | null;
  hasTerminalTurn(target: ChatCloseTarget): Promise<boolean>;
  loadBookkeeping(): Promise<typeof ArchiveBookkeeping>;
}

/** Resolve the same admitted port as the desktop runtime at teardown time. */
export function createElectronChatCloseOwnerHost(
  ports: ChatCloseOwnerPorts,
): ChatCloseOwnerHost {
  return {
    closeBlockReason: async (projectId, worktreeId, chatId) => {
      const live = chatCloseBlockReason(projectId, worktreeId, chatId);
      if (live) return live;
      return (await ports.hasTerminalTurn({ projectId, worktreeId, chatId }))
        ? 'terminal'
        : null;
    },
    closeDelegations: async (target) => {
      // An admitted service already closes delegations in cleanupSession.
      // Without one, even a cold scope may still have daemon-owned work.
      if (ports.getPort?.()?.teardownChatClosedOnDaemon) return;
      const { closeDelegationScopeForDaemonChat } =
        await import('../agents/delegation/lifecycle');
      await closeDelegationScopeForDaemonChat(target);
    },
    revokeSecrets: (target) => revokeClosedChatSecretsDurably(target),
    handback: async (target, archivedAt) => {
      const { recordChatArchiveHandback } = await ports.loadBookkeeping();
      return recordChatArchiveHandback(target, archivedAt);
    },
    teardown: async (target, { keepSession, archived }) => {
      const bookkeeping = await ports.loadBookkeeping();
      if (archived && !keepSession) {
        try {
          markSessionTeardownCause(
            buildSessionKey(target.projectId, target.worktreeId, target.chatId),
            'archive',
          );
        } catch {
          // Session-cause bookkeeping never blocks a close's teardown.
        }
        bookkeeping.cancelArchivedChatDeferredToolsReload(target);
      }
      // Once the daemon hosts chats main never builds its chat state service:
      // then only the process session registry holds the chat's session.
      const service = ports.getPort?.();
      if (service?.teardownChatClosedOnDaemon)
        await service.teardownChatClosedOnDaemon(target, keepSession);
      else if (keepSession) {
        const { releaseArchivedChatSessionWhenIdle } =
          await import('../lib/archived-chat-session-release');
        markChatSessionIdle(target.projectId, target.worktreeId, target.chatId);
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
      if (archived && !keepSession)
        await bookkeeping.removeArchivedChatDelegateWatchers(target);
    },
  };
}

/** Answers one `core:chat-close` owner request. */
export async function answerChatCloseOwnerRequest(
  envelope: Pick<WorkerPipelineHostRequest, 'request'>,
  host: ChatCloseOwnerHost,
): Promise<DaemonPipelineOwnerAnswer> {
  const request = envelope.request;
  switch (request.action) {
    case 'owner.chat.close.prepare': {
      const blocked: { chatId: string; reason: ChatCloseOwnerBlockReason }[] =
        [];
      const ids = new Set(request.chatIds);
      for (const chatId of ids) {
        // An unreadable check fails the request: the daemon then commits nothing.
        const reason = await host.closeBlockReason(
          request.projectId,
          request.worktreeId,
          chatId,
        );
        if (reason) blocked.push({ chatId, reason });
      }
      // Check the whole batch before closing any scope. A failed fence
      // rejects prepare, so the daemon cannot commit or start teardown.
      if (!request.keepSession && blocked.length === 0) {
        const { projectId, worktreeId } = request;
        for (const chatId of ids)
          await host.closeDelegations({ projectId, worktreeId, chatId });
      }
      return owner({ kind: 'chat.close.prepare', blocked });
    }
    case 'owner.chat.close.revokeSecrets': {
      const target = {
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        chatId: request.chatId,
      };
      try {
        await host.revokeSecrets(target);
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
        await host.teardown(target, {
          keepSession: request.keepSession,
          archived: request.archived,
        });
        return owner({ kind: 'chat.close.teardown', settled: true });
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
