import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
  CORE_OLLAMA_MODEL_IN_USE_CODE,
  CORE_OLLAMA_QUERY_DEFINITIONS,
  CORE_OLLAMA_STREAM_DEFINITIONS,
  type CoreOllamaDiscovery,
  type CoreOllamaErrorCode,
  type CoreOllamaEventsItem,
  type CoreOllamaSnapshot,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  CanopyOperationError,
  canopyCancelledError,
} from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  ollamaChildEnvironment,
  ollamaDiscoveryEnvironment,
  type OllamaInstallationStatus,
  type OllamaPreferences,
  type OllamaServiceBrand,
  type OllamaServiceHost,
} from './host';
import {
  OllamaPortNotReservedError,
  OllamaServerUnavailableError,
  createOllamaService,
} from './service';

// ---------------------------------------------------------------------------
// `core.ollama.*` (CAN-9909 P1): the core daemon serves the Ollama service and
// is the one writer of the managed `ollama serve` process, its port and the
// model cache. Electron main reads the state, sends the user's actions, and
// follows `core.ollama.events` for status, progress, connection analytics and
// the managed process facts its Remote Control deny registry needs.
// ---------------------------------------------------------------------------

/** What the daemon supplies; the module adds the call's environment and the stream. */
export interface CoreOllamaModuleHost {
  readonly platform: NodeJS.Platform;
  readonly brand: OllamaServiceBrand;
  /**
   * The daemon's own environment: the base of the executable search (main's
   * per-call `discovery` adds to it) and of `ollama serve`'s environment.
   */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readPreferences(): Promise<OllamaPreferences>;
  /** The saved settings that use `model`; a delete refuses while any do. */
  preferenceUsages(model: string): Promise<readonly string[]>;
  writeConfiguration(update: Partial<OllamaPreferences>): Promise<void>;
  modelCacheFilePath(): string;
  logWarn(message: string, details?: Record<string, unknown>): void;
  /**
   * How long a managed server the core started may run with no
   * `core.ollama.events` subscriber (the owning desktop's Electron main)
   * before the core stops it. Defaults to {@link OLLAMA_OWNER_GRACE_MS}.
   */
  readonly ownerGraceMs?: number;
}

/**
 * Electron main follows `core.ollama.events` for as long as it runs, and only
 * the launching desktop's proven peer holds the grant. A managed server with
 * no subscriber for this long has lost its owner (the desktop crashed or was
 * killed without app quit), so the core stops it even while another lease
 * keeps the daemon up. A reattach inside the grace keeps it running; the
 * grace is twice main's longest reattach backoff (30 s), and a later
 * start-capable call starts the server again on demand.
 */
export const OLLAMA_OWNER_GRACE_MS = 60_000;

export interface CoreOllamaModule {
  installedModelIds(): string[] | undefined;
  readonly module: RuntimeModule;
  /** Stops the managed server and any install work, as app quit does. */
  shutdown(): Promise<void>;
  /**
   * Confirms the Anthropic-compatible API of the server a discovery query
   * will use and returns its port, inside the module's call context: the
   * request's forwarded environment and cancellation apply, and no managed
   * server is started (`reservedPort` null). The desktop prepares the server
   * first through `core.ollama.server.prepare` under the port it reserved.
   */
  prepareForClaudeDiscovery(
    context: CanopyHandlerContext,
  ): Promise<{ readonly port: number }>;
}

const MAX_MESSAGE = 4_096;

/**
 * The executable a path from main's open-file dialog names (CAN-9909): on
 * macOS the picked Ollama.app's bundled CLI, and on Windows only a file named
 * ollama.exe. `validateOllamaExecutable` checks the result.
 */
function pickedOllamaExecutable(
  platform: NodeJS.Platform,
  picked: string,
): string {
  if (platform === 'darwin' && picked.endsWith('.app'))
    return `${picked}/Contents/Resources/ollama`;
  if (platform === 'win32' && !picked.toLowerCase().endsWith('ollama.exe'))
    throw new Error('Select the Ollama executable named ollama.exe.');
  return picked;
}

/** Whether a detection changed the executable Ollama sessions run against. */
function installationMoved(
  before: OllamaInstallationStatus,
  after: OllamaInstallationStatus,
): boolean {
  return (
    before.ready !== after.ready ||
    before.path !== after.path ||
    before.version !== after.version
  );
}

/** Saved settings still use the model, so nothing was deleted (CAN-9905). */
class OllamaModelInUseError extends Error {
  constructor(readonly blockedByPreferences: readonly string[]) {
    super('Saved settings still use this model. Choose another model first.');
    this.name = 'OllamaModelInUseError';
  }
}

function boundedMessage(error: unknown): string {
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message
      : 'Ollama could not complete the request.';
  return message.length > MAX_MESSAGE ? message.slice(0, MAX_MESSAGE) : message;
}

/**
 * The service's failures carry its user-facing copy; the dispatcher would
 * answer an undeclared error as `internal` with a generic message, so every
 * failure leaves as a declared code with the service's own message.
 */
function toOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof OllamaModelInUseError)
    return new CanopyOperationError({
      kind: 'failed_precondition',
      code: CORE_OLLAMA_MODEL_IN_USE_CODE,
      message: error.message,
      details: { blockedByPreferences: [...error.blockedByPreferences] },
      retry: { kind: 'never' },
    });
  const code: CoreOllamaErrorCode =
    error instanceof OllamaPortNotReservedError
      ? 'core.ollama.portNotReserved'
      : error instanceof OllamaServerUnavailableError
        ? 'core.ollama.serverUnavailable'
        : 'core.ollama.failed';
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code,
      message: boundedMessage(error),
      retry: { kind: 'never' },
    },
    error,
  );
}

export function createCoreOllamaModule(
  options: CoreOllamaModuleHost,
): CoreOllamaModule {
  /**
   * The call's forwarded environment, main's discovery inputs and reserved
   * managed port. The store is cleared when the call settles: a child or
   * timer started inside the call keeps the store object, never the
   * environment (CAN-5496).
   */
  const callContext = new AsyncLocalStorage<{
    environment: Readonly<Record<string, string>> | undefined;
    discovery: CoreOllamaDiscovery | undefined;
    reservedPort: number | null;
    signal: AbortSignal | undefined;
  }>();
  const listeners = new Set<(item: CoreOllamaEventsItem) => void>();
  const ownerGraceMs = options.ownerGraceMs ?? OLLAMA_OWNER_GRACE_MS;
  let ownerGrace: ReturnType<typeof setTimeout> | null = null;
  let stopping = false;
  /**
   * Arms the owner grace while a managed server runs with no events
   * subscriber, and disarms it once one attaches or nothing runs.
   */
  const watchOwner = (): void => {
    const orphaned =
      !stopping &&
      listeners.size === 0 &&
      service.peekManagedProcesses().length > 0;
    if (!orphaned) {
      if (ownerGrace !== null) clearTimeout(ownerGrace);
      ownerGrace = null;
      return;
    }
    if (ownerGrace !== null) return;
    ownerGrace = setTimeout(() => {
      ownerGrace = null;
      if (stopping || listeners.size > 0) return;
      if (service.peekManagedProcesses().length === 0) return;
      options.logWarn(
        'Stopping the managed Ollama server: its desktop owner is gone.',
      );
      void service.shutdown('owner-lost').catch((error: unknown) => {
        options.logWarn('Stopping the ownerless Ollama server failed.', {
          error: boundedMessage(error),
        });
      });
    }, ownerGraceMs);
    ownerGrace.unref?.();
  };
  const publish = (item: CoreOllamaEventsItem): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(item);
      } catch {
        // A failing stream listener must never block sibling subscribers.
      }
    }
  };

  const host: OllamaServiceHost = {
    platform: options.platform,
    brand: options.brand,
    readPreferences: () => options.readPreferences(),
    writeConfiguration: (update) => options.writeConfiguration(update),
    // The executable search reads the daemon's own environment plus main's
    // trusted per-call discovery inputs; the call's forwarded (saved user)
    // settings reach only `ollama serve`, through a filter.
    environment: () => options.environment,
    discoveryEnvironment: () =>
      ollamaDiscoveryEnvironment(
        options.environment,
        callContext.getStore()?.discovery,
        options.platform,
        options.brand.environmentPrefixes[0],
      ),
    childEnvironment: () =>
      ollamaChildEnvironment(
        options.environment,
        callContext.getStore()?.environment,
        options.platform,
      ),
    reservedPort: () => callContext.getStore()?.reservedPort ?? null,
    callSignal: () => callContext.getStore()?.signal,
    modelCacheFilePath: () => options.modelCacheFilePath(),
    managedProcess: (fact) => {
      publish({ kind: 'managedProcess', ...fact });
      watchOwner();
    },
    observeConnection: (observed) =>
      publish({
        kind: 'connectionObserved',
        connectionMethod: 'local',
        fingerprint: observed.fingerprint,
        via: observed.via,
        baselineOnly: observed.baselineOnly === true,
      }),
    recordConnectionFailure: (failureReason) =>
      publish({
        kind: 'connectionFailed',
        connectionMethod: 'local',
        failureReason,
      }),
    logWarn: (message, details) => options.logWarn(message, details),
  };
  const service = createOllamaService(host);

  const snapshot = async (): Promise<CoreOllamaSnapshot> => ({
    state: await service.getState(),
    installedModels: service.peekInstalledModels() ?? null,
    managedProcesses: service.peekManagedProcesses().slice(0, 16),
  });
  service.setBroadcastHandlers({
    status: (state) =>
      publish({
        kind: 'status',
        snapshot: {
          state,
          installedModels: service.peekInstalledModels() ?? null,
        },
      }),
    pullProgress: (progress) => publish({ kind: 'pullProgress', progress }),
    modelRegistryUpdated: () => publish({ kind: 'modelRegistryUpdated' }),
  });

  let used = false;
  /**
   * Runs `work` with the call's forwarded environment, main's discovery
   * inputs and, for a start-capable call, the managed port main reserved;
   * maps failures.
   */
  const run = async <T>(
    context: CanopyHandlerContext,
    work: () => Promise<T>,
    reservedPort: number | null = null,
    discovery: CoreOllamaDiscovery | undefined = undefined,
  ): Promise<T> => {
    used = true;
    // A call is the desktop still using Ollama: an armed owner grace starts
    // over, so a server in use is not stopped while its follower reattaches.
    if (ownerGrace !== null) {
      clearTimeout(ownerGrace);
      ownerGrace = null;
      watchOwner();
    }
    const store: {
      environment: Readonly<Record<string, string>> | undefined;
      discovery: CoreOllamaDiscovery | undefined;
      reservedPort: number | null;
      signal: AbortSignal | undefined;
    } = {
      environment: context.execution?.childEnvironment,
      discovery,
      reservedPort,
      signal: context.signal,
    };
    try {
      return await callContext.run(store, work);
    } catch (error) {
      // An abandoned call's aborted request is a cancel, not an Ollama
      // failure; the service's own typed refusals keep their codes. fetch
      // rejects with the signal's reason (the dispatcher's abort source), or
      // an AbortError when the signal carries none.
      if (
        context.signal.aborted &&
        (error === context.signal.reason ||
          (typeof error === 'object' &&
            error !== null &&
            'name' in error &&
            error.name === 'AbortError'))
      )
        throw canopyCancelledError();
      throw toOperationError(error);
    } finally {
      store.environment = undefined;
      store.discovery = undefined;
      store.reservedPort = null;
      store.signal = undefined;
    }
  };

  const module = defineRuntimeModule({
    name: 'core.ollama',
    plane: 'core',
    services: [
      {
        name: 'core.ollama',
        plane: 'core',
        // The daemon's stop takes the managed server it started with it, so
        // no `ollama serve` outlives its one writer.
        stop: {
          4: async (): Promise<void> => {
            stopping = true;
            if (ownerGrace !== null) clearTimeout(ownerGrace);
            ownerGrace = null;
            listeners.clear();
            // A daemon nothing asked about Ollama has no server to stop and
            // must not initialize the service (detection) on its way out.
            if (used) await service.shutdown('app-quit');
          },
        },
      },
    ],
    definitions: {
      queries: CORE_OLLAMA_QUERY_DEFINITIONS,
      instructions: CORE_OLLAMA_INSTRUCTION_DEFINITIONS,
      streams: CORE_OLLAMA_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.ollama.state.get': (params, context) =>
          run(
            context,
            async () => {
              await service.initialize();
              return snapshot();
            },
            null,
            params.discovery,
          ),
        'core.ollama.connection.test': (params, context) =>
          run(context, () =>
            service.testConnection(params.port, {
              background: params.background,
              includeInstalledModels: params.includeInstalledModels,
            }),
          ),
      },
      instructions: {
        'core.ollama.models.refresh': (params, context) =>
          run(
            context,
            () => service.refreshModels({ allowStart: params.allowStart }),
            params.reservedPort,
            params.discovery,
          ),
        'core.ollama.model.install': (params, context) =>
          run(
            context,
            () => service.pullModel(params.model),
            params.reservedPort,
            params.discovery,
          ),
        // CAN-9905: the daemon refuses a model saved settings use, and asks
        // main to end that model's sessions before it deletes it.
        'core.ollama.model.remove': (params, context) =>
          run(
            context,
            () =>
              service.deleteModel(params.model, async (model) => {
                const blocked = await options.preferenceUsages(model);
                if (blocked.length > 0)
                  throw new OllamaModelInUseError(blocked);
                publish({ kind: 'providerModelsChanged', removedModel: model });
              }),
            params.reservedPort,
            params.discovery,
          ),
        // CAN-9909: a saved connection change ends every Ollama session, as
        // main's handler did after the call; main ends them on the item.
        'core.ollama.configuration.set': (params, context) =>
          run(
            context,
            async () => {
              const state = await service.setConfiguration({
                mode: params.mode,
                port: params.port,
              });
              publish({ kind: 'providerModelsChanged' });
              return state;
            },
            null,
            params.discovery,
          ),
        // `path` is what main's open-file dialog returned; a validated pick
        // that is now the installation ends every Ollama session.
        'core.ollama.executablePath.set': (params, context) =>
          run(
            context,
            async () => {
              const path = pickedOllamaExecutable(
                options.platform,
                params.path,
              );
              const state = await service.setExecutablePath(path);
              if (state.installation.ready && state.installation.path === path)
                publish({ kind: 'providerModelsChanged' });
              return state;
            },
            null,
            params.discovery,
          ),
        // A detection that moved the executable ends every Ollama session.
        'core.ollama.installation.detect': (params, context) =>
          run(
            context,
            async () => {
              await service.initialize();
              const before = (await service.getState()).installation;
              const state = await service.redetectInstallation({
                force: params.force,
              });
              if (installationMoved(before, state.installation))
                publish({ kind: 'providerModelsChanged' });
              return state;
            },
            null,
            params.discovery,
          ),
        'core.ollama.install': (params, context) =>
          run(
            context,
            async () => {
              await service.initialize();
              const before = (await service.getState()).installation.path;
              const state = await service.install((progress) =>
                publish({ kind: 'installProgress', progress }),
              );
              // A moved executable ends every Ollama session (CAN-9905).
              if (state.installation.path !== before)
                publish({ kind: 'providerModelsChanged' });
              return state;
            },
            null,
            params.discovery,
          ),
        'core.ollama.server.prepare': (params, context) =>
          run(
            context,
            async () => {
              if (params.ensureRunning !== null)
                await service.ensureServerRunning(params.ensureRunning);
              if (params.api === 'anthropic')
                await service.assertAnthropicCompatibleApi();
              if (params.api === 'responses')
                await service.assertResponsesCompatibleApi();
              if (params.installedModel !== null)
                await service.assertInstalled(params.installedModel);
              return service.getState();
            },
            params.reservedPort,
            params.discovery,
          ),
        'core.ollama.environment.refresh': (params, context) =>
          run(
            context,
            async () => {
              await service.handleUserEnvironmentChanged();
              return service.getState();
            },
            null,
            params.discovery,
          ),
        'core.ollama.shutdown': (_params, context) =>
          run(context, async () => {
            await service.shutdown('app-quit');
            return {};
          }),
      },
      streams: {
        'core.ollama.events': (
          _params,
          _context,
          sink,
        ): Promise<(() => void) | void> => {
          const listener = (item: CoreOllamaEventsItem): void => {
            if (sink.emit(item) === null) {
              listeners.delete(listener);
              watchOwner();
            }
          };
          listeners.add(listener);
          watchOwner();
          return Promise.resolve(() => {
            listeners.delete(listener);
            watchOwner();
          });
        },
      },
    },
  });

  return {
    module,
    installedModelIds: () =>
      service.peekInstalledModels()?.map((model) => model.id),
    shutdown: () => service.shutdown('app-quit'),
    prepareForClaudeDiscovery: (context) =>
      run(context, async () => {
        await service.assertAnthropicCompatibleApi();
        const state = await service.getState();
        return { port: state.port };
      }),
  };
}
