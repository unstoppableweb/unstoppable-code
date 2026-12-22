import {
  CanopyOperationError,
  defineRuntimeModule,
  isDesktopPeerCaller,
  projectClaudeTerminalState,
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
      // Recovery installs a snapshot, not a replayable lifecycle event.
      event?: CoreClaudeTerminalEvent;
      // The transcript sync requests this generation already admitted.
      syncRequests?: Set<string>;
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
          const state =
            projectClaudeTerminalState(current.state, event) ?? stale();
          if (event.kind === 'exit') records.delete(key);
          else
            records.set(key, {
              // Release lasts for the generation, sync IDs for one observation.
              ...current,
              syncRequests: undefined,
              leaseId: current.leaseId ?? leaseId,
              sequence,
              state,
              event,
            });
          return { state };
        },
        'core.agent.claudeTerminal.syncTranscript': (params, context) => {
          const key = keyFor(context.caller, params);
          const leaseId = context.lease?.leaseId;
          if (!leaseId || context.signal.aborted) return stale();
          const current = records.get(key);
          const { sessionKey, sequence, requestId, recovery } = params;
          if (!current) {
            if (!recovery) return stale();
            makeRoom();
            // An unanswered request leaves either no record or the whole
            // hosted turn, including the PTY and interrupt timestamp.
            const state = { ...recovery, sessionKey };
            records.set(key, {
              leaseId,
              sequence,
              state,
              syncRequests: new Set([requestId]),
            });
            return { state };
          }
          if (
            current.state.sessionKey !== sessionKey ||
            current.released ||
            current.state.turnState === 'cleaning_up' ||
            sequence < current.sequence ||
            (sequence === current.sequence &&
              current.syncRequests?.has(requestId))
          )
            return stale();

          if (recovery) {
            const { sdkSessionId, terminalId, turnState } = current.state;
            if (
              sdkSessionId !== recovery.sdkSessionId ||
              (terminalId &&
                recovery.terminalId &&
                terminalId !== recovery.terminalId)
            )
              return stale();
            // Adopt missed observations with their sequence, or repair a
            // partial open. An equal sequence otherwise keeps daemon state.
            if (
              (sequence > current.sequence ||
                (!terminalId && recovery.terminalId)) &&
              turnState !== 'exited' &&
              turnState !== 'error'
            ) {
              current.state = {
                ...recovery,
                sessionKey,
                terminalId: terminalId ?? recovery.terminalId,
              };
              current.event = undefined;
            }
          }
          if (sequence > current.sequence) {
            current.sequence = sequence;
            current.event = undefined;
            current.syncRequests = undefined;
          }
          current.leaseId ??= leaseId;
          // Keep the 64 most recent admissions at this observation.
          const admitted = current.syncRequests ?? new Set<string>();
          if (admitted.size >= 64) {
            const oldest = admitted.values().next();
            if (!oldest.done) admitted.delete(oldest.value);
          }
          admitted.add(requestId);
          current.syncRequests = admitted;
          return { state: current.state };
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
