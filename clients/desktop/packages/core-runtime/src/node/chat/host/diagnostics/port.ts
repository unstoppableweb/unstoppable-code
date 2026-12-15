import { installIntoChatSlot } from '../../install-slot';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { chatHostDiagnosticsPortState } from './port-state';

/**
 * The host's diagnostics sink and delegation liveness, as chat storage,
 * transcript rewrite and delegation recovery code reach them.
 */
export interface ChatHostDiagnosticsPort {
  /**
   * Records a host warning. A host's implementation never throws: a
   * diagnostic must not fail chat work. The module-level {@link warn} below
   * still refuses when no port is installed, so the host must install its
   * port before a consumer can warn.
   */
  warn: (message: string, detail?: unknown) => void;
  /**
   * Whether any delegate of the chat whose session key is `sessionKey`
   * (`${projectId}/${worktreeId}/${chatId}`) is running, starting or queued
   * in this host; with no key, whether any delegate is.
   */
  hasLiveDelegations: (sessionKey?: string) => boolean;
}

export const CHAT_HOST_DIAGNOSTICS_PORT_MEMBERS = [
  'warn',
  'hasLiveDelegations',
] as const satisfies readonly (keyof ChatHostDiagnosticsPort)[];

export type ChatHostDiagnosticsPortMembersAreExhaustive = AssertTrue<
  PortMembersAreExhaustive<
    ChatHostDiagnosticsPort,
    typeof CHAT_HOST_DIAGNOSTICS_PORT_MEMBERS
  >
>;

/**
 * Chat code reaches the host's diagnostics only through the port its host
 * installed. With none installed every call refuses, so a missing install
 * fails loudly instead of dropping warnings or reporting no live delegates.
 */
export class ChatHostDiagnosticsPortUnavailableError extends Error {
  readonly code = 'chat_host_diagnostics_port_unavailable';

  constructor() {
    super('No diagnostics port is installed for chat');
    this.name = 'ChatHostDiagnosticsPortUnavailableError';
  }
}

export class ChatHostDiagnosticsPortConflictError extends Error {
  readonly code = 'chat_host_diagnostics_port_conflict';

  constructor() {
    super('A different diagnostics port is already installed for chat');
    this.name = 'ChatHostDiagnosticsPortConflictError';
  }
}

/** Installs the host's port once, as `installIntoChatSlot` does; returns its uninstall handle. */
export function installChatHostDiagnosticsPort(
  port: ChatHostDiagnosticsPort,
): () => void {
  return installIntoChatSlot(chatHostDiagnosticsPortState, port, {
    conflict: () => new ChatHostDiagnosticsPortConflictError(),
  });
}

function installedChatHostDiagnosticsPort(): ChatHostDiagnosticsPort {
  const port = chatHostDiagnosticsPortState.installed;
  if (port === undefined) throw new ChatHostDiagnosticsPortUnavailableError();
  return port;
}

/**
 * Forwards to the installed port's `warn`, which never throws. With no port
 * installed it throws {@link ChatHostDiagnosticsPortUnavailableError}, like
 * every other member.
 */
export function warn(message: string, detail?: unknown): void {
  const port = installedChatHostDiagnosticsPort();
  if (detail === undefined) port.warn(message);
  else port.warn(message, detail);
}

export function hasLiveDelegations(sessionKey?: string): boolean {
  const port = installedChatHostDiagnosticsPort();
  return sessionKey === undefined
    ? port.hasLiveDelegations()
    : port.hasLiveDelegations(sessionKey);
}
