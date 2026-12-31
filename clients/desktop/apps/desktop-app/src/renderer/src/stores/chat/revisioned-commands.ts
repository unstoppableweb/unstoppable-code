import type {
  ChatCommand,
  ChatCommandEnvelope,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { chatScopeKey } from './revisioned-sync';

export function mintChatCommandId(prefix = 'cmd'): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi !== undefined && 'randomUUID' in cryptoApi) {
    return `${prefix}-${cryptoApi.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 12)}`;
}

export interface ChatCommandScope {
  projectId: string;
  worktreeId: string;
}

export function createChatCommandEnvelope<T extends ChatCommand>(
  scope: ChatCommandScope,
  command: T,
  options: {
    commandId?: string;
    expectedRevision?: number;
    expectedTabRevision?: number;
  } = {},
): ChatCommandEnvelope<T> {
  return {
    schemaVersion: 1,
    commandId: options.commandId ?? mintChatCommandId(),
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    ...(options.expectedRevision === undefined
      ? {}
      : { expectedRevision: options.expectedRevision }),
    ...(options.expectedTabRevision === undefined
      ? {}
      : { expectedTabRevision: options.expectedTabRevision }),
    command,
  };
}

export type ChatCommandDisposition =
  | 'accepted'
  | 'conflict'
  | 'rejected'
  | 'transport_failed';

export function classifyChatCommandResult(
  result: ChatCommandResult,
): Exclude<ChatCommandDisposition, 'transport_failed'> {
  switch (result.outcome) {
    case 'applied':
    case 'already_applied':
      return 'accepted';
    case 'conflict':
    case 'not_found':
      return 'conflict';
    case 'rejected':
      return 'rejected';
  }
}

export interface OptimisticCommandEntry {
  commandId: string;
  projectId: string;
  worktreeId: string;
  rollback: () => void;
  reconcile?: (result: ChatCommandResult) => void;
}

export interface SettledCommand {
  entry: OptimisticCommandEntry;
  disposition: ChatCommandDisposition;
  result?: ChatCommandResult;
}

export class OptimisticCommandTracker {
  private readonly entries = new Map<string, OptimisticCommandEntry>();

  register(entry: OptimisticCommandEntry): void {
    this.entries.set(entry.commandId, entry);
  }

  has(commandId: string): boolean {
    return this.entries.has(commandId);
  }

  pendingCount(): number {
    return this.entries.size;
  }

  settleResult(result: ChatCommandResult): SettledCommand | null {
    const entry = this.entries.get(result.commandId);
    if (!entry) return null;
    this.entries.delete(result.commandId);
    const disposition = classifyChatCommandResult(result);
    if (disposition === 'accepted') {
      entry.reconcile?.(result);
    } else {
      entry.rollback();
    }
    return { entry, disposition, result };
  }

  settleTransportFailure(commandId: string): SettledCommand | null {
    const entry = this.entries.get(commandId);
    if (!entry) return null;
    this.entries.delete(commandId);
    entry.rollback();
    return { entry, disposition: 'transport_failed' };
  }

  dropScope(projectId: string, worktreeId: string): void {
    const key = chatScopeKey(projectId, worktreeId);
    for (const [commandId, entry] of Array.from(this.entries)) {
      if (chatScopeKey(entry.projectId, entry.worktreeId) === key) {
        this.entries.delete(commandId);
      }
    }
  }
}
