import { join } from 'node:path';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreOllamaModule,
  type CoreOllamaModule,
  type OllamaPreferences,
  type OllamaServiceBrand,
} from '@canopy/core-runtime/node/ollama';
import { ollamaModelPreferenceUsages } from '@canopy/core-runtime/node/ollama/model-entries';
import type { PreferencesData } from '@canopy/protocol/preferences';
import { createDaemonOllamaProcesses } from './ollama-processes';

export const OLLAMA_MODEL_CACHE_FILE_NAME = 'ollama-model-cache.json';
export const OLLAMA_RUNTIME_RECORD_FILE_NAME = 'ollama-runtime.json';

export interface DaemonOllamaPreferences {
  read(): Promise<PreferencesData>;
  update(
    updater: (latest: PreferencesData) => Promise<Partial<PreferencesData>>,
  ): Promise<PreferencesData>;
}

export interface DaemonOllamaOptions {
  readonly dataRoot: string;
  readonly platform: NodeJS.Platform;
  readonly brand: OllamaServiceBrand;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly preferences: DaemonOllamaPreferences;
  readonly log: {
    warn(message: string, details?: Record<string, unknown>): void;
  };
  readonly ownerGraceMs?: number;
}

export interface DaemonOllama {
  installedModelIds(): string[] | undefined;
  readonly module: RuntimeModule;
  shutdown(): Promise<void>;
  prepareForTurn: CoreOllamaModule['prepareForTurn'];
  prepareForClaudeDiscovery(
    context: CanopyHandlerContext,
  ): Promise<{ readonly port: number }>;
}

function ollamaPreferences(preferences: PreferencesData): OllamaPreferences {
  return {
    mode: preferences.ollamaConnectionMode,
    port: preferences.ollamaServerPort,
    executablePath: preferences.ollamaExecutablePath,
  };
}

export function createDaemonOllama(options: DaemonOllamaOptions): DaemonOllama {
  const ollama: CoreOllamaModule = createCoreOllamaModule({
    platform: options.platform,
    brand: options.brand,
    environment: options.environment,
    readPreferences: async () =>
      ollamaPreferences(await options.preferences.read()),
    preferenceUsages: async (model) =>
      ollamaModelPreferenceUsages(await options.preferences.read(), model),
    writeConfiguration: async (update) => {
      try {
        await options.preferences.update(() =>
          Promise.resolve({
            ...(update.mode !== undefined
              ? { ollamaConnectionMode: update.mode }
              : {}),
            ...(update.port !== undefined
              ? { ollamaServerPort: update.port }
              : {}),
            ...(update.executablePath !== undefined
              ? { ollamaExecutablePath: update.executablePath }
              : {}),
          }),
        );
      } catch (error) {
        throw new Error(
          error instanceof Error && error.message.length > 0
            ? error.message
            : "Ollama settings couldn't be saved.",
        );
      }
    },
    modelCacheFilePath: () =>
      join(options.dataRoot, OLLAMA_MODEL_CACHE_FILE_NAME),
    runtimeRecordFilePath: () =>
      join(options.dataRoot, OLLAMA_RUNTIME_RECORD_FILE_NAME),
    processes: createDaemonOllamaProcesses(),
    logWarn: (message, details) => options.log.warn(message, details),
    ...(options.ownerGraceMs !== undefined
      ? { ownerGraceMs: options.ownerGraceMs }
      : {}),
  });
  return {
    module: ollama.module,
    installedModelIds: () => ollama.installedModelIds(),
    shutdown: () => ollama.shutdown(),
    prepareForTurn: (request) => ollama.prepareForTurn(request),
    prepareForClaudeDiscovery: (context) =>
      ollama.prepareForClaudeDiscovery(context),
  };
}
