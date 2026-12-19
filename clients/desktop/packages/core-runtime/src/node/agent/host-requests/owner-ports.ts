import type {
  WorkerAgentHostResult,
  WorkerAgentOwnerModelHarness,
  WorkerAgentOwnerModelInvocation,
  WorkerAgentOwnerModelRoutingOverride,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';

import type { AgentHostWakeLock } from '../host-hooks';
import {
  AgentHostRequestRefusedError,
  type AgentHostRequestBroker,
} from './broker';
import {
  createClaudeWorkerToolApprovalPort,
  type ClaudeWorkerToolApprovalPort,
} from './claude-worker-approvals';

/*
 * Agent worker owner host-request ports (CAN-9909 PR 7a): portable ports in
 * core-runtime answered by Electron main over `worker.agent.hostRequests` /
 * `worker.agent.hostRequest.respond`. This slice covers:
 * - `owner.app.isPackaged`: whether the owning desktop build is packaged;
 * - `owner.wakeLock.acquire` / `owner.wakeLock.release`: scoped power-save
 *   wake locks on the owning desktop app;
 * - `owner.model.routing` / `owner.model.invocation`: flag-only device-level
 *   model routing and invocation probes for a running agent turn (no proxy
 *   URL/env crosses the channel; the owner unregisters ephemeral proxy routes
 *   before replying);
 * - `claudeWorker.approval.*`: Claude worker tool approvals on the owner's
 *   shared approval service (CAN-9909 B2, claude-worker-approvals.ts).
 */

const OWNER_APP_DEADLINE_MS = 10_000;
const OWNER_WAKE_LOCK_DEADLINE_MS = 10_000;
const OWNER_WAKE_LOCK_RELEASE_RETRIES = 2;
const OWNER_WAKE_LOCK_RELEASE_RETRY_DELAY_MS = 500;
const OWNER_MODEL_ROUTING_DEADLINE_MS = 10_000;

/** The owner returned a result whose status, provider, or harness did not match the request. */
export class AgentHostInvalidAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHostInvalidAnswerError';
  }
}

function unexpected(
  result: WorkerAgentHostResult,
): AgentHostInvalidAnswerError {
  return new AgentHostInvalidAnswerError(
    `The desktop owner answered with an unexpected ${result.status} result.`,
  );
}

function boundedSignal(
  signal: AbortSignal | undefined,
  deadlineMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(deadlineMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function scopeFields(request: {
  workspaceId?: string;
  worktreeId?: string;
  workOwner?: WorkOwner | null;
}): {
  workspaceId?: string;
  worktreeId?: string;
  workOwner?: WorkOwner | null;
} {
  return {
    ...(request.workspaceId !== undefined
      ? { workspaceId: request.workspaceId }
      : {}),
    ...(request.worktreeId !== undefined
      ? { worktreeId: request.worktreeId }
      : {}),
    ...(request.workOwner !== undefined
      ? { workOwner: request.workOwner }
      : {}),
  };
}

/** App packaging status answered by the owning desktop shell. */
export interface AgentOwnerAppPort {
  isPackaged(signal?: AbortSignal): Promise<boolean>;
}

/**
 * Low-level awaitable wake-lock operations answered by the owning desktop shell.
 * Locks acquired through this raw port are NOT serialized per key and NOT
 * re-asserted if the owner reconnects (the owner drops all daemon locks when
 * its stream closes); prefer `AgentHostOwnerPorts.wakeLockHook` for turn keep-awake.
 */
export interface AgentOwnerWakeLockPort {
  acquire(key: string, reason: string, signal?: AbortSignal): Promise<void>;
  release(key: string, signal?: AbortSignal): Promise<void>;
}

/** Parameters for `owner.model.routing` over the agent owner channel. */
export interface AgentOwnerModelRoutingRequest {
  readonly turnRunId: string;
  readonly provider: WorkerAgentOwnerModelHarness;
  readonly model?: string;
  readonly routeSessionId: string;
  readonly workspaceId?: string;
  readonly worktreeId?: string;
  readonly workOwner?: WorkOwner | null;
}

/** Parameters for `owner.model.invocation` over the agent owner channel. */
export interface AgentOwnerModelInvocationRequest {
  readonly turnRunId: string;
  readonly harness: WorkerAgentOwnerModelHarness;
  readonly model?: string;
  readonly routeSessionId: string;
  readonly workspaceId?: string;
  readonly worktreeId?: string;
  readonly workOwner?: WorkOwner | null;
}

/** Non-secret model routing and invocation flags answered by the owning shell. */
export interface AgentOwnerModelRoutingPort {
  resolveRouting(
    request: AgentOwnerModelRoutingRequest,
    signal?: AbortSignal,
  ): Promise<WorkerAgentOwnerModelRoutingOverride | null>;
  resolveInvocation(
    request: AgentOwnerModelInvocationRequest,
    signal?: AbortSignal,
  ): Promise<WorkerAgentOwnerModelInvocation>;
}

export interface AgentHostOwnerPorts {
  readonly app: AgentOwnerAppPort;
  readonly wakeLock: AgentOwnerWakeLockPort;
  /**
   * Synchronous `AgentHostWakeLock` adapter with per-key ordering, bounded
   * release retry, and automatic re-assertion when a new owner subscribes.
   */
  readonly wakeLockHook: AgentHostWakeLock;
  readonly modelRouting: AgentOwnerModelRoutingPort;
  /**
   * Claude worker tool approvals, fail closed (CAN-9909 B2). Inert until the
   * daemon Claude worker runner (B4) opens sessions.
   */
  readonly claudeWorkerApprovals: ClaudeWorkerToolApprovalPort;
  /**
   * Stops reconnect re-assertion, clears pending wake-lock hook state, and
   * closes the Claude worker approval port.
   */
  close(): void;
}

interface WakeLockKeyState {
  chain: Promise<void>;
  pendingAcquire: AbortController | null;
  generation: number;
}

export interface OwnerWakeLockHookOptions {
  readonly deadlineMs?: number;
  readonly releaseRetries?: number;
  readonly releaseRetryDelayMs?: number;
  /** Optional owner-subscribe source to re-assert held locks on reconnect. */
  readonly onOwnerSubscribed?: (listener: () => void) => () => void;
}

export interface ManagedOwnerWakeLockHook extends AgentHostWakeLock {
  close(): void;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Adapts the async wake-lock port to `AgentHostWakeLock`'s synchronous hook.
 * Operations on the same key are serialized, releasing an unacquired key is a
 * local no-op, a release aborts any in-flight acquire and retries boundedly on
 * transient failure, and all currently held keys are re-asserted if the owner
 * reconnects.
 */
export function createOwnerWakeLockHook(
  port: AgentOwnerWakeLockPort,
  options: OwnerWakeLockHookOptions = {},
): ManagedOwnerWakeLockHook {
  const deadlineMs = options.deadlineMs ?? OWNER_WAKE_LOCK_DEADLINE_MS;
  const releaseRetries =
    options.releaseRetries ?? OWNER_WAKE_LOCK_RELEASE_RETRIES;
  const releaseRetryDelayMs =
    options.releaseRetryDelayMs ?? OWNER_WAKE_LOCK_RELEASE_RETRY_DELAY_MS;
  const states = new Map<string, WakeLockKeyState>();
  /** Currently desired held keys (`key -> reason`) for reconnect re-assertion. */
  const desired = new Map<string, string>();
  const lifetime = new AbortController();

  const stateFor = (key: string): WakeLockKeyState => {
    let state = states.get(key);
    if (!state) {
      state = { chain: Promise.resolve(), pendingAcquire: null, generation: 0 };
      states.set(key, state);
    }
    return state;
  };

  const cleanup = (key: string, state: WakeLockKeyState, gen: number): void => {
    if (state.generation === gen && states.get(key) === state) {
      states.delete(key);
    }
  };

  const enqueueAcquire = (key: string, reason: string): void => {
    if (lifetime.signal.aborted) return;
    const state = stateFor(key);
    state.generation += 1;
    const gen = state.generation;
    state.pendingAcquire?.abort();
    const controller = new AbortController();
    state.pendingAcquire = controller;
    state.chain = state.chain
      .then(async () => {
        if (
          lifetime.signal.aborted ||
          controller.signal.aborted ||
          state.generation !== gen
        )
          return;
        const signal = AbortSignal.any([
          lifetime.signal,
          controller.signal,
          AbortSignal.timeout(deadlineMs),
        ]);
        try {
          await port.acquire(key, reason, signal);
        } catch {
          // Best-effort keep-awake; owner unavailability must not fail turns.
        } finally {
          if (state.pendingAcquire === controller) state.pendingAcquire = null;
        }
      })
      .finally(() => cleanup(key, state, gen));
  };

  const unsubscribeOwner = options.onOwnerSubscribed?.(() => {
    if (lifetime.signal.aborted) return;
    for (const [key, reason] of Array.from(desired.entries())) {
      enqueueAcquire(key, reason);
    }
  });

  return {
    acquire(key: string, reason: string): void {
      if (lifetime.signal.aborted) return;
      desired.set(key, reason);
      enqueueAcquire(key, reason);
    },
    release(key: string): void {
      if (lifetime.signal.aborted) return;
      const wasDesired = desired.delete(key);
      const existing = states.get(key);
      if (!wasDesired && !existing) return;
      const state = existing ?? stateFor(key);
      state.generation += 1;
      const gen = state.generation;
      state.pendingAcquire?.abort();
      state.chain = state.chain
        .then(async () => {
          for (let attempt = 0; attempt <= releaseRetries; attempt += 1) {
            if (lifetime.signal.aborted || state.generation !== gen) return;
            try {
              await port.release(
                key,
                AbortSignal.any([
                  lifetime.signal,
                  AbortSignal.timeout(deadlineMs),
                ]),
              );
              return;
            } catch {
              if (
                attempt >= releaseRetries ||
                lifetime.signal.aborted ||
                state.generation !== gen
              )
                return;
              await delay(releaseRetryDelayMs, lifetime.signal);
            }
          }
        })
        .finally(() => cleanup(key, state, gen));
    },
    close(): void {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      unsubscribeOwner?.();
      desired.clear();
      for (const state of states.values()) state.pendingAcquire?.abort();
      states.clear();
    },
  };
}

export function createAgentHostOwnerPorts(
  broker: AgentHostRequestBroker,
): AgentHostOwnerPorts {
  const app: AgentOwnerAppPort = {
    async isPackaged(signal): Promise<boolean> {
      const result = await broker.raise(
        { kind: 'owner.app.isPackaged' },
        boundedSignal(signal, OWNER_APP_DEADLINE_MS),
      );
      if (result.status === 'failure')
        throw new AgentHostRequestRefusedError(result.message);
      if (result.status !== 'packaged') throw unexpected(result);
      return result.isPackaged;
    },
  };

  const wakeLock: AgentOwnerWakeLockPort = {
    async acquire(key, reason, signal): Promise<void> {
      const result = await broker.raise(
        { kind: 'owner.wakeLock.acquire', key, reason },
        boundedSignal(signal, OWNER_WAKE_LOCK_DEADLINE_MS),
      );
      if (result.status === 'failure')
        throw new AgentHostRequestRefusedError(result.message);
      if (result.status !== 'wakeLock.acquired') throw unexpected(result);
    },
    async release(key, signal): Promise<void> {
      const result = await broker.raise(
        { kind: 'owner.wakeLock.release', key },
        boundedSignal(signal, OWNER_WAKE_LOCK_DEADLINE_MS),
      );
      if (result.status === 'failure')
        throw new AgentHostRequestRefusedError(result.message);
      if (result.status !== 'wakeLock.released') throw unexpected(result);
    },
  };

  const wakeLockHook = createOwnerWakeLockHook(wakeLock, {
    onOwnerSubscribed: (listener) => broker.onOwnerSubscribed(listener),
  });

  const modelRouting: AgentOwnerModelRoutingPort = {
    async resolveRouting(request, signal) {
      const result = await broker.raise(
        {
          kind: 'owner.model.routing',
          turnRunId: request.turnRunId,
          provider: request.provider,
          ...(request.model !== undefined ? { model: request.model } : {}),
          routeSessionId: request.routeSessionId,
          ...scopeFields(request),
        },
        boundedSignal(signal, OWNER_MODEL_ROUTING_DEADLINE_MS),
      );
      if (result.status === 'failure')
        throw new AgentHostRequestRefusedError(result.message);
      if (result.status !== 'model.routing') throw unexpected(result);
      if (
        result.override !== null &&
        result.override.provider !== request.provider
      ) {
        throw new AgentHostInvalidAnswerError(
          'The desktop owner answered with a mismatched routing provider.',
        );
      }
      return result.override;
    },
    async resolveInvocation(request, signal) {
      const result = await broker.raise(
        {
          kind: 'owner.model.invocation',
          turnRunId: request.turnRunId,
          harness: request.harness,
          ...(request.model !== undefined ? { model: request.model } : {}),
          routeSessionId: request.routeSessionId,
          ...scopeFields(request),
        },
        boundedSignal(signal, OWNER_MODEL_ROUTING_DEADLINE_MS),
      );
      if (result.status === 'failure')
        throw new AgentHostRequestRefusedError(result.message);
      if (result.status !== 'model.invocation') throw unexpected(result);
      if (result.invocation.harness !== request.harness) {
        throw new AgentHostInvalidAnswerError(
          'The desktop owner answered with a mismatched invocation harness.',
        );
      }
      return result.invocation;
    },
  };

  const claudeWorkerApprovals = createClaudeWorkerToolApprovalPort(broker);

  return {
    app,
    wakeLock,
    wakeLockHook,
    modelRouting,
    claudeWorkerApprovals,
    close: () => {
      wakeLockHook.close();
      claudeWorkerApprovals.close();
    },
  };
}
