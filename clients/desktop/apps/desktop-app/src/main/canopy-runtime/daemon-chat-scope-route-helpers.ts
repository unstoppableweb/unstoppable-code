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

export type ScopeOperation =
  | 'core.chat.scope.capture'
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

/** The scope operations ChatStateService routes. */
export interface ChatScopeRoute {
  /**
   * Whether the daemon serves this scope's operations now. Under the daemon
   * route a scope it does not serve yet that main's registry has not decided
   * throws {@link chatScopeOwnerUnresolvedError}, before any store access.
   */
  isDaemon(scope: ScopeKey): boolean;
  /** `core.chat.scope.flush`, outside any fence. */
  flush(scope: ScopeKey): Promise<void>;
  /**
   * Runs `operation` inside a daemon fence: complete on success, abort on
   * failure. A complete that does not apply aborts the fence and fails.
   */
  withFence<T>(
    scope: ScopeKey,
    fence: 'service' | 'storage',
    operation: () => Promise<T>,
    shouldCommit?: () => boolean,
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
