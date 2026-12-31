import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime';
import {
  createCoreDelegationRecordReader,
  type CoreDelegationScopedTranscriptReader,
  type CoreDelegationTranscriptReader,
  type DelegationRecordReadPort,
} from '@canopy/core-runtime/node/chat/delegation/reads';
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type {
  ChildStreamCompatibilityPageReply,
  ChildStreamCompatibilityPageRequest,
  DelegationRecordReadInput,
  ResolvedDelegationGeneration,
} from '@canopy/core-runtime/node/chat/state/agents/delegation/record-reader-contract';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { IdentifierValidationError } from '@canopy/core-runtime/node/identifiers';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
} from '@canopy/core-runtime/storage';
import type {
  DelegationScopeParams,
  DelegationTranscriptGetParams,
  DelegationTranscriptGetResult,
} from '@canopy/protocol/canopy-core';
import {
  isChatScopeWriterLockError,
  isChatTranscriptInvalidStateError,
  isChildStreamUnsupportedFormatError,
  isDelegationRegistryOperationError,
  resolveDaemonChatTabsFilePath,
} from './chat-host-ports';
import {
  createArchivedContainerTranscriptReader,
  servesArchivedContainer,
} from './chat-host-archived-container-transcript';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { chatStorageRefusalIn } from './chat-storage-refusals';
import {
  DaemonRepositoryPortRefusalError,
  type DaemonRepositoryPortRefusalCode,
} from './chat-repository-port';
import {
  DaemonWorkspaceScopeUnservedError,
  type DaemonWorkspaceScopeUnservedCode,
} from './chat-workspace-port';
import {
  DaemonWorkspacePathConfinementError,
  DaemonWorkspaceS2ScopeUnservedError,
  DaemonWorkspaceWorktreeUnknownError,
  type DaemonWorkspaceS2ScopeUnservedCode,
} from './chat-workspace-port-s2';

type UnservedScopeCode =
  | DaemonWorkspaceScopeUnservedCode
  | DaemonWorkspaceS2ScopeUnservedCode
  | Exclude<DaemonRepositoryPortRefusalCode, 'invalid_project_id'>;

const UNSERVED_SCOPE_MESSAGES: Record<UnservedScopeCode, string> = {
  code_review_scope_unserved:
    'Code review chat scopes are not served by the daemon.',
  bot_scope_unserved: 'Bot chat scopes are not served by the daemon.',
  bot_storage_unavailable:
    "This Bot's chat storage is not available to the daemon.",
  cowork_scope_unserved: 'Cowork chat scopes are not served by the daemon.',
  plan_explore_scope_unserved:
    'Plan explore chat scopes are not served by the daemon.',
  standalone_alias_uncanonical:
    'Standalone chat scopes are served by their cowork workspace scope only.',
  workspace_scope_unverified:
    'Workspace chat scope could not be verified as a served workspace.',
  legacy_shutdown_record_unserved:
    'Legacy chat migration requires shutdown records not served by the daemon.',
  model_catalog_unhydrated:
    'Legacy chat migration requires a hydrated model catalog.',
};

function invalidRequest(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'invalid_argument',
      code: 'core.managedDelegation.invalidRequest',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function notFound(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'not_found',
      code: 'core.managedDelegation.notFound',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function unservedScope(
  code: UnservedScopeCode,
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'capability_unavailable',
      code: 'core.managedDelegation.capabilityUnavailable',
      message: UNSERVED_SCOPE_MESSAGES[code],
      details: { reason: code },
      retry: { kind: 'never' },
    },
    cause,
  );
}

function unwrapCauseChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    chain.push(current);
    if (!(current instanceof Error)) break;
    current = Reflect.get(current, 'cause');
  }
  return chain;
}

function translateDelegationChatReadError(
  error: unknown,
  chatId?: string,
): never {
  for (const candidate of unwrapCauseChain(error)) {
    if (candidate instanceof CanopyOperationError) throw candidate;
    if (
      candidate instanceof DaemonWorkspaceScopeUnservedError ||
      candidate instanceof DaemonWorkspaceS2ScopeUnservedError
    ) {
      throw unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonRepositoryPortRefusalError) {
      if (candidate.code === 'invalid_project_id') {
        throw invalidRequest('Invalid chat workspace identifier.', error);
      }
      throw unservedScope(candidate.code, error);
    }
    if (candidate instanceof DaemonWorkspaceWorktreeUnknownError) {
      if (candidate.code === 'invalid_worktree_id') {
        throw invalidRequest('Invalid chat worktree identifier.', error);
      }
      if (candidate.code === 'worktree_unknown') {
        throw notFound('Chat worktree scope was not found.', error);
      }
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.managedDelegation.runtimeError',
          message: 'Workspace worktree registry is unreadable.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (
      candidate instanceof IdentifierValidationError ||
      candidate instanceof ChatScopePathEscapeError ||
      candidate instanceof DaemonWorkspacePathConfinementError ||
      (candidate instanceof Error &&
        candidate.message === 'W5 record workspace ID is invalid')
    ) {
      throw invalidRequest('Invalid chat scope identifier.', error);
    }
    if (candidate instanceof StorageWriteRefusedError) {
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.managedDelegation.runtimeError',
          message: 'Chat storage writes are refused for this host.',
          details: { reason: candidate.reason },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (isChatScopeWriterLockError(candidate)) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.managedDelegation.runtimeError',
          message: 'Chat storage writer lock is unavailable.',
          details: { reason: candidate.code },
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (isDelegationRegistryOperationError(candidate)) {
      if (
        candidate.failure.code === 'not_found' ||
        candidate.failure.code === 'unauthorized'
      ) {
        throw notFound('Chat was not found in this scope.', error);
      }
      if (candidate.failure.code === 'invalid_request') {
        throw invalidRequest('Invalid managed delegation request.', error);
      }
      if (candidate.failure.code === 'unsupported_format') {
        throw canopyCapabilityUnavailableError(
          'Format v4 chat storage is required for stream-backed delegation reads.',
        );
      }
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.managedDelegation.runtimeError',
          message: 'Delegation transcript storage read failed.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
    if (candidate instanceof Error) {
      if (
        (chatId !== undefined &&
          candidate.message === `Unknown chat: ${chatId}`) ||
        candidate.message ===
          'Delegation transcript target is outside the captured scope'
      ) {
        throw notFound('Chat was not found in this scope.', error);
      }
      if (
        candidate.message ===
        'Stream-backed delegation requires target-aware transcript reads'
      ) {
        throw new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.managedDelegation.runtimeError',
            message:
              'Stream-backed delegation requires target-aware transcript reads.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      if (isChildStreamUnsupportedFormatError(candidate)) {
        throw canopyCapabilityUnavailableError(
          'Format v4 chat storage is required for stream-backed delegation reads.',
        );
      }
      if (
        isChatTranscriptInvalidStateError(candidate) &&
        !chatStorageRefusalIn(candidate)
      ) {
        throw new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.managedDelegation.runtimeError',
            message: 'The delegation transcript storage state is invalid.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
    }
  }
  throw new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.managedDelegation.runtimeError',
      message: 'Delegation transcript read failed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !(
    rel === '' ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  );
}

async function assertNoSymlinkDirectoryChain(
  baseDir: string,
  segments: readonly string[],
  realRoot: string,
): Promise<boolean> {
  let current = baseDir;
  for (const segment of segments) {
    current = join(current, segment);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(current);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return false;
      throw new ChatScopePathEscapeError();
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new ChatScopePathEscapeError();
    }
    let resolved: string;
    try {
      resolved = await realpath(current);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') {
        try {
          const rechecked = await lstat(current);
          if (rechecked.isSymbolicLink()) throw new ChatScopePathEscapeError();
        } catch (recheckError) {
          if (errorCodeOf(recheckError) === 'ENOENT') return false;
          throw new ChatScopePathEscapeError();
        }
        return false;
      }
      throw new ChatScopePathEscapeError();
    }
    if (!isStrictlyInside(realRoot, resolved)) {
      throw new ChatScopePathEscapeError();
    }
  }
  return true;
}

async function assertDelegationRecordAncestorsConfined(
  dataRoot: string,
  scope: DelegationScopeParams,
): Promise<void> {
  if (!isAbsolute(dataRoot)) throw new ChatScopePathEscapeError();
  const canonicalDataRoot = resolve(dataRoot);
  const storageKey = worktreeStorageKey(scope.projectId, scope.worktreeId);
  if (
    storageKey.length === 0 ||
    storageKey === '.' ||
    storageKey === '..' ||
    /[/\\\0]/.test(storageKey)
  ) {
    throw new ChatScopePathEscapeError();
  }
  let realDataRoot: string;
  try {
    realDataRoot = await realpath(canonicalDataRoot);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return;
    throw new ChatScopePathEscapeError();
  }
  const workspaceExists = await assertNoSymlinkDirectoryChain(
    canonicalDataRoot,
    ['workspaces', scope.projectId],
    realDataRoot,
  );
  if (!workspaceExists) return;
  const workspaceRoot = resolve(
    canonicalDataRoot,
    'workspaces',
    scope.projectId,
  );
  let realWorkspaceRoot: string;
  try {
    realWorkspaceRoot = await realpath(workspaceRoot);
  } catch {
    throw new ChatScopePathEscapeError();
  }
  if (!isStrictlyInside(realDataRoot, realWorkspaceRoot)) {
    throw new ChatScopePathEscapeError();
  }
  await assertNoSymlinkDirectoryChain(
    workspaceRoot,
    ['worktree-data', storageKey, 'delegation', 'runs'],
    realWorkspaceRoot,
  );
}

export interface DaemonDelegationTranscriptReaderOptions {
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
}

export function createDaemonDelegationTranscriptReader(
  options: DaemonDelegationTranscriptReaderOptions,
): CoreDelegationTranscriptReader {
  const openArchivedContainer = createArchivedContainerTranscriptReader({
    dataRoot: options.dataRoot,
    ownershipRows: STORAGE_OWNERSHIP,
  });
  const requireRepository = (
    unavailableMessage: string,
  ): ChatStateV2Repository => {
    const repository = options.getRepository();
    if (!repository) {
      throw canopyCapabilityUnavailableError(unavailableMessage);
    }
    return repository;
  };

  const assertScopeConfined = async (
    scope: DelegationScopeParams,
  ): Promise<void> => {
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, {
        workspaceId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      await assertDelegationRecordAncestorsConfined(options.dataRoot, scope);
      resolveDaemonChatTabsFilePath(scope.projectId, scope.worktreeId);
    } catch (error) {
      translateDelegationChatReadError(error);
    }
  };

  const runPortRead = async <T>(
    operation: () => Promise<T>,
    chatId?: string,
  ): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (isDelegationRegistryOperationError(error)) {
        throw error;
      }
      translateDelegationChatReadError(error, chatId);
    }
  };

  const createRepositoryPort = (
    repository: ChatStateV2Repository,
  ): DelegationRecordReadPort => ({
    generation: (scope, input) =>
      runPortRead(() => repository.generation(scope, input), input.chatId),
    resultByGeneration: (scope, input) =>
      runPortRead(
        () => repository.resultByGeneration(scope, input),
        input.chatId,
      ),
    generationsPage: (scope, input) =>
      runPortRead(() => repository.generationsPage(scope, input), input.chatId),
    getChildStreamState: (scope, target) =>
      runPortRead(
        () => repository.getChildStreamState(scope, target),
        target.chatId,
      ),
    readStoredParentMessage: (scope, chatId, messageId) =>
      runPortRead(
        () => repository.readStoredParentMessage(scope, chatId, messageId),
        chatId,
      ),
  });

  return {
    readArchivedContainer: async (params, context) => {
      const { chatId, delegationId, runGeneration } = params;
      const scope = {
        workspaceId: params.projectId,
        worktreeId: params.worktreeId,
      };
      if (!servesArchivedContainer(scope, params.archivedContainerId, context))
        throw canopyCapabilityUnavailableError(
          'Archived delegation transcripts require an archive store.',
        );
      try {
        const chats = await openArchivedContainer(scope, context.signal);
        const run = { delegationId, runGeneration };
        const items = await chats.readDelegationItems(chatId, run);
        if (
          items.length === 0 &&
          !(await chats.namesDelegation(scope, chatId, run))
        )
          throw notFound('The delegation was not found in this chat.');
        return { items };
      } catch (error) {
        return translateDelegationChatReadError(error, chatId);
      }
    },
    isAvailable: () => options.getRepository() !== undefined,
    openScope: async (
      scope: DelegationScopeParams,
    ): Promise<CoreDelegationScopedTranscriptReader> => {
      const repository = requireRepository(
        'Stream-backed delegation records require a transcript reader.',
      );
      await assertScopeConfined(scope);
      const reader = createCoreDelegationRecordReader({
        scope,
        port: createRepositoryPort(repository),
      });
      return {
        ownsChatStorage: repository.ownsChatStorage(),
        resolveActivity: async (
          input: DelegationRecordReadInput,
        ): Promise<number> => {
          try {
            return await reader.resolveActivity(input);
          } catch (error) {
            translateDelegationChatReadError(error, input.record.parent.chatId);
          }
        },
        resolveGenerationList: async (
          input: DelegationRecordReadInput,
        ): Promise<readonly ResolvedDelegationGeneration[]> => {
          try {
            return await reader.resolveGenerationList(input);
          } catch (error) {
            translateDelegationChatReadError(error, input.record.parent.chatId);
          }
        },
        resolveGenerationHeader: async (
          input: DelegationRecordReadInput,
          runGeneration: number,
        ): Promise<ResolvedDelegationGeneration> => {
          try {
            return await reader.resolveGenerationHeader(input, runGeneration);
          } catch (error) {
            translateDelegationChatReadError(error, input.record.parent.chatId);
          }
        },
        readCompatibilityPage: async (
          request: ChildStreamCompatibilityPageRequest,
        ): Promise<ChildStreamCompatibilityPageReply> => {
          try {
            return await repository.childStreamCompatibilityPage(
              scope,
              request,
            );
          } catch (error) {
            translateDelegationChatReadError(error, request.target.chatId);
          }
        },
        assertDelegationLogReadable: async (
          params: DelegationTranscriptGetParams,
        ): Promise<void> => {
          try {
            const [descriptor, generation] = await Promise.all([
              repository.getChildStreamState(scope, {
                kind: 'delegation',
                chatId: params.chatId,
                delegationId: params.delegationId,
                runGeneration: params.runGeneration,
              }),
              repository.generation(scope, {
                chatId: params.chatId,
                delegationId: params.delegationId,
                runGeneration: params.runGeneration,
              }),
            ]);
            if (
              descriptor !== undefined ||
              generation?.entry.store === 'stream'
            ) {
              throw new CanopyOperationError({
                kind: 'failed_precondition',
                code: 'core.managedDelegation.runtimeError',
                message:
                  'Stream-backed delegation requires target-aware transcript reads.',
                retry: { kind: 'never' },
              });
            }
          } catch (error) {
            translateDelegationChatReadError(error, params.chatId);
          }
        },
        readDelegationLog: (
          params: DelegationTranscriptGetParams,
        ): Promise<DelegationTranscriptGetResult['items']> =>
          runPortRead(
            () =>
              repository.readDelegationItems(scope, params.chatId, {
                delegationId: params.delegationId,
                runGeneration: params.runGeneration,
              }),
            params.chatId,
          ),
      };
    },
  };
}
