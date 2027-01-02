import { installIntoChatSlot } from '../../install-slot';
import type { AssertTrue, PortMembersAreExhaustive } from '../port-assertions';
import { chatHostDiagnosticsPortState } from './port-state';

export interface ChatHostDiagnosticsPort {
  warn: (message: string, detail?: unknown) => void;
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
