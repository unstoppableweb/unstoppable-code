import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { CanopyLeaseEnd } from '@canopy/core-runtime/node';
import {
  CORE_CLAUDE_TERMINAL_GRANT,
  CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
  CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreClaudeTerminalEvent,
  type CoreClaudeTerminalScope,
  type CoreClaudeTerminalState,
} from '@canopy/protocol/canopy-core';

export const CLAUDE_TERMINAL_CALLER_GRANTS = [
  CORE_CLAUDE_TERMINAL_GRANT,
] as const;

function keyFor(
  caller: CanopyCallerDescriptor,
  scope: CoreClaudeTerminalScope,
): string {
  if (!isDesktopPeerCaller(caller)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Only the launching desktop manages terminal sessions.',
      retry: { kind: 'never' },
    });
  }
  // A resumed lease carries the same desktop peer id across reconnects.
  // A new desktop must never pick up the old desktop's hook bindings.
  return JSON.stringify([
    caller.clientInstanceId,
    scope.projectId,
    scope.worktreeId,
    scope.chatId,
  ]);
}

function stale(): never {
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.agent.claudeTerminal.stale',
    message: 'The terminal session has changed.',
    retry: { kind: 'never' },
  });
}

function transition(
  state: CoreClaudeTerminalState,
  event: CoreClaudeTerminalEvent,
): CoreClaudeTerminalState {
  switch (event.kind) {
    case 'open':
      return stale();
    case 'exit':
      return { ...state, turnState: 'exited' };
    case 'cleanup':
      return { ...state, turnState: 'cleaning_up' };
    case 'failed':
      return { ...state, turnState: 'error' };
  }
  if (state.turnState === 'cleaning_up' || state.turnState === 'error')
    return stale();
  switch (event.kind) {
    case 'spawn':
      if (state.terminalId || state.turnState === 'exited') return stale();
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

export function createClaudeTerminalModule(): {
  readonly module: RuntimeModule;
  leaseEnded(leaseId: string, reason: CanopyLeaseEnd): void;
} {
  const records = new Map<
    string,
    {
      // Null only while waiting for the same peer to resume after eviction.
      leaseId: string | null;
      sequence: number;
      state: CoreClaudeTerminalState;
      event: CoreClaudeTerminalEvent;
      // A spent release admission.
      released?: true;
    }
  >();
  // A desktop host that still runs a session after a daemon restart, or after
  // its record was evicted, is the only live generation; releasing or
  // interrupting it cannot reach another session. A different live record
  // means the peer and the daemon disagree on the generation.
  function assertHostedGeneration(
    current: { state: CoreClaudeTerminalState } | undefined,
    sessionKey: string,
  ): void {
    if (
      current &&
      current.state.sessionKey !== sessionKey &&
      !['error', 'exited'].includes(current.state.turnState)
    )
      stale();
  }
  function admissionKey(
    caller: CanopyCallerDescriptor,
    scope: CoreClaudeTerminalScope,
    lease: { leaseId: string } | undefined,
    signal: AbortSignal,
  ): string {
    const key = keyFor(caller, scope);
    if (!lease?.leaseId || signal.aborted) return stale();
    return key;
  }
  function makeRoom(): void {
    if (records.size < 4096) return;
    for (const [key, record] of records) {
      if (record.leaseId === null) {
        records.delete(key);
        return;
      }
    }
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message: 'Too many terminal sessions.',
      retry: { kind: 'never' },
    });
  }

  const module = defineRuntimeModule({
    name: 'core.agent.claudeTerminal',
    plane: 'core',
    definitions: {
      queries: CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS,
      instructions: CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.agent.claudeTerminal.getState': (params, context) => ({
          state: records.get(keyFor(context.caller, params))?.state ?? null,
        }),
      },
      instructions: {
        'core.agent.claudeTerminal.transition': (params, context) => {
          const key = keyFor(context.caller, params);
          const leaseId = context.lease?.leaseId;
          if (!leaseId || context.signal.aborted) return stale();
          const current = records.get(key);
          const { event, sequence, sessionKey } = params;
          if (
            current?.state.sessionKey === sessionKey &&
            sequence === current.sequence
          ) {
            if (JSON.stringify(current.event) !== JSON.stringify(event))
              return stale();
            // The first update on the new lease may replay a lost reply.
            current.leaseId ??= leaseId;
            return { state: current.state };
          }
          if (event.kind === 'open') {
            if (
              sequence !== 1 ||
              (current &&
                !['error', 'exited'].includes(current.state.turnState))
            )
              return stale();
            if (!current) makeRoom();
            const state: CoreClaudeTerminalState = {
              sessionKey,
              sdkSessionId: event.sdkSessionId,
              startedAt: event.at,
              turnState: 'starting',
            };
            records.set(key, { leaseId, sequence, state, event });
            return { state };
          }
          if (
            !current ||
            current.state.sessionKey !== sessionKey ||
            sequence <= current.sequence ||
            (sequence !== current.sequence + 1 &&
              event.kind !== 'exit' &&
              event.kind !== 'failed' &&
              event.kind !== 'cleanup')
          )
            return stale();
          const state = transition(current.state, event);
          if (event.kind === 'exit') records.delete(key);
          else
            records.set(key, {
              // Spent admissions stay spent for this generation.
              ...current,
              leaseId: current.leaseId ?? leaseId,
              sequence,
              state,
              event,
            });
          return { state };
        },
        'core.agent.claudeTerminal.cleanup': (params, context) => {
          const key = admissionKey(
            context.caller,
            params,
            context.lease,
            context.signal,
          );
          const current = records.get(key);
          const { sessionKey, reason } = params;
          if (sessionKey === null) {
            // The desktop hosts nothing, so a live record is another
            // launch's: never remove the folder that launch is using.
            if (
              current &&
              !['error', 'exited'].includes(current.state.turnState)
            )
              return { decision: 'dropped' as const };
            return {
              decision:
                reason === 'chat-closed' || reason === 'provider-switch'
                  ? ('removeArtifacts' as const)
                  : ('none' as const),
            };
          }
          assertHostedGeneration(current, sessionKey);
          if (current?.state.sessionKey === sessionKey) {
            // Spent, or main's own teardown of it is already under way.
            if (current.released || current.state.turnState === 'cleaning_up')
              return { decision: 'dropped' as const };
            current.released = true;
          }
          return { decision: 'release' as const };
        },
        'core.agent.claudeTerminal.interrupt': (params, context) => {
          const key = admissionKey(
            context.caller,
            params,
            context.lease,
            context.signal,
          );
          const current = records.get(key);
          const { sessionKey, startedAt } = params;
          assertHostedGeneration(current, sessionKey);
          // A repeat Escape for the same running turn is admitted again: main
          // settles a turn once, and an attempt that could not finish (daemon
          // unavailable mid-settle) must stay retryable. Once main reports
          // the turn ended, it is no longer running here and is dropped.
          if (
            current?.state.sessionKey === sessionKey &&
            (current.released ||
              current.state.turnState !== 'running' ||
              current.state.startedAt !== startedAt)
          )
            return { decision: 'dropped' as const };
          return { decision: 'interrupt' as const };
        },
      },
      streams: {},
    },
  });
  return {
    module,
    // A sleeping desktop can outlive its lease. Preserve the session and
    // sequence fence until a valid update from that peer or capacity pressure.
    leaseEnded(leaseId, reason): void {
      for (const [key, record] of records) {
        if (record.leaseId !== leaseId) continue;
        if (reason === 'released') records.delete(key);
        else record.leaseId = null;
      }
    },
  };
}
