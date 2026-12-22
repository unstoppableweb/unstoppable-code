/**
 * A real `ChatStateService` over a temp V2 repository, for integration tests
 * outside `services/__tests__/chat-state-service.test.ts` (whose helpers are
 * closure-local). The callbacks match that file's `serviceWithRepository`
 * stubs; each scope gets its own storage files.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
  type ChatRuntimeStatus,
} from '@canopy/desktop-shared/types';
import {
  getChatQueueService,
  isMainChatQueueAdmitted,
} from '../../services/chat-queue-service';
import {
  createChatScopeRoute,
  type ChatScopeRoute,
  type DaemonChatScopeWrite,
} from '../../canopy-runtime/daemon-chat-scope-route';
import type { ChatScopeKey } from '../../services/chat-state-contracts';
import { ChatStateService } from '../../services/chat-state-service';
import { ChatStateV2Repository } from '../../services/chat-state-v2-repository';
import { getArchivedContainerDir } from '../../lib/paths';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';

export interface ChatStateServiceFixture {
  service: ChatStateService;
  repository: ChatStateV2Repository;
  /** Issues `chat.create_tab` for `chat-1` in the scope. */
  createChat(scope: ChatScopeKey): Promise<void>;
  /** Appends a user message and records the provider's acceptance of it as its turn. */
  acceptTurn(scope: ChatScopeKey, userMessageId: string): Promise<void>;
  /** Commits a provider runtime patch for `chat-1`. */
  setRuntime(
    scope: ChatScopeKey,
    status: ChatRuntimeStatus,
    activeUserMessageId: string | null,
  ): Promise<void>;
  dispose(): Promise<void>;
}

export function createChatStateServiceFixture(options?: {
  canonicalPaths?: true;
  /** The scope route the service fences through (default: its own). */
  scopeRoute?: ChatScopeRoute;
  /**
   * The compiled scope route, its daemon side answered in process: every
   * deletion fence begins, completes and wipes nothing. For a test with no
   * daemon process whose scopes the daemon owns under the compiled rows.
   */
  stubDaemonScope?: true;
  /**
   * CAN-6995: the storage stands in for core-daemon's, which the compiled
   * agent host rows hand the chats to: the repository writes as the daemon.
   * Absent, it writes as Electron main, which only rows that keep chats in
   * process admit.
   */
  daemonStorage?: true;
  /**
   * The ownership rows the repository admits its writes under (default: the
   * compiled rows), for a host whose rows keep chats in process.
   */
  ownershipRows?: readonly StorageOwnershipRow[];
}): ChatStateServiceFixture {
  const tempDir = mkdtempSync(join(tmpdir(), 'canopy-chat-state-fixture-'));
  const repository = new ChatStateV2Repository({
    ...(options?.daemonStorage && { writerPrincipal: 'daemon' as const }),
    ...(options?.ownershipRows && { ownershipRows: options.ownershipRows }),
    ...(options?.canonicalPaths
      ? {}
      : {
          resolvePaths: (
            scope,
          ): { tabs: string; archives: string; journal: string } => {
            const prefix = join(
              tempDir,
              `${scope.projectId}--${scope.worktreeId}`,
            );
            return {
              tabs: `${prefix}-chats.json`,
              archives: `${prefix}-archives.json`,
              journal: `${prefix}-journal.jsonl`,
            };
          },
        }),
  });
  let ids = 0;
  const service = new ChatStateService({
    repository,
    now: (): number => 1_786_104_000_000,
    createId: (): string => `event-${(ids += 1)}`,
    dispatch: (): Promise<void> => Promise.resolve(),
    onInputPickup: (): Promise<void> => Promise.resolve(),
    authorizeSend: (): Promise<void> => Promise.resolve(),
    approvePlanReview: (): Promise<boolean> => Promise.resolve(true),
    withPlanReviewRevision: async <T>(
      _request: unknown,
      commit: () => Promise<T>,
    ): Promise<{ accepted: true; result: T }> => ({
      accepted: true,
      result: await commit(),
    }),
    cleanupSession: (): Promise<void> => Promise.resolve(),
    // Fixture commands must not start the host's observability disk writer.
    recordDiagnostic: (): void => undefined,
    ...(options?.scopeRoute && { scopeRoute: options.scopeRoute }),
    ...(options?.stubDaemonScope && {
      scopeRoute: createChatScopeRoute({ daemon: stubDaemonChatScopeWrite }),
    }),
  });

  return {
    service,
    repository,
    async createChat(scope): Promise<void> {
      const result = await service.command({
        schemaVersion: 1,
        commandId: `create-${scope.worktreeId}`,
        ...scope,
        command: {
          type: 'chat.create_tab',
          tabId: 'chat-1',
          title: 'Durable chat',
          providerType: 'claude',
          model: 'claude-opus-4-6',
        },
      });
      if (result.outcome !== 'applied')
        throw new Error(`chat.create_tab was ${result.outcome}`);
    },
    async acceptTurn(scope, userMessageId): Promise<void> {
      await repository.transact(
        scope,
        [
          {
            type: 'message.upserted',
            chatId: 'chat-1',
            message: {
              id: userMessageId,
              role: 'user',
              timestamp: 1,
              blocks: [{ type: 'text', text: 'Question' }],
            },
          },
        ],
        { source: 'migration' },
      );
      await service.ingestProviderEvent({
        ...scope,
        chatId: 'chat-1',
        mutationId: `chat-1:${userMessageId}:accepted`,
        turnUserMessageId: userMessageId,
        data: {
          type: CANOPY_USER_PROMPT_ACCEPTED_EVENT_TYPE,
          canopy_turn_user_message_id: userMessageId,
        },
      });
    },
    async setRuntime(scope, status, activeUserMessageId): Promise<void> {
      await repository.transact(
        scope,
        [
          {
            type: 'runtime.patched',
            chatId: 'chat-1',
            runtime: {
              status,
              ...(activeUserMessageId
                ? {
                    activeTurn: {
                      userMessageId: activeUserMessageId,
                      startedAt: 1,
                    },
                  }
                : {}),
              queuedMessageIds: [],
            },
          },
        ],
        { source: 'provider' },
      );
    },
    async dispose(): Promise<void> {
      // Main builds its chat queue only while chats stay in process; once
      // the compiled rows route chats to the daemon, getChatQueueService()
      // refuses, and there is no main queue to reset.
      if (isMainChatQueueAdmitted()) getChatQueueService().resetForTests();
      await repository.drainAll();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

let stubFences = 0;
/** Answers each routed scope instruction as an applied no-op. */
export const stubDaemonChatScopeWrite: DaemonChatScopeWrite = (
  operation,
  params,
  attempt,
) => {
  attempt.markReached();
  attempt.markDispatched();
  switch (operation) {
    case 'core.chat.scope.deletion.begin':
      return Promise.resolve({
        fenceId: `stub-fence-${(stubFences += 1)}`,
      } as never);
    case 'core.chat.scope.deletion.complete':
      return Promise.resolve({
        outcome: 'applied',
        removedChatIds: [],
      } as never);
    // CAN-9912 L6: an archive capture inside a fence, of a scope with no
    // chats on this stub daemon: like core-daemon, it publishes the empty
    // chat storage into the archived container.
    case 'core.chat.scope.capture':
      return stubArchiveCapture(params);
    default:
      return Promise.resolve({} as never);
  }
};

async function stubArchiveCapture(params: unknown): Promise<never> {
  const { scope, destination } = params as {
    scope: ChatScopeKey;
    destination: { kind: string; projectId: string; containerId: string };
  };
  if (destination.kind === 'archivedContainer') {
    const repository = new ChatStateV2Repository({ writerPrincipal: 'daemon' });
    try {
      await repository.captureArchivedScope(
        scope,
        getArchivedContainerDir(destination.projectId, destination.containerId),
        false,
        true,
        { check: () => {}, beforePublish: () => {}, checkCount: () => {} },
        // As core-daemon stores it: under the container ID desktop reads.
        destination.containerId,
      );
    } finally {
      await repository.drainAll();
    }
  }
  return {
    location: destination,
    capturedChatIds: [],
    capturedArchiveIds: [],
  } as never;
}
