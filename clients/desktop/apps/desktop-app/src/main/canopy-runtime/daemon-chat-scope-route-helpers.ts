import {
  CanopyClientError,
  type AgentHostWriteAttempt,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  CanopySchemaInput,
  CanopySchemaOutput,
} from '@canopy/protocol/canopy-core';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { chatScopeWritesUnservedError } from './daemon-chat-scope-owner';

// The scope operations stay out of the composed core registries (scope.ts),
// so their types come from their own definitions.
export type ScopeDefinitions = typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS;
export type ScopeParams<Name extends ScopeOperation> = CanopySchemaInput<
  ScopeDefinitions[Name]['params']
>;
export type ScopeResult<Name extends ScopeOperation> = CanopySchemaOutput<
  ScopeDefinitions[Name]['result']
>;

export type StagingLocation = Extract<
  ScopeParams<'core.chat.scope.import'>['source'],
  { kind: 'staging' }
>;
export type StagingCapture = ScopeResult<'core.chat.scope.capture'> & {
  location: StagingLocation;
};

export type ScopeOperation =
  | 'core.chat.scope.capture'
  | 'core.chat.scope.import'
  | 'core.chat.scope.flush'
  | 'core.chat.scope.deletion.begin'
  | 'core.chat.scope.deletion.complete'
  | 'core.chat.scope.deletion.abort';

/** One routed scope instruction's daemon side; tests inject them. */
export type DaemonChatScopeWrite = <Name extends ScopeOperation>(
  operation: Name,
  params: ScopeParams<Name>,
  attempt: AgentHostWriteAttempt,
) => Promise<ScopeResult<Name>>;

export interface ChatScopeRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatScopeWrite;
  readonly platform?: () => PlatformOperatingSystem | null;
  /** A project's registered workspace type; tests inject it. */
  readonly workspaceType?: (projectId: string) => WorkspaceType | null;
  /** Whether main's registry has published a complete index; tests inject it. */
  readonly registryComplete?: () => boolean;
  /** Whether main's code review registry holds this key; tests inject it. */
  readonly hasCodeReviewRow?: (scopeKey: string) => boolean;
}

export type ScopeKey = {
  readonly projectId: string;
  readonly worktreeId: string;
};

/**
 * CAN-9908 fix round 1 (S-I2): the caller's hold on a daemon fence while its
 * operation runs.
 */
export interface ChatScopeFenceHold {
  /**
   * Resolves only while the daemon still holds the fence for this caller:
   * a renewal that failed, or a flush inside the fence that finds it gone
   * (expired, its lease ended, the daemon restarted), rejects with that
   * typed failure. A caller runs it before each step it cannot undo.
   */
  assertHeld(): Promise<void>;
  /**
   * CAN-9912 L6: `core.chat.scope.capture` of the fence's scope into the
   * archived container of the same id, inside this fence (a worktree
   * archive under its removal's `service` fence). Any other container is
   * refused before any call.
   */
  readonly captureArchivedContainer: ArchiveChatCapture;
}

/** How a daemon fence is begun, held and ended (CAN-9908 fix round 1). */
export interface ChatScopeFenceOptions {
  /**
   * The begin stops the scope's live turns on the daemon and waits for them
   * to settle, instead of refusing them (a worktree removal's owner-side
   * teardown, after admission closed and before the fence holds).
   */
  readonly teardownLiveTurns?: boolean;
  /**
   * Renews the fence (a flush inside it) every third of its lifetime while
   * the operation runs, so it lasts the whole callback; a failed renewal
   * makes every later {@link ChatScopeFenceHold.assertHeld} reject.
   */
  readonly keepAlive?: boolean;
  /**
   * Asked once the operation succeeded: `false` aborts the fence instead of
   * completing it, so nothing the fence would commit is committed.
   */
  readonly shouldCommit?: () => boolean;
}

/** The scope operations ChatStateService routes. */
export interface ChatScopeRoute {
  /**
   * Whether the daemon serves this scope's operations now. Under the daemon
   * route a scope it does not serve yet that main's registry has not decided
   * throws {@link chatScopeOwnerUnresolvedError}, before any store access.
   */
  isDaemon(scope: ScopeKey): boolean;
  /** Keep the caller's key across an uncertain reply. Only the daemon mints ids. */
  captureStaging(
    scope: ScopeKey,
    idempotencyKey: string,
  ): Promise<StagingCapture>;
  importStaging(
    scope: ScopeKey,
    source: StagingLocation,
    idempotencyKey: string,
  ): Promise<ScopeResult<'core.chat.scope.import'>>;
  /** `core.chat.scope.flush`, outside any fence. */
  flush(scope: ScopeKey): Promise<void>;
  /**
   * Runs `operation` inside a daemon fence: complete on success, abort on
   * failure. A complete that does not apply aborts the fence and fails.
   * `operation` gets the fence's {@link ChatScopeFenceHold}.
   */
  withFence<T>(
    scope: ScopeKey,
    fence: 'service' | 'storage',
    operation: (hold: ChatScopeFenceHold) => Promise<T>,
    options?: ChatScopeFenceOptions,
  ): Promise<T>;
  /** Publish the Work Entry before wiping, on the very fence that captured it. */
  archiveWorkEntry(
    scope: ScopeKey,
    publish: (capture: ArchiveChatCapture) => Promise<void>,
  ): Promise<void>;
  /** A storage fence completed with `wipe`; answers the removed chat ids. */
  wipe(scope: ScopeKey): Promise<readonly string[]>;
}

export type ArchiveChatCapture = (
  projectId: string,
  containerId: string,
  idempotencyKey: string,
) => Promise<ScopeResult<'core.chat.scope.capture'>>;

export function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export const hasScopeCode = (error: unknown, code: string): boolean =>
  error instanceof CanopyOperationError &&
  error.payload.code === `core.chat.scope.${code}`;

export function normalizeScopeWriteError(error: unknown): unknown {
  // A lost reply stays CanopyOutcomeUnknownError: the caller reconciles
  // under the same key instead of reading it as a refusal.
  if (error instanceof CanopyOutcomeUnknownError) return error;
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

export function assertAppliedFenceCompletion(
  completed: ScopeResult<'core.chat.scope.deletion.complete'>,
): void {
  if (completed.outcome !== 'applied') {
    throw new PrimaryChatProtectedError(
      completed.refusal?.operation ?? 'delete',
    );
  }
}

export function assertArchivedContainerCaptureLocation(
  result: ScopeResult<'core.chat.scope.capture'>,
  projectId: string,
  containerId: string,
): void {
  const { location } = result;
  if (
    location.kind !== 'archivedContainer' ||
    location.projectId !== projectId ||
    location.containerId !== containerId
  ) {
    throw chatScopeWritesUnservedError();
  }
}
