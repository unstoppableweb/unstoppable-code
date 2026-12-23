import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyUnavailableError,
  untilCallAborted,
  type CanopyDispatcherInstructionParamsInput,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_CLAUDE_TERMINAL_GRANT,
  type CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
  type CoreClaudeTerminalCleanupDecision,
  type CoreClaudeTerminalCleanupReason,
  type CoreClaudeTerminalInterruptDecision,
  type CoreClaudeTerminalEvent,
  type CoreClaudeTerminalScope,
  type CoreClaudeTerminalState,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_CLAUDE_TERMINAL_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};
const owner = new AbortController();
async function session(): Promise<ElectronDaemonClient> {
  if (!DAEMON_CLAUDE_TERMINAL_PLATFORMS[hostPlatformOperatingSystem()])
    throw canopyUnavailableError();
  const { authorityId, canonicalDataRoot } =
    await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(canonicalDataRoot, getDataDir())))
    throw canopyUnavailableError();
  const { client } = await getElectronDaemonConnections().get(
    {
      authorityId,
      principalId: 'local-desktop-user',
      interfaceKind: 'desktop',
      clientInstanceId: 'electron-main:claude-terminal',
      grants: [CORE_CLAUDE_TERMINAL_GRANT],
    },
    owner.signal,
  );
  return client;
}

// A read must not pass a PTY notification that is still acquiring its lease.
// Queue per chat so an unrelated chat can still receive hooks.
const tails = new Map<string, Promise<void>>();
function ordered<T>(
  scope: CoreClaudeTerminalScope,
  run: () => Promise<T>,
): Promise<T> {
  const key = scopeKey(scope);
  const request = (tails.get(key) ?? Promise.resolve()).then(run);
  const tail = request.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return request;
}

function address({
  projectId,
  worktreeId,
  chatId,
}: CoreClaudeTerminalScope): CoreClaudeTerminalScope {
  return { projectId, worktreeId, chatId };
}

interface Observation extends CoreClaudeTerminalScope {
  sessionKey: string;
  sequence: number;
  event: CoreClaudeTerminalEvent;
}

// A lost response must not strand every subsequent hook behind a sequence
// gap. Repeating the same observation is safe even if it already committed.
const pending = new Map<string, Observation[]>();

function scopeKey(scope: CoreClaudeTerminalScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]);
}

async function flush(
  scope: CoreClaudeTerminalScope,
): Promise<CoreClaudeTerminalState | undefined> {
  const key = scopeKey(scope);
  const queue = pending.get(key);
  if (!queue) return undefined;
  const signal = AbortSignal.timeout(30_000);
  const client = await untilCallAborted(session(), signal);
  let state: CoreClaudeTerminalState | undefined;
  while (queue.length) {
    const params = queue[0];
    if (!params) break;
    try {
      const result = await client.instruction(
        'core.agent.claudeTerminal.transition',
        params,
        { signal },
      );
      state = result.state;
      queue.shift();
    } catch (error) {
      if (
        error instanceof CanopyClientError &&
        error.payload.kind === 'failed_precondition'
      ) {
        pending.delete(key);
        // Releasing an already removed or replaced session is complete.
        if (
          error.payload.code === 'core.agent.claudeTerminal.stale' &&
          (params.event.kind === 'exit' || params.event.kind === 'cleanup')
        )
          return undefined;
      }
      throw error;
    }
  }
  pending.delete(key);
  return state;
}

export function readClaudeTerminalState(
  scope: CoreClaudeTerminalScope,
): Promise<CoreClaudeTerminalState | undefined> {
  return ordered(scope, async () => {
    await flush(scope);
    const signal = AbortSignal.timeout(30_000);
    const client = await untilCallAborted(session(), signal);
    const result = await client.query(
      'core.agent.claudeTerminal.getState',
      address(scope),
      { signal },
    );
    return result.state ?? undefined;
  });
}

function isStale(error: unknown): boolean {
  return (
    error instanceof CanopyClientError &&
    error.payload.code === 'core.agent.claudeTerminal.stale'
  );
}

type SyncParams = CanopyDispatcherInstructionParamsInput<
  typeof CORE_CLAUDE_TERMINAL_INSTRUCTION_DEFINITIONS,
  'core.agent.claudeTerminal.syncTranscript'
>;

/**
 * Sample the hosted turn after the queue and session acquisition. A null
 * result cancels the request. An ended turn can still import its final
 * transcript, but sends no recovery state. Admission is never replayed.
 */
export function admitClaudeTerminalTranscriptSync(
  scope: CoreClaudeTerminalScope,
  sessionKey: string,
  sequence: number,
  hosted?: () => SyncParams['recovery'] | null,
): Promise<CoreClaudeTerminalState | false> {
  return ordered(scope, async () => {
    // A queued observation the daemon refuses is dropped from the replay
    // queue; the admission below resyncs the sequence it left behind.
    await flush(scope).catch((error: unknown) => {
      if (!isStale(error)) throw error;
    });
    const signal = AbortSignal.timeout(30_000);
    const client = await untilCallAborted(session(), signal);
    const recovery = hosted?.();
    if (recovery === null) return false;
    try {
      const result = await client.instruction(
        'core.agent.claudeTerminal.syncTranscript',
        {
          ...address(scope),
          sessionKey,
          sequence,
          requestId: randomUUID(),
          ...(recovery && { recovery }),
        },
        { signal },
      );
      return result.state;
    } catch (error) {
      if (isStale(error)) return false;
      throw error;
    }
  });
}

/**
 * The desktop peer's side of a cleanup or interrupt: main hosts the PTY, so
 * it reports the generation it runs when the admission is sent (after every
 * earlier observation of this chat), then performs only what the daemon
 * admitted.
 */
export interface ClaudeTerminalPeerSession {
  readonly sessionKey: string;
  readonly startedAt?: number;
  readonly running: boolean;
}

export function admitClaudeTerminalCleanup(
  scope: CoreClaudeTerminalScope,
  reason: CoreClaudeTerminalCleanupReason,
  hosted: () => ClaudeTerminalPeerSession | undefined,
): Promise<CoreClaudeTerminalCleanupDecision> {
  return ordered(scope, async () => {
    try {
      // A refused observation is already discarded and an undelivered one
      // stays queued in case this session lives on. Either way the
      // admission below still judges the hosted generation.
      await flush(scope).catch(() => undefined);
      const signal = AbortSignal.timeout(30_000);
      const client = await untilCallAborted(session(), signal);
      const result = await client.instruction(
        'core.agent.claudeTerminal.cleanup',
        {
          ...address(scope),
          sessionKey: hosted()?.sessionKey ?? null,
          reason,
        },
        { signal },
      );
      return result.decision;
    } catch (error) {
      // A daemon that did not answer cannot keep a PTY alive: teardown of
      // the session this peer hosts fails toward release. A refusal the
      // daemon did answer (another live generation) stands.
      const live = hosted();
      if (live && !answeredRefusal(error)) return 'release';
      throw error;
    }
  });
}

function answeredRefusal(error: unknown): boolean {
  return (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    ['failed_precondition', 'permission_denied', 'invalid_argument'].includes(
      error.payload.kind,
    )
  );
}

export function admitClaudeTerminalInterrupt(
  scope: CoreClaudeTerminalScope,
  hosted: () => ClaudeTerminalPeerSession | undefined,
): Promise<CoreClaudeTerminalInterruptDecision> {
  return ordered(scope, async () => {
    // As for cleanup, the admission judges the turn whatever the queue held.
    await flush(scope).catch(() => undefined);
    const live = hosted();
    // Nothing to stop: the turn ended while earlier observations drained.
    if (!live?.running || live.startedAt === undefined) return 'dropped';
    const signal = AbortSignal.timeout(30_000);
    const client = await untilCallAborted(session(), signal);
    const result = await client.instruction(
      'core.agent.claudeTerminal.interrupt',
      {
        ...address(scope),
        sessionKey: live.sessionKey,
        startedAt: live.startedAt,
      },
      { signal },
    );
    return result.decision;
  });
}

export function transitionClaudeTerminal(
  scope: CoreClaudeTerminalScope,
  sessionKey: string,
  sequence: number,
  event: CoreClaudeTerminalEvent,
): Promise<CoreClaudeTerminalState | undefined> {
  const params = { ...address(scope), sessionKey, sequence, event };
  return ordered(scope, async () => {
    const key = scopeKey(scope);
    // Teardown supersedes undelivered observations of this exact session.
    if (event.kind === 'open') await flush(scope);
    const queue = pending.get(key) ?? [];
    const terminal =
      event.kind === 'cleanup' ||
      event.kind === 'failed' ||
      event.kind === 'exit';
    if (terminal && queue[0]?.sessionKey === sessionKey) queue.length = 0;
    if (queue.length >= 64) throw canopyUnavailableError();
    queue.push(params);
    pending.set(key, queue);
    try {
      const state = await flush(scope);
      if (!state && event.kind !== 'exit' && event.kind !== 'cleanup')
        throw canopyUnavailableError();
      return state;
    } catch (error) {
      // A lost open reply may have left a starting record. Compensate
      // with a generation-fenced release before any later query or launch.
      if (event.kind === 'open') {
        pending.set(key, [{ ...params, sequence: 2, event: { kind: 'exit' } }]);
        await flush(scope).catch(() => undefined);
      }
      throw error;
    }
  });
}
