export interface E2eClaudeQueryPreludeScope {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface E2eClaudeQueryPreludeState {
  armed: boolean;
  armCount: number;
  consumedArmCount: number;
  preludeEmittedCount: number;
  promptNextRequestedCount: number;
  promptConsumedCount: number;
  promptGateReleaseCount: number;
  cleanupCount: number;
}

type MutablePreludeState = E2eClaudeQueryPreludeState;

const states = new Map<string, MutablePreludeState>();

function scopeKey(scope: E2eClaudeQueryPreludeScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]);
}

function emptyState(): MutablePreludeState {
  return {
    armed: false,
    armCount: 0,
    consumedArmCount: 0,
    preludeEmittedCount: 0,
    promptNextRequestedCount: 0,
    promptConsumedCount: 0,
    promptGateReleaseCount: 0,
    cleanupCount: 0,
  };
}

function stateFor(scope: E2eClaudeQueryPreludeScope): MutablePreludeState {
  const key = scopeKey(scope);
  const existing = states.get(key);
  if (existing) return existing;
  const state = emptyState();
  states.set(key, state);
  return state;
}

export function armE2eClaudeQueryPrelude(
  scope: E2eClaudeQueryPreludeScope,
): E2eClaudeQueryPreludeState {
  const state = stateFor(scope);
  state.armed = true;
  state.armCount += 1;
  return { ...state };
}

export function readE2eClaudeQueryPreludeState(
  scope: E2eClaudeQueryPreludeScope,
): E2eClaudeQueryPreludeState {
  return { ...(states.get(scopeKey(scope)) ?? emptyState()) };
}

export function resetE2eClaudeQueryPreludes(): void {
  states.clear();
}
