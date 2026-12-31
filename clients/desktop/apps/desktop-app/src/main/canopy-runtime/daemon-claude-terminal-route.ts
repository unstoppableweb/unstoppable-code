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
  CORE_CLAUDE_TERMINAL_INTERRUPT_SETTLES_REVISION,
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
import { saveClaudeTerminalState } from '../terminal/daemon-claude-terminal-chat-record';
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

export function admitClaudeTerminalTranscriptSync(
  scope: CoreClaudeTerminalScope,
  sessionKey: string,
  sequence: number,
  hosted?: () => SyncParams['recovery'] | null,
): Promise<CoreClaudeTerminalState | false> {
  return ordered(scope, async () => {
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
  hosted: () =>
    | (ClaudeTerminalPeerSession & {
        readonly planImplementationUserMessageId?: string;
      })
    | undefined,
): Promise<CoreClaudeTerminalInterruptDecision> {
  return ordered(scope, async () => {
    await flush(scope).catch(() => undefined);
    if (!hosted()?.running) return 'dropped';
    const signal = AbortSignal.timeout(30_000);
    const client = await untilCallAborted(session(), signal);
    const live = hosted();
    if (!live?.running || live.startedAt === undefined) return 'dropped';
    if (
      (client.manifest.schemaRevisions?.get(
        'core.agent.claudeTerminal.interrupt',
      ) ?? 0) < CORE_CLAUDE_TERMINAL_INTERRUPT_SETTLES_REVISION
    )
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message:
          "Update the app's background service to stop a Claude Code terminal's turn.",
        retry: { kind: 'never' },
      });
    const { planImplementationUserMessageId } = live;
    const result = await client.instruction(
      'core.agent.claudeTerminal.interrupt',
      {
        ...address(scope),
        sessionKey: live.sessionKey,
        startedAt: live.startedAt,
        ...(planImplementationUserMessageId !== undefined && {
          planImplementationUserMessageId,
        }),
      },
      { signal },
    );
    return result.decision;
  });
}

const INTERRUPT_FIRST_RETRY_MS = 1_000;
const INTERRUPT_LAST_RETRY_MS = 30_000;

export async function admitObservedClaudeTerminalInterrupt(
  ...ask: Parameters<typeof admitClaudeTerminalInterrupt>
): Promise<CoreClaudeTerminalInterruptDecision> {
  for (let delay = INTERRUPT_FIRST_RETRY_MS; ; delay *= 2) {
    try {
      return await admitClaudeTerminalInterrupt(...ask);
    } catch (error) {
      if (
        answeredRefusal(error) ||
        (error instanceof CanopyOperationError &&
          error.payload.kind === 'capability_unavailable')
      )
        throw error;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(delay, INTERRUPT_LAST_RETRY_MS)).unref();
    });
  }
}

const SAVED_EVENTS: ReadonlySet<CoreClaudeTerminalEvent['kind']> = new Set([
  'hook',
  'sync',
  'firstOutput',
]);

export function transitionClaudeTerminal(
  scope: CoreClaudeTerminalScope,
  sessionKey: string,
  sequence: number,
  event: CoreClaudeTerminalEvent,
): Promise<CoreClaudeTerminalState | undefined> {
  const params = { ...address(scope), sessionKey, sequence, event };
  return ordered(scope, async () => {
    const key = scopeKey(scope);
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
      if (state && SAVED_EVENTS.has(event.kind))
        saveClaudeTerminalState(address(scope), state);
      return state;
    } catch (error) {
      if (event.kind === 'open') {
        pending.set(key, [{ ...params, sequence: 2, event: { kind: 'exit' } }]);
        await flush(scope).catch(() => undefined);
      }
      throw error;
    }
  });
}
