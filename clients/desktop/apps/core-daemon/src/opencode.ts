import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
  CORE_OPENCODE_QUERY_DEFINITIONS,
  CORE_OPENCODE_SETUP_TIMEOUT_MS,
  type CoreOpenCodeErrorCode,
  type CoreOpenCodeModelsResult,
} from '@canopy/protocol/canopy-core';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  createDaemonEgressPolicy,
  type DaemonEgressPolicy,
} from './egress-policy';
import {
  probeOpenCodeModels,
  type OpenCodeModelsProbeResult,
} from './opencode-runtime-probe';
import type { WriteLatch } from './write-latch';

/*
 * CAN-9909 (RC-10 / CAN-3745): the daemon is the one writer of the
 * `opencodeEnabled` preference, served as `core.opencode.*` through its own
 * preferences document with client-level write admission (while the document
 * is closed or in the host-only startup phase, writes are refused and nothing
 * is admitted or written). `connect` admits and reserves a setup and writes
 * `opencodeEnabled: false`; Electron main only then revokes its live runtimes
 * and installs the pinned runtime; `models.list` verifies the pinned runtime
 * and discovers connected models and accounts on the daemon; `enable` writes
 * `opencodeEnabled: true` for that same admitted setup; `cancel` and
 * `disconnect` end it.
 */

/** The document reads and saves the OpenCode module uses. */
export interface DaemonOpenCodePreferences {
  read(): Promise<PreferencesData>;
  update(
    updater: (latest: PreferencesData) => Promise<Partial<PreferencesData>>,
  ): Promise<PreferencesData>;
}

export interface DaemonOpenCodeOptions {
  readonly preferences: DaemonOpenCodePreferences;
  /**
   * Client-level write admission for preference saves: refuses writes during
   * the closed and host-only startup phases while normal client saves are
   * held.
   */
  readonly writes?: Pick<WriteLatch, 'admit'>;
  /** Canonical daemon data root containing `<data>/opencode-runtime`. */
  readonly dataRoot?: string;
  /** Host operating system, forwarded from the daemon platform layer. */
  readonly os?: PlatformOperatingSystem;
  /** Host CPU architecture (`process.arch`). */
  readonly arch?: string;
  /** Daemon startup environment for OpenCode model discovery probes. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Build-profile egress policy for guarded child telemetry opt-outs. */
  readonly egressPolicy?: DaemonEgressPolicy;
  /** Test seam overriding OpenCode runtime model/account discovery. */
  readonly probeModels?: (
    signal: AbortSignal,
  ) => Promise<OpenCodeModelsProbeResult>;
  /** Tests only: the setup bound. */
  readonly setupTimeoutMs?: number;
  /** Tests only: model cache TTL in milliseconds. */
  readonly modelsCacheTtlMs?: number;
}

export interface DaemonOpenCode {
  readonly module: RuntimeModule;
  /** Ends a running setup; the daemon's stop runs it. */
  shutdown(): Promise<void>;
}

/** A refusal with its wire code. */
class OpenCodeRefusal extends Error {
  constructor(
    message: string,
    readonly code: CoreOpenCodeErrorCode,
  ) {
    super(message);
    this.name = 'OpenCodeRefusal';
  }
}

const MESSAGE_LIMIT = 2_048;

function boundedMessage(error: unknown): string {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : 'OpenCode setup failed.';
  return message.length > MESSAGE_LIMIT
    ? `${message.slice(0, MESSAGE_LIMIT - 1)}…`
    : message;
}

function toOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code:
        error instanceof OpenCodeRefusal ? error.code : 'core.opencode.failed',
      message: boundedMessage(error),
      retry: { kind: 'never' },
    },
    error,
  );
}

interface Setup {
  readonly operationId: string;
  readonly controller: AbortController;
  /** True only once `connect`'s disable save succeeded without cancellation. */
  admitted: boolean;
  /** Settles when `connect`'s disable save settles; never rejects. */
  preparing: Promise<void>;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The `enable` save in flight; cancel and the bound wait for it. */
  enabling?: Promise<void>;
}

const DEFAULT_MODELS_CACHE_TTL_MS = 60_000;
const MODELS_DISCOVERY_TIMEOUT_MS = 60_000;

interface ActiveDiscovery {
  readonly controller: AbortController;
  readonly promise: Promise<CoreOpenCodeModelsResult>;
  waiters: number;
}

function cloneModelsResult(
  result: CoreOpenCodeModelsResult,
): CoreOpenCodeModelsResult {
  return structuredClone(result);
}

export function createDaemonOpenCode(
  options: DaemonOpenCodeOptions,
): DaemonOpenCode {
  const setupTimeoutMs =
    options.setupTimeoutMs ?? CORE_OPENCODE_SETUP_TIMEOUT_MS;
  const modelsCacheTtlMs =
    options.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
  const egressPolicy = options.egressPolicy ?? createDaemonEgressPolicy();
  /** At most one connect or disconnect at a time. */
  let setup: Setup | undefined;
  let disconnecting = false;
  let shuttingDown = false;
  let generation = 0;
  let cachedModels:
    | { generation: number; expires: number; result: CoreOpenCodeModelsResult }
    | undefined;
  let activeDiscovery: ActiveDiscovery | undefined;

  const invalidateModels = (): void => {
    generation += 1;
    cachedModels = undefined;
  };

  const drainModelsDiscovery = async (): Promise<void> => {
    invalidateModels();
    const current = activeDiscovery;
    if (current === undefined) return;
    current.controller.abort();
    await current.promise.catch(() => undefined);
  };

  const runModelsProbe = async (
    signal: AbortSignal,
  ): Promise<OpenCodeModelsProbeResult> => {
    if (options.probeModels) return options.probeModels(signal);
    if (!options.dataRoot || !options.os) {
      throw new OpenCodeRefusal(
        'OpenCode model discovery is not configured on this daemon.',
        'core.opencode.failed',
      );
    }
    return probeOpenCodeModels({
      dataRoot: options.dataRoot,
      os: options.os,
      arch: options.arch ?? process.arch,
      environment: options.environment ?? {},
      egressPolicy,
      signal,
    });
  };

  const listModels = async (
    params: { readonly refresh?: boolean },
    context: CanopyHandlerContext,
  ): Promise<CoreOpenCodeModelsResult> => {
    if (shuttingDown) {
      throw new OpenCodeRefusal(
        'OpenCode connection service is stopping.',
        'core.opencode.failed',
      );
    }
    if (context.signal.aborted) {
      throw new CanopyOperationError({
        kind: 'cancelled',
        message: 'OpenCode model discovery cancelled.',
        retry: { kind: 'never' },
      });
    }
    if (setup !== undefined || disconnecting) {
      return { models: [] };
    }
    // A withdrawn last waiter can leave session/delete and process teardown
    // pending. Do not start a second native session against the same database.
    const retiring = activeDiscovery;
    if (retiring?.controller.signal.aborted) {
      await retiring.promise.catch(() => undefined);
    }
    const beforeRead = generation;
    const enabled = await readEnabled();
    if (context.signal.aborted) {
      throw new CanopyOperationError({
        kind: 'cancelled',
        message: 'OpenCode model discovery cancelled.',
        retry: { kind: 'never' },
      });
    }
    if (
      !enabled ||
      shuttingDown ||
      generation !== beforeRead ||
      setup !== undefined ||
      disconnecting
    ) {
      return { models: [] };
    }
    if (params.refresh === true && activeDiscovery === undefined) {
      cachedModels = undefined;
    }
    if (
      cachedModels !== undefined &&
      cachedModels.generation === generation &&
      cachedModels.expires > Date.now()
    ) {
      return cloneModelsResult(cachedModels.result);
    }
    if (activeDiscovery === undefined) {
      const controller = new AbortController();
      const epoch = generation;
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(MODELS_DISCOVERY_TIMEOUT_MS),
      ]);
      const promise = runModelsProbe(signal)
        .catch(() => {
          // ACP errors and native configuration diagnostics may include secrets.
          throw new OpenCodeRefusal(
            controller.signal.aborted
              ? 'OpenCode connection changed. Try again.'
              : 'OpenCode model discovery failed.',
            controller.signal.aborted
              ? 'core.opencode.cancelled'
              : 'core.opencode.failed',
          );
        })
        .then((probeResult): CoreOpenCodeModelsResult => {
          if (
            epoch !== generation ||
            signal.aborted ||
            shuttingDown ||
            setup !== undefined ||
            disconnecting
          ) {
            throw new OpenCodeRefusal(
              'OpenCode connection changed. Try again.',
              'core.opencode.cancelled',
            );
          }
          const result: CoreOpenCodeModelsResult = {
            models: probeResult.models,
            accounts: probeResult.accounts,
          };
          cachedModels = {
            generation: epoch,
            expires: Date.now() + modelsCacheTtlMs,
            result: cloneModelsResult(result),
          };
          return result;
        });
      const current: ActiveDiscovery = {
        controller,
        promise,
        waiters: 0,
      };
      activeDiscovery = current;
      void promise
        .finally(() => {
          if (activeDiscovery === current) activeDiscovery = undefined;
        })
        .catch(() => undefined);
    }
    const current = activeDiscovery;
    current.waiters += 1;
    return new Promise<CoreOpenCodeModelsResult>(
      (resolvePromise, rejectPromise) => {
        let done = false;
        const finish = (): boolean => {
          if (done) return false;
          done = true;
          context.signal.removeEventListener('abort', onAbort);
          current.waiters -= 1;
          if (current.waiters === 0 && context.signal.aborted)
            current.controller.abort();
          return true;
        };
        const onAbort = (): void => {
          if (finish()) {
            rejectPromise(
              new CanopyOperationError({
                kind: 'cancelled',
                message: 'OpenCode model discovery cancelled.',
                retry: { kind: 'never' },
              }),
            );
          }
        };
        context.signal.addEventListener('abort', onAbort, { once: true });
        if (context.signal.aborted) {
          onAbort();
          return;
        }
        void current.promise.then(
          (result) => {
            if (finish()) resolvePromise(cloneModelsResult(result));
          },
          (error: unknown) => {
            if (finish()) {
              rejectPromise(
                error instanceof Error
                  ? error
                  : new Error('OpenCode model discovery failed.'),
              );
            }
          },
        );
      },
    );
  };

  const readEnabled = async (): Promise<boolean> =>
    (await options.preferences.read()).opencodeEnabled === true;

  /**
   * Saves `opencodeEnabled` from the latest value; `null` or an unchanged
   * value patches nothing. Checks client-level write admission first and
   * always runs through the document, so a closed or host-only document
   * refuses before any setup is admitted even when nothing would change.
   */
  const writeEnabled = async (
    update: (current: boolean) => boolean | null,
  ): Promise<void> => {
    try {
      options.writes?.admit('client');
      await options.preferences.update((latest) => {
        const next = update(latest.opencodeEnabled === true);
        return Promise.resolve(
          next === null || next === (latest.opencodeEnabled === true)
            ? {}
            : { opencodeEnabled: next },
        );
      });
    } catch (error) {
      // A held or failed save is the setup's failure, with its copy.
      throw new Error(
        error instanceof Error && error.message.length > 0
          ? error.message
          : "OpenCode settings couldn't be saved.",
      );
    }
  };

  const end = (current: Setup): void => {
    clearTimeout(current.timer);
    current.controller.abort();
    if (setup === current) setup = undefined;
  };

  const refuseWhileRunning = (): void => {
    if (setup !== undefined || disconnecting)
      throw new OpenCodeRefusal(
        'OpenCode setup is already running.',
        'core.opencode.setupRunning',
      );
  };

  const connect = async (
    operationId: string,
  ): Promise<{ enabled: boolean }> => {
    refuseWhileRunning();
    const controller = new AbortController();
    const current: Setup = {
      operationId,
      controller,
      admitted: false,
      preparing: Promise.resolve(),
      timer: undefined,
    };
    // The whole setup, main's install and discovery included, has the Settings
    // bound. An `enable` save already in flight settles first, and a timeout
    // during `writeEnabled` waits for it to settle before releasing the slot.
    current.timer = setTimeout(() => {
      if (current.enabling !== undefined) return;
      current.controller.abort();
      void current.preparing.finally(() => {
        if (current.enabling === undefined) end(current);
      });
    }, setupTimeoutMs);
    current.timer.unref?.();
    setup = current;
    const { signal } = controller;
    const prepare = async (): Promise<void> => {
      await drainModelsDiscovery();
      signal.throwIfAborted();
      await writeEnabled(() => false);
      signal.throwIfAborted();
      current.admitted = true;
    };
    const preparing = prepare();
    current.preparing = preparing.then(
      () => undefined,
      () => undefined,
    );
    try {
      await preparing;
      return { enabled: false };
    } catch (error) {
      // Read before `end`, which aborts the setup's own signal.
      const cancelled = signal.aborted;
      end(current);
      if (cancelled)
        throw new OpenCodeRefusal(
          'OpenCode setup was cancelled.',
          'core.opencode.cancelled',
        );
      throw error;
    }
  };

  const enable = async (operationId: string): Promise<{ enabled: boolean }> => {
    const notCurrent = (): OpenCodeRefusal =>
      new OpenCodeRefusal(
        'This OpenCode setup is no longer running. Try again.',
        'core.opencode.setupNotCurrent',
      );
    const current = setup;
    if (
      current === undefined ||
      current.operationId !== operationId ||
      !current.admitted ||
      current.enabling !== undefined ||
      current.controller.signal.aborted
    )
      throw notCurrent();
    // Claimed with no await before it: from here cancel and the bound wait
    // for this enable, so a cancel never answers before an enablement it
    // could not stop.
    const enabling = (async (): Promise<void> => {
      if (setup !== current) throw notCurrent();
      await writeEnabled(() => true);
      invalidateModels();
    })();
    current.enabling = enabling.catch(() => undefined);
    try {
      await enabling;
      return { enabled: true };
    } finally {
      end(current);
    }
  };

  const cancel = async (operationId?: string): Promise<boolean> => {
    const current = setup;
    if (
      current === undefined ||
      (operationId !== undefined && current.operationId !== operationId)
    )
      return false;
    if (current.enabling !== undefined) {
      // Too late: the enablement is already being saved.
      await current.enabling;
      return false;
    }
    clearTimeout(current.timer);
    current.controller.abort();
    // Keep the slot reserved until any in-flight disable save settles so a
    // retry cannot overlap it.
    await current.preparing;
    end(current);
    invalidateModels();
    return true;
  };

  const disconnect = async (): Promise<{ wasEnabled: boolean }> => {
    refuseWhileRunning();
    disconnecting = true;
    try {
      await drainModelsDiscovery();
      let wasEnabled = false;
      await writeEnabled((current) => {
        wasEnabled = current;
        return false;
      });
      invalidateModels();
      return { wasEnabled };
    } finally {
      disconnecting = false;
    }
  };

  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw toOperationError(error);
    }
  };

  const shutdown = async (): Promise<void> => {
    shuttingDown = true;
    await drainModelsDiscovery();
    const current = setup;
    if (current === undefined) return;
    await current.enabling;
    clearTimeout(current.timer);
    current.controller.abort();
    await current.preparing;
    end(current);
  };

  const module = defineRuntimeModule({
    name: 'core.opencode',
    plane: 'core',
    services: [
      {
        name: 'core.opencode',
        plane: 'core',
        // A setup reservation never outlives the daemon's stop.
        stop: { 4: shutdown },
      },
    ],
    definitions: {
      queries: CORE_OPENCODE_QUERY_DEFINITIONS,
      instructions: CORE_OPENCODE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.opencode.connection.status.get': () =>
          run(async () => ({
            enabled:
              setup === undefined && !disconnecting && (await readEnabled()),
            setupRunning: setup !== undefined || disconnecting,
          })),
        'core.opencode.connection.models.list': (params, context) =>
          run(() => listModels(params, context)),
      },
      instructions: {
        'core.opencode.connection.connect': (params) =>
          run(() => connect(params.operationId)),
        'core.opencode.connection.enable': (params) =>
          run(() => enable(params.operationId)),
        'core.opencode.connection.cancel': (params) =>
          run(async () => ({ cancelled: await cancel(params.operationId) })),
        'core.opencode.connection.disconnect': () => run(disconnect),
      },
      streams: {},
    },
  });

  return { module, shutdown };
}
