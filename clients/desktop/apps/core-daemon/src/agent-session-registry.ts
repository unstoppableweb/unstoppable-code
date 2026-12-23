import { agentRunLaunchUnavailableError } from '@canopy/core-runtime/node/agent/turns';
import type {
  WorkerAgentTurnRunParams,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';

/** Read access for dependent workers. Never exposes a provider handle. */
export interface DaemonAgentSessions {
  live(scope: WorkerAgentTurnScope):
    | Readonly<{
        turnRunId: string;
        turnId: string;
        providerId: string;
      }>
    | undefined;
}

interface SessionState {
  readonly terminal: boolean;
  readonly revoked: boolean;
  readonly accepted: boolean;
}

function chatKey({
  workspaceId,
  worktreeId,
  chatId,
}: WorkerAgentTurnScope): string {
  return JSON.stringify([workspaceId, worktreeId, chatId]);
}

/** One host generation owns each chat, from the last admission check to settlement. */
export class DaemonAgentSessionRegistry<
  T extends SessionState,
> implements DaemonAgentSessions {
  private readonly runs = new Map<string, T>();
  private readonly chats = new Map<
    string,
    NonNullable<ReturnType<DaemonAgentSessions['live']>>
  >();
  private readonly keys = new Map<string, string>();

  get size(): number {
    return this.runs.size;
  }

  get(id: string): T | undefined {
    return this.runs.get(id);
  }

  entries(): IterableIterator<[string, T]> {
    return this.runs.entries();
  }

  live(scope: WorkerAgentTurnScope): ReturnType<DaemonAgentSessions['live']> {
    const session = this.chats.get(chatKey(scope));
    const turn = session && this.runs.get(session.turnRunId);
    return turn?.accepted && !turn.revoked && !turn.terminal
      ? session
      : undefined;
  }

  available({ scope, turnRunId }: WorkerAgentTurnRunParams): boolean {
    return !this.runs.has(turnRunId) && !this.chats.has(chatKey(scope));
  }

  admit(params: WorkerAgentTurnRunParams, turn: T): void {
    if (!this.available(params)) throw agentRunLaunchUnavailableError();
    const { scope, turnRunId, turnId, providerId } = params;
    const key = chatKey(scope);
    this.chats.set(key, Object.freeze({ turnRunId, turnId, providerId }));
    this.keys.set(turnRunId, key);
    this.runs.set(turnRunId, turn);
  }

  release(id: string, turn: T): void {
    const key = this.keys.get(id);
    if (key === undefined || this.runs.get(id) !== turn) return;
    this.keys.delete(id);
    this.chats.delete(key);
    this.runs.delete(id);
  }
}
