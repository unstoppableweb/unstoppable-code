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
import { assertChatScopeFenceHeld } from './chat-scope-fence-hold';
import { chatScopeWritesUnservedError } from './daemon-chat-scope-owner';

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

export type ReturningChats = NonNullable<
  ScopeParams<'core.chat.scope.import'>['returning']
>;

export type ScopeOperation =
  | 'core.chat.scope.capture'
  | 'core.chat.scope.import'
  | 'core.chat.scope.flush'
  | 'core.chat.scope.deletion.begin'
  | 'core.chat.scope.deletion.complete'
  | 'core.chat.scope.deletion.abort';

export type DaemonChatScopeWrite = <Name extends ScopeOperation>(
  operation: Name,
  params: ScopeParams<Name>,
  attempt: AgentHostWriteAttempt,
) => Promise<ScopeResult<Name>>;

export interface ChatScopeRouteOptions {
  readonly route?: () => AgentHostRoute;
  readonly daemon?: DaemonChatScopeWrite;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly workspaceType?: (projectId: string) => WorkspaceType | null;
  readonly registryComplete?: () => boolean;
  readonly hasCodeReviewRow?: (scopeKey: string) => boolean;
}

export type ScopeKey = {
  readonly projectId: string;
  readonly worktreeId: string;
};

export interface ChatScopeFenceHold {
  assertHeld(): Promise<void>;
  readonly captureArchivedContainer: ArchiveChatCapture;
}

export interface ChatScopeFenceOptions {
  readonly teardownLiveTurns?: boolean;
  readonly keepAlive?: boolean;
  readonly requireEmpty?: boolean;
  readonly shouldCommit?: () => boolean;
}

export interface ChatScopeRoute {
  isDaemon(scope: ScopeKey): boolean;
  captureStaging(
    scope: ScopeKey,
    idempotencyKey: string,
  ): Promise<StagingCapture>;
  importStaging(
    scope: ScopeKey,
    source: StagingLocation,
    idempotencyKey: string,
  ): Promise<ScopeResult<'core.chat.scope.import'>>;
  importArchivedContainer(
    scope: ScopeKey,
    containerId: string,
    returning: ReturningChats,
  ): Promise<void>;
  flush(scope: ScopeKey): Promise<void>;
  withFence<T>(
    scope: ScopeKey,
    fence: 'service' | 'storage',
    operation: (hold: ChatScopeFenceHold) => Promise<T>,
    options?: ChatScopeFenceOptions,
  ): Promise<T>;
  archiveWorkEntry(
    scope: ScopeKey,
    publish: (capture: ArchiveChatCapture) => Promise<void>,
  ): Promise<void>;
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

export interface ChatScopeFenceCalls {
  readonly begin: (
    scope: ScopeKey,
    fence: 'service' | 'storage',
    teardownLiveTurns?: boolean,
    requireEmpty?: boolean,
  ) => Promise<string>;
  readonly abort: (fenceId: string) => Promise<boolean>;
  readonly complete: (
    fenceId: string,
    wipe: boolean,
  ) => Promise<ScopeResult<'core.chat.scope.deletion.complete'>>;
  readonly holdFence: (
    scope: ScopeKey,
    fenceId: string,
    keepAlive: boolean,
  ) => ChatScopeFenceHold & { stop(): void };
}

export function createFencedChatScopeOps({
  begin,
  abort,
  complete,
  holdFence,
}: ChatScopeFenceCalls): Pick<ChatScopeRoute, 'withFence' | 'wipe'> {
  return {
    withFence: async (scope, fence, operation, fenceOptions = {}) => {
      const fenceId = await begin(
        scope,
        fence,
        fenceOptions.teardownLiveTurns === true,
        fenceOptions.requireEmpty === true,
      );
      const hold = holdFence(scope, fenceId, fenceOptions.keepAlive === true);
      let result: Awaited<ReturnType<typeof operation>>;
      try {
        result = await operation(hold);
      } catch (error) {
        await abort(fenceId);
        throw error;
      } finally {
        hold.stop();
      }
      if (fenceOptions.shouldCommit && !fenceOptions.shouldCommit()) {
        if (!(await abort(fenceId))) throw chatScopeWritesUnservedError();
        return result;
      }
      try {
        const completed = await complete(fenceId, false);
        assertAppliedFenceCompletion(completed);
      } catch (error) {
        if (hasScopeCode(error, 'leaseExpired')) throw error;
        await abort(fenceId);
        throw error;
      }
      return result;
    },
    wipe: async (scope) => {
      const fenceId = await begin(scope, 'storage');
      let completed: ScopeResult<'core.chat.scope.deletion.complete'>;
      try {
        await assertChatScopeFenceHeld();
        completed = await complete(fenceId, true);
      } catch (error) {
        await abort(fenceId);
        throw error;
      }
      if (completed.outcome === 'rejected')
        throw new PrimaryChatProtectedError(
          completed.refusal?.operation ?? 'delete',
        );
      return completed.removedChatIds;
    },
  };
}
