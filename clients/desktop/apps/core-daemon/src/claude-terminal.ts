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
  CORE_CLAUDE_TERMINAL_INTERRUPT_SETTLES_REVISION,
  CORE_CLAUDE_TERMINAL_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreClaudeTerminalEvent,
  type CoreClaudeTerminalScope,
  type CoreClaudeTerminalState,
} from '@canopy/protocol/canopy-core';
import type { DaemonClaudeTerminalInterruptChats } from './chat-host-claude-terminal-launch';
import type { DaemonChatTerminals } from './chat-turn-terminal';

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

const PRESENT_WAIT_MS = 60_000;

export interface ClaudeTerminalModuleOptions {
  readonly cancelApprovals: (
    sessionKey: string,
    scope: CoreClaudeTerminalScope,
  ) => void;
  readonly chats: () => DaemonClaudeTerminalInterruptChats | undefined;
  readonly now?: () => number;
  readonly presentWaitMs?: number;
  readonly log?: (message: string, details: Record<string, unknown>) => void;
}

interface SettledInterrupt {
  readonly startedAt: number;
  superseded?: true;
  ended?: true;
}

interface TerminalRecord {
  readonly scope: CoreClaudeTerminalScope;
  leaseId: string | null;
  sequence: number;
  state: CoreClaudeTerminalState;
  event?: CoreClaudeTerminalEvent;
  syncRequests?: Set<string>;
  released?: true;
  interrupt?: SettledInterrupt;
}

function scopeOf({
  projectId,
  worktreeId,
  chatId,
}: CoreClaudeTerminalScope): CoreClaudeTerminalScope {
  return { projectId, worktreeId, chatId };
}

export function createClaudeTerminalModule(
  options: ClaudeTerminalModuleOptions,
): {
  readonly module: RuntimeModule;
  leaseEnded(leaseId: string, reason: CanopyLeaseEnd): void;
  readonly isLive: (sessionKey: string) => boolean;
  readonly interrupted: (terminalId: string) => void;
  readonly interruptPending: (terminalId: string) => boolean;
} & Pick<DaemonChatTerminals, 'find' | 'beginClose'> {
  const now = options.now ?? Date.now;
  const log =
    options.log ??
    ((message: string, details: Record<string, unknown>): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message, ...details })}\n`,
      );
    });
  const records = new Map<string, TerminalRecord>();
  function pendingInterrupt(
    record: TerminalRecord,
  ): SettledInterrupt | undefined {
    const { interrupt, state } = record;
    return interrupt &&
      !interrupt.superseded &&
      !record.released &&
      interrupt.startedAt === state.startedAt
      ? interrupt
      : undefined;
  }
  function failed(step: 'plan' | 'state', error: unknown): void {
    log('claude_terminal_interrupt_unsaved', {
      step,
      name: error instanceof Error ? error.name : 'error',
    });
  }
  async function cancelPlan(
    scope: CoreClaudeTerminalScope,
    sessionKey: string,
    planUserMessageId?: string,
  ): Promise<void> {
    await options.chats()?.cancelPlan({
      ...scopeOf(scope),
      sessionKey,
      ...(planUserMessageId !== undefined && { planUserMessageId }),
    });
  }
  function saveState({ scope, state }: TerminalRecord): void {
    void options
      .chats()
      ?.saveState({ ...scope, sessionKey: state.sessionKey }, state)
      .catch((error: unknown) => failed('state', error));
  }
  function awaitPresentation(key: string, record: TerminalRecord): void {
    if (pendingInterrupt(record)) return;
    const interrupt: SettledInterrupt = { startedAt: record.state.startedAt };
    record.interrupt = interrupt;
    setTimeout(() => {
      const current = records.get(key);
      if (
        current?.interrupt !== interrupt ||
        !pendingInterrupt(current) ||
        current.state.turnState !== 'running'
      )
        return;
      const state = projectClaudeTerminalState(current.state, {
        kind: 'interrupt',
        startedAt: interrupt.startedAt,
        at: now(),
      });
      if (!state) return;
      interrupt.ended = true;
      current.state = state;
      saveState(current);
      void cancelPlan(current.scope, state.sessionKey).catch((error: unknown) =>
        failed('plan', error),
      );
    }, options.presentWaitMs ?? PRESENT_WAIT_MS).unref();
  }
  function interruptAfter(
    interrupt: SettledInterrupt | undefined,
    event: CoreClaudeTerminalEvent | undefined,
    state: CoreClaudeTerminalState,
  ): SettledInterrupt | undefined {
    if (
      !interrupt ||
      interrupt.startedAt !== state.startedAt ||
      (event?.kind === 'interrupt' && event.startedAt === state.startedAt) ||
      !(
        state.turnState === 'running' ||
        (state.turnState === 'idle' && interrupt.ended)
      )
    )
      return undefined;
    if (event?.kind === 'hook' && event.name === 'UserPromptSubmit')
      interrupt.superseded = true;
    return interrupt;
  }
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
            records.set(key, {
              scope: scopeOf(params),
              leaseId,
              sequence,
              state,
              event,
            });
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
          if (event.kind === 'exit') {
            records.delete(key);
            return { state };
          }
          const next: TerminalRecord = {
            ...current,
            syncRequests: undefined,
            leaseId: current.leaseId ?? leaseId,
            sequence,
            state,
            event,
            interrupt: interruptAfter(current.interrupt, event, state),
          };
          records.set(key, next);
          if (event.kind === 'interrupt') saveState(next);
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
            const state = { ...recovery, sessionKey };
            records.set(key, {
              scope: scopeOf(params),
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
              current.interrupt = interruptAfter(
                current.interrupt,
                undefined,
                current.state,
              );
              if (current.interrupt && sequence > current.sequence)
                current.interrupt.superseded = true;
            }
          }
          if (sequence > current.sequence) {
            current.sequence = sequence;
            current.event = undefined;
            current.syncRequests = undefined;
          }
          current.leaseId ??= leaseId;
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
            if (current.released || current.state.turnState === 'cleaning_up')
              return { decision: 'dropped' as const };
            current.released = true;
          }
          return { decision: 'release' as const };
        },
        'core.agent.claudeTerminal.interrupt': async (params, context) => {
          const key = admissionKey(
            context.caller,
            params,
            context.lease,
            context.signal,
          );
          const current = records.get(key);
          const { sessionKey, startedAt, planImplementationUserMessageId } =
            params;
          assertHostedGeneration(current, sessionKey);
          const record =
            current?.state.sessionKey === sessionKey ? current : undefined;
          const running = record?.state.turnState === 'running';
          if (
            record &&
            (record.released ||
              record.state.startedAt !== startedAt ||
              !(running || pendingInterrupt(record)?.ended))
          )
            return { decision: 'dropped' as const };
          if (!record || running)
            options.cancelApprovals(sessionKey, scopeOf(params));
          if (record && running) awaitPresentation(key, record);
          if (planImplementationUserMessageId === undefined)
            return { decision: 'interrupt' as const };
          try {
            await cancelPlan(
              params,
              sessionKey,
              planImplementationUserMessageId,
            );
          } catch (error) {
            failed('plan', error);
            throw new CanopyOperationError(
              {
                kind: 'unavailable',
                message: "The interrupted turn couldn't be saved to its chat.",
                retry: { kind: 'same_request', delayMs: 1_000 },
              },
              error,
            );
          }
          return { decision: 'interrupt' as const };
        },
      },
      streams: {},
    },
    schemaRevisions: {
      'core.agent.claudeTerminal.interrupt':
        CORE_CLAUDE_TERMINAL_INTERRUPT_SETTLES_REVISION,
    },
  });
  const byTerminal = (
    terminalId: string,
  ): [string, TerminalRecord] | undefined =>
    [...records].find(([, { state }]) => state.terminalId === terminalId);
  const bySession = (sessionKey: string): TerminalRecord | undefined =>
    [...records.values()].find(({ state }) => state.sessionKey === sessionKey);
  return {
    module,
    find: (sessionKey) => {
      const record = bySession(sessionKey);
      return record && { ...record.state, held: record.leaseId !== null };
    },
    beginClose: (sessionKey) => {
      const record = bySession(sessionKey);
      const before = record?.state;
      if (
        !record ||
        !before ||
        record.released ||
        !['idle', 'error', 'exited'].includes(before.turnState)
      )
        return undefined;
      const closing = { ...before, turnState: 'cleaning_up' as const };
      record.released = true;
      record.state = closing;
      return () => {
        if (record.state !== closing) return;
        delete record.released;
        record.state = before;
      };
    },
    interrupted(terminalId): void {
      const found = byTerminal(terminalId);
      if (!found) return;
      const [key, record] = found;
      if (
        record.released ||
        record.state.turnState !== 'running' ||
        record.interrupt?.startedAt === record.state.startedAt
      )
        return;
      const { sessionKey } = record.state;
      options.cancelApprovals(sessionKey, record.scope);
      awaitPresentation(key, record);
      void cancelPlan(record.scope, sessionKey).catch((error: unknown) =>
        failed('plan', error),
      );
    },
    interruptPending: (terminalId): boolean => {
      const record = byTerminal(terminalId)?.[1];
      return record !== undefined && pendingInterrupt(record) !== undefined;
    },
    leaseEnded(leaseId, reason): void {
      for (const [key, record] of records) {
        if (record.leaseId !== leaseId) continue;
        if (reason === 'released') records.delete(key);
        else record.leaseId = null;
      }
    },
    isLive: (sessionKey): boolean =>
      [...records.values()].some(
        ({ leaseId, state }) =>
          leaseId !== null &&
          state.sessionKey === sessionKey &&
          !['error', 'exited'].includes(state.turnState),
      ),
  };
}
