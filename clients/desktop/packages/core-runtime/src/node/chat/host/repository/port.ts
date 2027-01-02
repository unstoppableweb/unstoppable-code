import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { installIntoChatSlot } from '../../install-slot';
import { repositoryPortState } from './port-state';

export type LocalSandboxScopeKind =
  | 'worktree'
  | 'directory-workflow'
  | 'global-workflow'
  | 'pipeline-assistant'
  | 'orchestrator'
  | 'cowork';

export type LocalSandboxDisposition = 'bound' | 'refused' | 'unbound';

export type LocalSandboxStateErrorCode =
  | 'invalid_sandbox_state'
  | 'sandbox_state_unavailable'
  | 'unsafe_sandbox_path'
  | 'sandbox_worktree_required';

export type LocalSandboxStateErrorClass = new (
  code: LocalSandboxStateErrorCode,
  message: string,
  cause?: unknown,
) => Error & { readonly code: LocalSandboxStateErrorCode };

export type LocalSandboxOwner =
  | {
      kind: 'worktree' | 'chat' | 'job';
      projectId: string;
      worktreeId: string;
      worktreeCreatedAt: string;
      ownerId: string;
    }
  | { kind: 'global-job'; ownerId: string };

export interface LocalSandboxBinding {
  environmentId: string;
  revision: number;
}

export interface LocalSandboxStore {
  trusted: {
    bindOwner(
      owner: LocalSandboxOwner,
      root: string,
    ): Promise<LocalSandboxBinding>;
  };
}

export interface LegacyExecutionHarnessInput {
  model?: PersistedChatTab['model'];
  providerType?: PersistedChatTab['providerType'];
  hasStarted: boolean;
}

export interface RepositoryPort {
  readDesktopLocalSandboxEnabled: (dataRoot: string) => Promise<boolean>;
  resolveLocalSandboxDisposition: (
    enabled: boolean,
    scope: LocalSandboxScopeKind,
  ) => LocalSandboxDisposition;
  createDesktopLocalSandboxStore: (dataRoot: string) => LocalSandboxStore;
  LocalSandboxStateError: LocalSandboxStateErrorClass;
  markChatApprovalStateChanged: (chat: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => void;
  guardBotStorage: (
    projectId: string,
    targets: readonly string[],
  ) => Promise<void>;
  isTombstonedBotPrimaryScope: (
    projectId: string,
    worktreeId: string,
  ) => boolean;
  isRegistryPrimaryChat: (
    projectId: string,
    worktreeId: string,
    tabId: string,
  ) => boolean;
  hasShutdownRecordForTurn: (
    chatId: string,
    userMessageId: string,
  ) => Promise<boolean>;
  normalizeLegacyPluginSelections: (
    input: unknown,
  ) => NonNullable<PersistedChatTab['pluginSelections']>;
  inferLegacyExecutionHarness: (
    input: LegacyExecutionHarnessInput,
  ) => PersistedChatTab['executionHarness'];
}

export const REPOSITORY_PORT_MEMBERS = [
  'readDesktopLocalSandboxEnabled',
  'resolveLocalSandboxDisposition',
  'createDesktopLocalSandboxStore',
  'LocalSandboxStateError',
  'markChatApprovalStateChanged',
  'guardBotStorage',
  'isTombstonedBotPrimaryScope',
  'isRegistryPrimaryChat',
  'hasShutdownRecordForTurn',
  'normalizeLegacyPluginSelections',
  'inferLegacyExecutionHarness',
] as const satisfies readonly (keyof RepositoryPort)[];

export type RepositoryPortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<RepositoryPort, typeof REPOSITORY_PORT_MEMBERS>
>;

export class RepositoryPortUnavailableError extends Error {
  readonly code = 'chat_host_repository_port_unavailable';

  constructor() {
    super('No repository port is installed for chat');
    this.name = 'RepositoryPortUnavailableError';
  }
}

export class RepositoryPortConflictError extends Error {
  readonly code = 'chat_host_repository_port_conflict';

  constructor() {
    super('A different repository port is already installed for chat');
    this.name = 'RepositoryPortConflictError';
  }
}

export function installRepositoryPort(port: RepositoryPort): () => void {
  return installIntoChatSlot(repositoryPortState, port, {
    conflict: () => new RepositoryPortConflictError(),
  });
}

function installedRepositoryPort(): RepositoryPort {
  const port = repositoryPortState.installed;
  if (port === undefined) throw new RepositoryPortUnavailableError();
  return port;
}

export async function readDesktopLocalSandboxEnabled(
  dataRoot: string,
): Promise<boolean> {
  return installedRepositoryPort().readDesktopLocalSandboxEnabled(dataRoot);
}

export function resolveLocalSandboxDisposition(
  enabled: boolean,
  scope: LocalSandboxScopeKind,
): LocalSandboxDisposition {
  return installedRepositoryPort().resolveLocalSandboxDisposition(
    enabled,
    scope,
  );
}

export function createDesktopLocalSandboxStore(
  dataRoot: string,
): LocalSandboxStore {
  return installedRepositoryPort().createDesktopLocalSandboxStore(dataRoot);
}

export class LocalSandboxStateError extends Error {
  declare readonly code: LocalSandboxStateErrorCode;

  constructor(
    code: LocalSandboxStateErrorCode,
    message: string,
    cause?: unknown,
  ) {
    const HostError = installedRepositoryPort().LocalSandboxStateError;
    super(message);
    return new HostError(code, message, cause);
  }

  static override [Symbol.hasInstance](
    value: unknown,
  ): value is LocalSandboxStateError {
    return value instanceof installedRepositoryPort().LocalSandboxStateError;
  }
}

export function markChatApprovalStateChanged(chat: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): void {
  installedRepositoryPort().markChatApprovalStateChanged(chat);
}

export async function guardBotStorage(
  projectId: string,
  targets: readonly string[],
): Promise<void> {
  return installedRepositoryPort().guardBotStorage(projectId, targets);
}

export function isTombstonedBotPrimaryScope(
  projectId: string,
  worktreeId: string,
): boolean {
  return installedRepositoryPort().isTombstonedBotPrimaryScope(
    projectId,
    worktreeId,
  );
}

export function isRegistryPrimaryChat(
  projectId: string,
  worktreeId: string,
  tabId: string,
): boolean {
  return installedRepositoryPort().isRegistryPrimaryChat(
    projectId,
    worktreeId,
    tabId,
  );
}

export async function hasShutdownRecordForTurn(
  chatId: string,
  userMessageId: string,
): Promise<boolean> {
  return installedRepositoryPort().hasShutdownRecordForTurn(
    chatId,
    userMessageId,
  );
}

export function normalizeLegacyPluginSelections(
  input: unknown,
): NonNullable<PersistedChatTab['pluginSelections']> {
  return installedRepositoryPort().normalizeLegacyPluginSelections(input);
}

export function inferLegacyExecutionHarness(
  input: LegacyExecutionHarnessInput,
): PersistedChatTab['executionHarness'] {
  return installedRepositoryPort().inferLegacyExecutionHarness(input);
}
