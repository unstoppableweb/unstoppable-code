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
  forwardedOllamaSettings,
  ollamaChildEnvironment,
  ollamaDiscoveryEnvironment,
  type OllamaInstallationStatus,
  type OllamaPreferences,
  type OllamaProcessControl,
  type OllamaServiceBrand,
  type OllamaServiceHost,
} from './host';
import { OllamaRuntimeRecord } from './runtime-record';
import {
  OllamaPortNotReservedError,
  OllamaServerUnavailableError,
  createOllamaService,
} from './service';

export interface CoreOllamaModuleHost {
  readonly platform: NodeJS.Platform;
  readonly brand: OllamaServiceBrand;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readPreferences(): Promise<OllamaPreferences>;
  preferenceUsages(model: string): Promise<readonly string[]>;
  writeConfiguration(update: Partial<OllamaPreferences>): Promise<void>;
  modelCacheFilePath(): string;
  runtimeRecordFilePath(): string;
  readonly processes: OllamaProcessControl;
  logWarn(message: string, details?: Record<string, unknown>): void;
  readonly ownerGraceMs?: number;
}

export const OLLAMA_OWNER_GRACE_MS = 60_000;

export interface CoreOllamaTurnServer {
  readonly port: number;
  release(): void;
}

export interface CoreOllamaModule {
  installedModelIds(): string[] | undefined;
  readonly module: RuntimeModule;
  shutdown(): Promise<void>;
  prepareForTurn(request: {
    readonly api: 'anthropic' | 'responses';
    readonly model: string;
    readonly signal: AbortSignal;
  }): Promise<CoreOllamaTurnServer>;
  prepareForClaudeDiscovery(
    context: CanopyHandlerContext,
  ): Promise<{ readonly port: number }>;
}

const MAX_MESSAGE = 4_096;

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
  let turnsHeld = 0;
  let forwarded: {
    readonly environment: Readonly<Record<string, string>> | undefined;
    readonly discovery: CoreOllamaDiscovery | undefined;
  } = { environment: undefined, discovery: undefined };
  const watchOwner = (): void => {
    const orphaned =
      !stopping &&
      listeners.size === 0 &&
      turnsHeld === 0 &&
      service.peekManagedProcesses().length > 0;
    if (!orphaned) {
      if (ownerGrace !== null) clearTimeout(ownerGrace);
      ownerGrace = null;
      return;
    }
    if (ownerGrace !== null) return;
    ownerGrace = setTimeout(() => {
      ownerGrace = null;
      if (stopping || listeners.size > 0 || turnsHeld > 0) return;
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
      } catch {}
    }
  };

  const host: OllamaServiceHost = {
    platform: options.platform,
    brand: options.brand,
    processes: options.processes,
    runtimeRecord: new OllamaRuntimeRecord(
      () => options.runtimeRecordFilePath(),
      (message, details) => options.logWarn(message, details),
    ),
    readPreferences: () => options.readPreferences(),
    writeConfiguration: (update) => options.writeConfiguration(update),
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
  const run = async <T>(
    context: Pick<CanopyHandlerContext, 'execution' | 'signal'>,
    work: () => Promise<T>,
    reservedPort: number | null = null,
    discovery: CoreOllamaDiscovery | undefined = undefined,
  ): Promise<T> => {
    used = true;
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
      environment: context.execution?.childEnvironment ?? forwarded.environment,
      discovery: discovery ?? forwarded.discovery,
      reservedPort,
      signal: context.signal,
    };
    forwarded = {
      environment: context.execution
        ? forwardedOllamaSettings(
            context.execution.childEnvironment,
            options.platform,
          )
        : forwarded.environment,
      discovery: store.discovery,
    };
    try {
      return await callContext.run(store, work);
    } catch (error) {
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
        stop: {
          4: async (): Promise<void> => {
            stopping = true;
            if (ownerGrace !== null) clearTimeout(ownerGrace);
            ownerGrace = null;
            listeners.clear();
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
            if (turnsHeld === 0) await service.shutdown('app-quit');
            else await service.cancelInstallation();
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
    prepareForTurn: async ({ api, model, signal }) => {
      let held = true;
      const release = (): void => {
        if (!held) return;
        held = false;
        turnsHeld -= 1;
        watchOwner();
      };
      turnsHeld += 1;
      const prepare = async (retried = false): Promise<number> => {
        const configured = await run({ signal }, async () => {
          await service.initialize();
          return (await service.getState()).port;
        });
        return run(
          { signal },
          async () => {
            await service.ensureServerRunning('chat');
            if (api === 'anthropic')
              await service.assertAnthropicCompatibleApi();
            else await service.assertResponsesCompatibleApi();
            await service.assertInstalled(model);
            const { port } = await service.getState();
            if (port !== configured) throw new OllamaPortNotReservedError();
            return port;
          },
          configured,
        ).catch((error: unknown) => {
          if (
            retried ||
            !(error instanceof CanopyOperationError) ||
            error.payload.code !== 'core.ollama.portNotReserved'
          )
            throw error;
          return prepare(true);
        });
      };
      try {
        return { port: await prepare(), release };
      } catch (error) {
        release();
        throw error;
      }
    },
    prepareForClaudeDiscovery: (context) =>
      run(context, async () => {
        await service.assertAnthropicCompatibleApi();
        const state = await service.getState();
        return { port: state.port };
      }),
  };
}
