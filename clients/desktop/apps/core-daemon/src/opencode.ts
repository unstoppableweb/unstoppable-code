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
  type CoreOpenCodeModelEntry,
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
  readProviderConfig as readOpenCodeSettings,
} from './opencode-runtime-probe';
import {
  openCodeSignInNames,
  OPENCODE_KEYS_UNREAD_MESSAGE,
  OPENCODE_KEYS_WITHHELD_MESSAGE,
  OPENCODE_PROXY_SIGN_IN_WITHHELD_MESSAGE,
  type DaemonOpenCodeSignInAsk,
} from './opencode-sign-in';
import type { WriteLatch } from './write-latch';

export interface DaemonOpenCodePreferences {
  read(): Promise<PreferencesData>;
  update(
    updater: (latest: PreferencesData) => Promise<Partial<PreferencesData>>,
  ): Promise<PreferencesData>;
}

export interface DaemonOpenCodeOptions {
  readonly preferences: DaemonOpenCodePreferences;
  readonly writes?: Pick<WriteLatch, 'admit'>;
  readonly dataRoot?: string;
  readonly os?: PlatformOperatingSystem;
  readonly arch?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly egressPolicy?: DaemonEgressPolicy;
  readonly signIn?: DaemonOpenCodeSignInAsk;
  readonly probeModels?: (
    signal: AbortSignal,
    environment: Readonly<Record<string, string | undefined>>,
  ) => Promise<OpenCodeModelsProbeResult>;
  readonly setupTimeoutMs?: number;
  readonly modelsCacheTtlMs?: number;
  readonly runEndLimitMs?: number;
}

export interface DaemonOpenCodeRun {
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly abandoned: AbortSignal;
  close(): void;
}

export interface DaemonOpenCodeRuns {
  open(signal: AbortSignal): Promise<DaemonOpenCodeRun>;
  assertCurrent(generation: number): void;
  model(
    id: string,
    signal: AbortSignal,
    signedIn: boolean,
    turnKeys?: Readonly<Record<string, string>>,
  ): Promise<CoreOpenCodeModelEntry>;
  modelWithoutKeys(
    id: string,
    signal: AbortSignal,
    environment: Readonly<Record<string, string | undefined>>,
    leavesOutProxySignIn: boolean,
  ): Promise<CoreOpenCodeModelEntry>;
  signIn(
    signal: AbortSignal,
    turn?: {
      readonly rawModelId: string;
      readonly settings: Readonly<Record<string, unknown>>;
    },
  ): Promise<Readonly<Record<string, string>> | undefined>;
}

export interface DaemonOpenCode {
  readonly module: RuntimeModule;
  readonly runs: DaemonOpenCodeRuns;
  shutdown(): Promise<void>;
}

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
  admitted: boolean;
  preparing: Promise<void>;
  timer: ReturnType<typeof setTimeout> | undefined;
  enabling?: Promise<void>;
}

const DEFAULT_MODELS_CACHE_TTL_MS = 60_000;
export const OPENCODE_RUN_END_LIMIT_MS = 10_000;
const MODELS_DISCOVERY_TIMEOUT_MS = 60_000;

type ModelListKeys = 'any' | 'given' | 'without';

interface ActiveDiscovery {
  readonly asksKeys: boolean;
  readonly turnNames?: string;
  readonly controller: AbortController;
  readonly promise: Promise<CoreOpenCodeModelsResult>;
  waiters: number;
}

function settledOrAborted(
  work: Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    if (signal.aborted) done();
    void work.then(done, done);
  });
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
  let setup: Setup | undefined;
  let disconnecting = false;
  let shuttingDown = false;
  let generation = 0;
  let cachedModels:
    | {
        generation: number;
        expires: number;
        signedIn: boolean;
        turnNames?: string;
        result: CoreOpenCodeModelsResult;
      }
    | undefined;
  let activeDiscovery: ActiveDiscovery | undefined;

  const invalidateModels = (): void => {
    generation += 1;
    cachedModels = undefined;
  };

  const liveRuns = new Set<{
    readonly controller: AbortController;
    readonly abandoned: AbortController;
    readonly closed: Promise<void>;
  }>();

  const endedInTime = (closing: readonly Promise<void>[]): Promise<void> =>
    new Promise((resolve) => {
      const limit = setTimeout(
        resolve,
        options.runEndLimitMs ?? OPENCODE_RUN_END_LIMIT_MS,
      );
      void Promise.all(closing).then(() => {
        clearTimeout(limit);
        resolve();
      });
    });

  const endRunsAndDiscovery = async (): Promise<void> => {
    invalidateModels();
    const runs = [...liveRuns];
    for (const { controller } of runs) controller.abort();
    const current = activeDiscovery;
    current?.controller.abort();
    await Promise.all([
      current?.promise.catch(() => undefined),
      endedInTime(runs.map(({ closed }) => closed)),
    ]);
    for (const run of runs) if (liveRuns.delete(run)) run.abandoned.abort();
  };

  const askSignIn: DaemonOpenCodeRuns['signIn'] = async (
    signal,
    turn,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    if (!options.signIn) return {};
    const settings =
      turn?.settings ??
      (await readOpenCodeSettings(
        options.environment ?? {},
        options.os ?? 'linux',
      ).catch(() => ({})));
    return options.signIn(
      openCodeSignInNames(settings, turn?.rawModelId),
      signal,
    );
  };

  const runModelsProbe = async (
    signal: AbortSignal,
    signIn: Readonly<Record<string, string>>,
    own: Readonly<Record<string, string | undefined>> = options.environment ??
      {},
  ): Promise<OpenCodeModelsProbeResult> => {
    const environment = { ...signIn, ...own };
    if (options.probeModels) return options.probeModels(signal, environment);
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
      environment,
      egressPolicy,
      signal,
    });
  };

  const listModels = async (
    params: { readonly refresh?: boolean },
    context: Pick<CanopyHandlerContext, 'signal'>,
    keys: ModelListKeys = 'given',
    turnKeys?: Readonly<Record<string, string>>,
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
    const turnNames = turnKeys && JSON.stringify(Object.keys(turnKeys).sort());
    if (
      cachedModels !== undefined &&
      cachedModels.turnNames === turnNames &&
      cachedModels.generation === generation &&
      cachedModels.expires > Date.now() &&
      (keys === 'any' || cachedModels.signedIn === (keys === 'given'))
    ) {
      return cloneModelsResult(cachedModels.result);
    }
    const asksKeys = keys !== 'without';
    if (
      activeDiscovery !== undefined &&
      (activeDiscovery.turnNames !== turnNames ||
        (keys !== 'any' && activeDiscovery.asksKeys !== asksKeys))
    ) {
      await settledOrAborted(activeDiscovery.promise, context.signal);
      return listModels(params, context, keys, turnKeys);
    }
    if (activeDiscovery === undefined) {
      const controller = new AbortController();
      const epoch = generation;
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(MODELS_DISCOVERY_TIMEOUT_MS),
      ]);
      let signedIn = false;
      const promise = (
        turnKeys
          ? Promise.resolve(turnKeys)
          : asksKeys
            ? askSignIn(signal)
            : Promise.resolve(undefined)
      )
        .then((signIn) => {
          signedIn = signIn !== undefined;
          return runModelsProbe(signal, signIn ?? {});
        })
        .catch(() => {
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
            turnNames,
            generation: epoch,
            expires: Date.now() + modelsCacheTtlMs,
            signedIn,
            result: cloneModelsResult(result),
          };
          return result;
        });
      const current: ActiveDiscovery = {
        asksKeys,
        turnNames,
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
      await endRunsAndDiscovery();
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
      await current.enabling;
      return false;
    }
    clearTimeout(current.timer);
    current.controller.abort();
    await current.preparing;
    end(current);
    invalidateModels();
    return true;
  };

  const disconnect = async (): Promise<{ wasEnabled: boolean }> => {
    refuseWhileRunning();
    disconnecting = true;
    try {
      await endRunsAndDiscovery();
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
    await endRunsAndDiscovery();
    const current = setup;
    if (current === undefined) return;
    await current.enabling;
    clearTimeout(current.timer);
    current.controller.abort();
    await current.preparing;
    end(current);
  };

  const assertCurrent = (expected: number): void => {
    if (generation !== expected)
      throw new Error('OpenCode connection changed. Try again.');
  };

  const runs: DaemonOpenCodeRuns = {
    async open(signal) {
      signal.throwIfAborted();
      const refuseUnlessReady = (): void => {
        if (shuttingDown)
          throw new Error('OpenCode connection service is stopping.');
        if (setup !== undefined || disconnecting)
          throw new Error('OpenCode setup is still in progress.');
      };
      refuseUnlessReady();
      const opened = generation;
      const enabled = await readEnabled();
      signal.throwIfAborted();
      refuseUnlessReady();
      if (!enabled) throw new Error('Connect OpenCode in Settings.');
      assertCurrent(opened);
      const controller = new AbortController();
      let close: () => void = () => undefined;
      const run = {
        controller,
        abandoned: new AbortController(),
        closed: new Promise<void>((resolve) => {
          close = resolve;
        }),
      };
      liveRuns.add(run);
      return {
        generation: opened,
        signal: AbortSignal.any([signal, controller.signal]),
        abandoned: run.abandoned.signal,
        close: () => {
          liveRuns.delete(run);
          close();
        },
      };
    },
    assertCurrent,
    async model(id, signal, signedIn, turnKeys) {
      const find = async (
        keys: ModelListKeys,
      ): Promise<CoreOpenCodeModelEntry | undefined> =>
        (await listModels({}, { signal }, keys, turnKeys)).models.find(
          (model) => model.id === id,
        );
      const entry = signedIn
        ? ((await find('any')) ??
          (cachedModels?.signedIn === false ? await find('given') : undefined))
        : await find('without');
      if (!entry)
        throw new Error(
          signedIn
            ? 'This OpenCode model is unavailable. Choose another model.'
            : OPENCODE_KEYS_UNREAD_MESSAGE,
        );
      return entry;
    },
    async modelWithoutKeys(id, signal, environment, leavesOutProxySignIn) {
      const { models } = await runModelsProbe(
        AbortSignal.any([
          signal,
          AbortSignal.timeout(MODELS_DISCOVERY_TIMEOUT_MS),
        ]),
        {},
        environment,
      ).catch(() => {
        signal.throwIfAborted();
        throw new Error(
          leavesOutProxySignIn
            ? OPENCODE_PROXY_SIGN_IN_WITHHELD_MESSAGE
            : 'OpenCode model discovery failed.',
        );
      });
      const entry = models.find((model) => model.id === id);
      if (!entry) throw new Error(OPENCODE_KEYS_WITHHELD_MESSAGE);
      return entry;
    },
    signIn: askSignIn,
  };

  const module = defineRuntimeModule({
    name: 'core.opencode',
    plane: 'core',
    services: [
      {
        name: 'core.opencode',
        plane: 'core',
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

  return { module, runs, shutdown };
}
