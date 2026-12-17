/**
 * CAN-9909 B1: the daemon chat host's delegation transcript port. It runs
 * core-runtime's repository transcript port over the host's live
 * `ChatStateV2Repository`, resolved on every call, so a port held across a
 * host stop never writes into a stopped or drained repository: each call then
 * fails with a typed, retryable `storage_failure`. Under ownership rows that
 * leave chat storage with Electron main there is no port, so the daemon never
 * becomes a second child stream writer. Its only consumer is the daemon
 * delegation broker (B2).
 */
import {
  RepositoryDelegationTranscriptPort,
  type RepositoryDelegationTranscriptChatState,
} from '@canopy/core-runtime/node/chat/delegation/repository-transcript-port';
import type { DelegationTranscriptPort } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import type { ChatScopeKey } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  evaluateStorageWrite,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import type { TranscriptTarget } from '@canopy/protocol/canopy-core';
import { DelegationRegistryOperationError } from './chat-host-ports';

export const DAEMON_DELEGATION_TRANSCRIPT_HOST_STOPPED =
  'The daemon chat host is not running, so the delegation transcript was not read or written.';

type ChatState = RepositoryDelegationTranscriptChatState;
type Args<Name extends keyof ChatState> = Parameters<ChatState[Name]>;
type Result<Name extends keyof ChatState> = ReturnType<ChatState[Name]>;

/** The 21 chat-state calls of the repository port, each over the live repository. */
export function createDaemonDelegationTranscriptChatState(
  getRepository: () => ChatStateV2Repository | undefined,
): RepositoryDelegationTranscriptChatState {
  const live = (): ChatStateV2Repository => {
    const repository = getRepository();
    if (repository) return repository;
    throw new DelegationRegistryOperationError({
      code: 'storage_failure',
      message: DAEMON_DELEGATION_TRANSCRIPT_HOST_STOPPED,
      retryable: true,
    });
  };
  return {
    async appendDelegationReceipt(
      ...args: Args<'appendDelegationReceipt'>
    ): Result<'appendDelegationReceipt'> {
      return live().appendDelegationReceipt(...args);
    },
    async receipt(...args: Args<'receipt'>): Result<'receipt'> {
      return live().receipt(...args);
    },
    async result(...args: Args<'result'>): Result<'result'> {
      return live().result(...args);
    },
    async resultBySettlementKey(
      ...args: Args<'resultBySettlementKey'>
    ): Result<'resultBySettlementKey'> {
      return live().resultBySettlementKey(...args);
    },
    async resultByGeneration(
      ...args: Args<'resultByGeneration'>
    ): Result<'resultByGeneration'> {
      return live().resultByGeneration(...args);
    },
    async generation(...args: Args<'generation'>): Result<'generation'> {
      return live().generation(...args);
    },
    async resultsPage(...args: Args<'resultsPage'>): Result<'resultsPage'> {
      return live().resultsPage(...args);
    },
    async generationsPage(
      ...args: Args<'generationsPage'>
    ): Result<'generationsPage'> {
      return live().generationsPage(...args);
    },
    async resultAnswerRange(
      ...args: Args<'resultAnswerRange'>
    ): Result<'resultAnswerRange'> {
      return live().resultAnswerRange(...args);
    },
    async itemAdmission(
      ...args: Args<'itemAdmission'>
    ): Result<'itemAdmission'> {
      return live().itemAdmission(...args);
    },
    async registerGeneration(
      ...args: Args<'registerGeneration'>
    ): Result<'registerGeneration'> {
      return live().registerGeneration(...args);
    },
    async updateCardState(
      ...args: Args<'updateCardState'>
    ): Result<'updateCardState'> {
      return live().updateCardState(...args);
    },
    async settleDelegationResult(
      ...args: Args<'settleDelegationResult'>
    ): Result<'settleDelegationResult'> {
      return live().settleDelegationResult(...args);
    },
    async withChildStreamTarget<T>(
      scope: ChatScopeKey,
      target: TranscriptTarget,
      operation: () => Promise<T>,
    ): Promise<T> {
      return live().withChildStreamTarget(scope, target, operation);
    },
    async openChildStream(
      ...args: Args<'openChildStream'>
    ): Result<'openChildStream'> {
      return live().openChildStream(...args);
    },
    async getChildStreamState(
      ...args: Args<'getChildStreamState'>
    ): Result<'getChildStreamState'> {
      return live().getChildStreamState(...args);
    },
    async commitChildStream(
      ...args: Args<'commitChildStream'>
    ): Result<'commitChildStream'> {
      return live().commitChildStream(...args);
    },
    async commitPreparedChildStream(
      ...args: Args<'commitPreparedChildStream'>
    ): Result<'commitPreparedChildStream'> {
      return live().commitPreparedChildStream(...args);
    },
    async getChildStreamMessage(
      ...args: Args<'getChildStreamMessage'>
    ): Result<'getChildStreamMessage'> {
      return live().getChildStreamMessage(...args);
    },
    async getChildStreamPage(
      ...args: Args<'getChildStreamPage'>
    ): Result<'getChildStreamPage'> {
      return live().getChildStreamPage(...args);
    },
    async readChildStreamContent(
      ...args: Args<'readChildStreamContent'>
    ): Result<'readChildStreamContent'> {
      return live().readChildStreamContent(...args);
    },
  };
}

export interface DaemonDelegationTranscriptPortOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly ownership: readonly StorageOwnershipRow[];
}

/**
 * A repository transcript port for one scope over the live repository;
 * undefined while no repository is live or while the daemon does not write
 * `chat_storage_v2` and `chat_storage_manifests`.
 */
export function createDaemonDelegationTranscriptPort(
  options: DaemonDelegationTranscriptPortOptions,
  scope: ChatScopeKey,
): DelegationTranscriptPort | undefined {
  if (
    !evaluateStorageWrite('chat_storage_v2', 'daemon', options.ownership)
      .allowed ||
    !evaluateStorageWrite('chat_storage_manifests', 'daemon', options.ownership)
      .allowed ||
    options.getRepository() === undefined
  )
    return undefined;
  return new RepositoryDelegationTranscriptPort(
    createDaemonDelegationTranscriptChatState(options.getRepository),
    scope,
  );
}
