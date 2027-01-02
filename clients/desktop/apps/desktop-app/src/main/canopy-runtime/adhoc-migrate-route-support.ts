import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type { ChatAdhocMigrateTabsRequest } from '@canopy/desktop-shared/types';
import type {
  CanopyCallerDescriptor,
  CoreChatTabsAdhocMigrateParams,
  CoreChatTabsAdhocMigrateResult,
} from '@canopy/protocol/canopy-core';
import type { forkCodexThreadForNewChat } from './daemon-codex-thread-fork-route';
import { isDaemonRoutableWindowSender } from './daemon-routable-caller';
import {
  assertDaemonChatWriter,
  typedChatDaemonError,
} from './daemon-chat-session';

export const OPERATION = 'core.chat.tabs.adhocMigrate';

export const DEFINITIVE_REFUSAL_KINDS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'unauthenticated',
  'permission_denied',
  'not_found',
  'failed_precondition',
  'capability_unavailable',
]);

const migrationScopeLocks = new Map<string, Promise<void>>();

export interface ChatAdhocMigrateDaemonSession {
  instruction(
    operation: typeof OPERATION,
    params: CoreChatTabsAdhocMigrateParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<CoreChatTabsAdhocMigrateResult>;
  readonly signal?: AbortSignal;
}

export interface ChatAdhocMigrateRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly session?: () => Promise<ChatAdhocMigrateDaemonSession>;
  readonly caller?: CanopyCallerDescriptor;
  readonly senderId?: number;
  readonly remoteBridge?: boolean;
  readonly requireIdleSource?: boolean;
  readonly moveId?: string;
  readonly undoMoveIds?: readonly string[];
  readonly reportCopies?: boolean;
  readonly forkCodexThread?: typeof forkCodexThreadForNewChat;
  readonly nextId?: () => string;
  readonly isPrimaryChat?: (
    projectId: string,
    worktreeId: string,
    chatId: string,
  ) => boolean;
}

export function migrationScopePairKey(
  params: CoreChatTabsAdhocMigrateParams,
): string {
  return JSON.stringify([
    params.source.workspaceId,
    params.source.worktreeId,
    params.destination.workspaceId,
    params.destination.worktreeId,
  ]);
}

export function assertMigrationNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The migration was cancelled.',
      retry: { kind: 'never' },
    });
  }
}

export async function withMigrationScopeLock<T>(
  key: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  assertMigrationNotCancelled(signal);
  const previous = migrationScopeLocks.get(key) ?? Promise.resolve();
  let release = (): void => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  migrationScopeLocks.set(key, tail);
  try {
    await previous;
    assertMigrationNotCancelled(signal);
    return await fn();
  } finally {
    release();
    if (migrationScopeLocks.get(key) === tail) {
      migrationScopeLocks.delete(key);
    }
  }
}

export function mapAdhocMigrateRouteError(error: unknown): unknown {
  if (error instanceof CanopyOutcomeUnknownError) return error;
  const typed = typedChatDaemonError(error);
  if (typed instanceof CanopyOperationError) return typed;
  if (typed instanceof PrimaryChatProtectedError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.chat.primaryProtected',
        message: 'A Primary chat cannot be migrated.',
        details: { reason: 'primary_chat_protected', operation: 'move' },
        retry: { kind: 'never' },
      },
      typed,
    );
  }
  if (typed instanceof Error && typed.message === 'Chat scope is draining') {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.chat.scope.deleting',
        message: 'The chat scope is being deleted.',
        retry: { kind: 'never' },
      },
      typed,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'Chat tab metadata could not be read before migration.',
      retry: { kind: 'same_request' },
    },
    typed,
  );
}

export function toParams(
  req: ChatAdhocMigrateTabsRequest,
): CoreChatTabsAdhocMigrateParams {
  return {
    source: {
      workspaceId: req.sourceWorkspaceId,
      worktreeId: req.sourceWorktreeId,
    },
    destination: {
      workspaceId: req.destinationWorkspaceId,
      worktreeId: req.destinationWorktreeId,
    },
    filePathRewrites: req.filePathRewrites.map(({ fromRoot, toRoot }) => ({
      fromRoot,
      toRoot,
    })),
    selectedRepoIdRewrites: Object.entries(req.selectedRepoIdRewrites).map(
      ([sourceRepoId, destinationRepoId]) => ({
        sourceRepoId,
        destinationRepoId,
      }),
    ),
    ...(req.sourceRootRepoIdRewrite !== undefined
      ? { sourceRootRepoIdRewrite: req.sourceRootRepoIdRewrite }
      : {}),
  };
}

export function assertAdhocMigrateCaller(
  caller: CanopyCallerDescriptor | undefined,
  senderId: number | undefined,
  remoteBridge: boolean | undefined,
): void {
  if (remoteBridge === true) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This caller cannot use the daemon chat host.',
      details: {
        reason: 'remote_authorization_unbound',
        operation: OPERATION,
      },
      retry: { kind: 'never' },
    });
  }
  assertDaemonChatWriter(caller, OPERATION);
  if (
    senderId !== undefined &&
    (caller === undefined || !isDaemonRoutableWindowSender(caller, senderId))
  ) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'This caller cannot use the daemon chat host.',
      details: {
        reason: 'caller_unbound',
        operation: OPERATION,
      },
      retry: { kind: 'never' },
    });
  }
}
