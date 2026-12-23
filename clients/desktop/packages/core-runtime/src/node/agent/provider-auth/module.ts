import { randomUUID } from 'node:crypto';
import {
  CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
  CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
  CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
  type CoreProviderAuthClaudeStatusResult as StatusResult,
  type CoreProviderAuthProvider,
  type CoreProviderAuthEventsItem,
  type CoreProviderAuthObserveResult,
  type CoreProviderAuthStatus,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../../runtime/errors';
// The check is an ENOENT test, as main's for either provider CLI.
import { isMissingClaudeExecutableError as isMissingExecutableError } from './claude-status';
import {
  createProviderAuthStateMachine,
  fingerprintProviderAuthStatus,
  type ProviderAuthStateMachine,
} from './state';

// ---------------------------------------------------------------------------
// `core.providerAuth.*` (CAN-9909 A3): the core daemon is the one writer of the
// native Claude and Codex auth state. Both Settings probes run here and
// publish to the same revision stream as main's routine session, Usage and
// login observations.

const AUTH_STATUS_CACHE_TTL_MS = 30_000;
const PROBE_FAILURE_TTL_MS = 3_000;

export interface CoreProviderAuthStatusPort {
  probe(): Promise<CoreProviderAuthStatus>;
  hasUserSuppliedCredential(signal?: AbortSignal): Promise<boolean>;
}

export type CoreProviderAuthClaudeStatusPort = CoreProviderAuthStatusPort;

export interface CoreProviderAuthModuleOptions {
  /** Names this daemon run; defaults to a random id. */
  readonly epoch?: string;
  readonly now?: () => number;
  /**
   * The state machine to serve, so the daemon's own turn-start facts read
   * the same snapshot (CAN-9909 G0-1); `epoch` and `now` then don't apply.
   */
  readonly machine?: ProviderAuthStateMachine;
  /** Live Claude CLI prober and user-supplied credential check for `core.providerAuth.claude.status`. */
  readonly claudeStatus?: CoreProviderAuthClaudeStatusPort;
  readonly codexStatus?: CoreProviderAuthStatusPort;
}

export interface CoreProviderAuthModule extends RuntimeModule {
  /**
   * Trusted composition only: the status `core.providerAuth.<provider>.status`
   * answers, from the same cache and coalesced probe, never forcing a refresh.
   */
  readStatus(
    provider: CoreProviderAuthProvider,
    signal?: AbortSignal,
    options?: {
      /** False skips the user-supplied credential check, which may open the vault. */
      readonly checkUserSupplied?: boolean;
    },
  ): Promise<CoreProviderAuthStatus>;
}

function toOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message.slice(0, 4_096)
      : "Provider sign-in state couldn't be updated.";
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.providerAuth.failed',
      message,
      retry: { kind: 'never' },
    },
    error,
  );
}

export function createCoreProviderAuthModule(
  options: CoreProviderAuthModuleOptions = {},
): CoreProviderAuthModule {
  const now = options.now ?? Date.now;
  const machine =
    options.machine ??
    createProviderAuthStateMachine({
      epoch: options.epoch ?? randomUUID(),
      ...(options.now && { now: options.now }),
    });
  const listeners = new Set<(item: CoreProviderAuthEventsItem) => void>();
  const probes = new Map<CoreProviderAuthProvider, Promise<StatusResult>>();

  const publish = (result: CoreProviderAuthObserveResult): void => {
    if (result.transition.outcome === 'superseded') return;
    const item: CoreProviderAuthEventsItem = {
      snapshot: result.snapshot,
      transition: result.transition,
    };
    for (const listener of Array.from(listeners)) {
      try {
        listener(item);
      } catch {
        // A failing subscriber must never block its siblings.
      }
    }
  };

  const withUserSuppliedFlag = async (
    port: CoreProviderAuthStatusPort,
    status: CoreProviderAuthStatus,
    signal?: AbortSignal,
  ): Promise<CoreProviderAuthStatus> => {
    if (status.authenticated) return status;
    let userSupplied = false;
    try {
      userSupplied = await port.hasUserSuppliedCredential(signal);
    } catch {
      // Fail-closed: never misreport a user-supplied credential on error.
      userSupplied = false;
    }
    return userSupplied ? { ...status, userSuppliedCredential: true } : status;
  };

  const cancelled = (): CanopyOperationError =>
    new CanopyOperationError({
      kind: 'cancelled',
      message: 'Authentication check was cancelled.',
      retry: { kind: 'never' },
    });

  const awaitWithSignal = <T>(
    promise: Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(cancelled());
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(cancelled());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  };

  const probe = async (
    provider: CoreProviderAuthProvider,
    port: CoreProviderAuthStatusPort,
  ): Promise<StatusResult> => {
    const started = machine.signInSequence(provider);
    let status: CoreProviderAuthStatus;
    let failed = false;
    try {
      status = await port.probe();
    } catch (error) {
      // Neither provider diagnostics nor the failed account response belong
      // on the wire, including in the shared revision stream.
      failed = true;
      status = {
        authenticated: false,
        accountLabel: null,
        detail: null,
        error: isMissingExecutableError(error)
          ? provider === 'codex'
            ? 'Codex CLI is not installed.'
            : 'Claude CLI is not installed.'
          : provider === 'codex'
            ? 'Could not verify Codex authentication.'
            : 'Could not verify Claude authentication.',
        probeFailed: true,
      };
    }
    if (machine.signInSequence(provider) > started) {
      const latest = machine.snapshot();
      return {
        status: latest.providers[provider].cache?.status ?? status,
        snapshot: latest,
        transition: null,
      };
    }
    const observed = machine.observe({
      provider,
      kind: failed ? 'probe_failed' : 'probe',
      reason: 'settings-status',
      status,
      fingerprint: status.probeFailed
        ? null
        : (status.authFingerprint ?? fingerprintProviderAuthStatus(status)),
      forceInvalidation: false,
      explicitInvalidationApplied: false,
    });
    publish(observed);
    return {
      status: observed.status ?? status,
      snapshot: observed.snapshot,
      transition: observed.transition,
    };
  };

  const readStatus = async (
    provider: CoreProviderAuthProvider,
    forceRefresh: boolean | undefined,
    signal?: AbortSignal,
    checkUserSupplied = true,
  ): Promise<StatusResult> => {
    const port =
      provider === 'claude' ? options.claudeStatus : options.codexStatus;
    if (!port) {
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'Authentication probe is unavailable on this host.',
        retry: { kind: 'never' },
      });
    }
    const current = machine.snapshot();
    const cache = current.providers[provider].cache;
    // A custom provider that needs no OpenAI login is stably indeterminate.
    const ttl =
      cache?.status.probeFailed && cache.status.probeRetryable !== false
        ? PROBE_FAILURE_TTL_MS
        : AUTH_STATUS_CACHE_TTL_MS;
    const flagged = (
      status: CoreProviderAuthStatus,
    ): Promise<CoreProviderAuthStatus> =>
      checkUserSupplied
        ? withUserSuppliedFlag(port, status, signal)
        : Promise.resolve(status);
    if (!forceRefresh && cache && now() - cache.checkedAtMs <= ttl) {
      return {
        status: await flagged(cache.status),
        snapshot: current,
        transition: null,
      };
    }
    let pending = probes.get(provider);
    if (!pending) {
      // A cold probe may prompt for credentials no one is waiting for.
      if (signal?.aborted) throw cancelled();
      pending = probe(provider, port).finally(() => {
        probes.delete(provider);
      });
      probes.set(provider, pending);
    }
    const result = await awaitWithSignal(pending, signal);
    return {
      ...result,
      status: await flagged(result.status),
    };
  };

  const module = defineRuntimeModule({
    name: 'core.providerAuth',
    plane: 'core',
    services: [
      {
        name: 'core.providerAuth',
        plane: 'core',
        stop: {
          4: (): Promise<void> => {
            listeners.clear();
            probes.clear();
            return Promise.resolve();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_PROVIDER_AUTH_QUERY_DEFINITIONS,
      instructions: CORE_PROVIDER_AUTH_INSTRUCTION_DEFINITIONS,
      streams: CORE_PROVIDER_AUTH_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.providerAuth.state.get': () =>
          Promise.resolve(machine.snapshot()),
      },
      instructions: {
        'core.providerAuth.observe': (params) => {
          try {
            const result = machine.observe(params);
            publish(result);
            return Promise.resolve(result);
          } catch (error) {
            return Promise.reject(toOperationError(error));
          }
        },
        'core.providerAuth.claude.status': (params, context) =>
          readStatus('claude', params.forceRefresh, context.signal),
        'core.providerAuth.codex.status': (params, context) =>
          readStatus('codex', params.forceRefresh, context.signal),
      },
      streams: {
        'core.providerAuth.events': (
          _params,
          _context,
          sink,
        ): Promise<(() => void) | void> => {
          const listener = (item: CoreProviderAuthEventsItem): void => {
            if (sink.emit(item) === null) listeners.delete(listener);
          };
          listeners.add(listener);
          return Promise.resolve(() => {
            listeners.delete(listener);
          });
        },
      },
    },
  });
  return {
    ...module,
    readStatus: async (provider, signal, readOptions) =>
      (
        await readStatus(
          provider,
          false,
          signal,
          readOptions?.checkUserSupplied ?? true,
        )
      ).status,
  };
}
