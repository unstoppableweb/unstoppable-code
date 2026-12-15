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

/** The host's sandbox state error class, as chat code constructs and tests it. */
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

/** The part of the host's sandbox store that chat code uses. */
export interface LocalSandboxStore {
  trusted: {
    bindOwner(
      owner: LocalSandboxOwner,
      root: string,
    ): Promise<LocalSandboxBinding>;
  };
}

/** What the legacy migration infers a started chat's harness from. */
export interface LegacyExecutionHarnessInput {
  model?: PersistedChatTab['model'];
  providerType?: PersistedChatTab['providerType'];
  hasStarted: boolean;
}

/**
 * The sandbox, approval-state, Bot and legacy-migration calls the chat
 * repository reaches through its host.
 */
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
  /**
   * Bot home confinement (CAN-7448) for a custom Bot's chat storage: the Bot
   * exists, its folder and home are link-free, and each of `targets` stays
   * in its folder without passing through a link. Resolves at once for any
   * other project; rejects to refuse the storage.
   */
  guardBotStorage: (
    projectId: string,
    targets: readonly string[],
  ) => Promise<void>;
  /** Whether the scope is the Primary scope of a deleted custom Bot. */
  isTombstonedBotPrimaryScope: (
    projectId: string,
    worktreeId: string,
  ) => boolean;
  /** Whether the tab is a live Bot's current Primary chat, per the Bot registry. */
  isRegistryPrimaryChat: (
    projectId: string,
    worktreeId: string,
    tabId: string,
  ) => boolean;
  /** Whether a usage-limit shutdown recorded the turn (legacy turn-state recovery). */
  hasShutdownRecordForTurn: (
    chatId: string,
    userMessageId: string,
  ) => Promise<boolean>;
  /** The canonical plugin selections of a legacy persisted value. */
  normalizeLegacyPluginSelections: (
    input: unknown,
  ) => NonNullable<PersistedChatTab['pluginSelections']>;
  /** The harness a legacy chat that already started ran on. */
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

/**
 * Chat code reaches the repository's host calls only through the port its
 * host installed. With none installed every call refuses, predicates and
 * `instanceof` included, so no caller gets a default.
 */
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

/** Installs the host's port once, as `installIntoChatSlot` does; returns its uninstall handle. */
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

/** `new` and `instanceof` both use the installed host class, so they share its identity. */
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
