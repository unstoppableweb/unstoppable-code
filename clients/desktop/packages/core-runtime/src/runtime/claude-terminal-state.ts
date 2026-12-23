import type {
  CoreClaudeTerminalEvent,
  CoreClaudeTerminalState,
} from '@canopy/protocol/canopy-core';

/** Fold a lifecycle observation for daemon commit or a host recovery snapshot. */
export function projectClaudeTerminalState(
  state: CoreClaudeTerminalState,
  event: CoreClaudeTerminalEvent,
): CoreClaudeTerminalState | undefined {
  switch (event.kind) {
    case 'open':
      return undefined;
    case 'exit':
      return { ...state, turnState: 'exited' };
    case 'cleanup':
      return { ...state, turnState: 'cleaning_up' };
    case 'failed':
      return { ...state, turnState: 'error' };
  }
  if (state.turnState === 'cleaning_up' || state.turnState === 'error')
    return undefined;
  switch (event.kind) {
    case 'spawn':
      if (state.terminalId || state.turnState === 'exited') return undefined;
      // A hook can arrive before the daemon terminal host answers create.
      return {
        ...state,
        terminalId: event.terminalId,
        ...(state.turnState === 'starting'
          ? { turnState: 'idle' as const, lastHookAt: event.at }
          : {}),
      };
    case 'firstOutput':
      return { ...state, firstOutputAt: state.firstOutputAt ?? event.at };
    case 'interrupt':
      return state.turnState === 'running' &&
        state.startedAt === event.startedAt
        ? { ...state, turnState: 'idle', lastHookAt: event.at }
        : state;
    case 'sync':
      return {
        ...state,
        lastSyncAt: event.at,
        turnState: event.name === 'Stop' ? 'idle' : state.turnState,
      };
    case 'hook': {
      let turnState = state.turnState;
      switch (event.name) {
        case 'SessionStart':
        case 'StopFailure':
          turnState = 'idle';
          break;
        case 'UserPromptSubmit':
        case 'PreToolUse':
        case 'PostToolUse':
          turnState = 'running';
          break;
        case 'SessionEnd':
          turnState = 'exited';
          break;
        // Stop stays running until its final transcript import settles.
        case 'Stop':
        case 'SubagentStart':
        case 'SubagentStop':
        case 'Notification':
        case 'PostCompact':
          break;
      }
      return {
        ...state,
        turnState,
        lastHookAt: event.at,
        readyForInput: true,
        ...(turnState === 'running' && state.turnState !== 'running'
          ? { startedAt: event.at }
          : {}),
      };
    }
  }
}
